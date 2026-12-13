// 大文件下载：断点续传（.part 文件 + Range 请求）、网络中断自动重试、完成后校验 sha256。
// 校验通过才改成正式文件名，所以正式文件一定是完整且正确的。

import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm, stat, truncate } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export interface DownloadOptions {
  url: string;
  dest: string;
  size: number;
  sha256: string;
  signal?: AbortSignal;
  /** 已下载（含之前下载的部分）的字节数 */
  onProgress?: (bytes: number) => void;
  /** 续传前重新计算已下载部分的哈希时调用（大文件需要几秒） */
  onVerifying?: (bytes: number) => void;
  /** 连续多久没有收到数据算卡住，默认 60 秒 */
  stallMs?: number;
  /** 网络错误的重试间隔，次数用完后报错 */
  retryDelays?: number[];
  fetchImpl?: typeof fetch;
}

export class DownloadError extends Error {}

const DEFAULT_RETRY = [2_000, 5_000, 10_000, 20_000, 30_000];

export async function exists(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).size;
  } catch {
    return undefined;
  }
}

export async function downloadFile(opts: DownloadOptions): Promise<void> {
  if ((await exists(opts.dest)) === opts.size) return;
  const part = `${opts.dest}.part`;
  const doFetch = opts.fetchImpl ?? fetch;
  const delays = opts.retryDelays ?? DEFAULT_RETRY;

  let have = (await exists(part)) ?? 0;
  if (have > opts.size) {
    await truncate(part, 0);
    have = 0;
  }
  // 续传：先把已下载的部分算进哈希
  let hash = createHash("sha256");
  if (have > 0) {
    opts.onVerifying?.(have);
    await hashFile(part, have, hash, opts.signal);
  }
  opts.onProgress?.(have);

  let failures = 0;
  while (have < opts.size) {
    opts.signal?.throwIfAborted();
    const before = have;
    try {
      const r = await fetchRange(doFetch, opts, have, hash, part);
      have = r.have;
      hash = r.hash;
    } catch (e) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? e;
      if (e instanceof DownloadError) throw e;
      // 中途断开：已写入的部分都计入了哈希，从断开的位置继续
      const state = e as { have?: number; hashState?: Hash };
      if (state.hashState) hash = state.hashState;
      if (typeof state.have === "number") have = state.have;
      // 有进展就重新计算重试次数，只有连续失败才放弃
      failures = have > before ? 1 : failures + 1;
      if (failures > delays.length) throw e;
      await sleep(delays[failures - 1]!, undefined, { signal: opts.signal });
    }
  }

  const digest = hash.digest("hex");
  if (digest !== opts.sha256) {
    await rm(part, { force: true });
    throw new DownloadError(`文件校验失败（sha256 不一致），已删除，请重新下载：${opts.dest}`);
  }
  await rename(part, opts.dest);
}

/** 发一次 Range 请求，把收到的数据追加到 .part 文件。返回新的进度（中途出错时 have 已经写入文件、计入哈希） */
async function fetchRange(
  doFetch: typeof fetch,
  opts: DownloadOptions,
  start: number,
  hash: Hash,
  part: string,
): Promise<{ have: number; hash: Hash }> {
  const ac = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
  const stallMs = opts.stallMs ?? 60_000;
  let stall = setTimeout(() => ac.abort(new Error("下载卡住，重试")), stallMs);

  let have = start;
  const fh = await open(part, start > 0 ? "r+" : "w");
  try {
    const res = await doFetch(opts.url, {
      headers: start > 0 ? { Range: `bytes=${start}-` } : {},
      signal,
      redirect: "follow",
    });
    if (res.status === 404) throw new DownloadError(`下载源上找不到这个文件（404），可以换一个下载源：${opts.url}`);
    if (res.status === 401 || res.status === 403) throw new DownloadError(`下载源拒绝访问（${res.status}），可以换一个下载源`);
    if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`);

    if (start > 0 && res.status !== 206) {
      // 服务器不支持续传，从头下载
      hash = createHash("sha256");
      have = 0;
      await fh.truncate(0);
    } else if (res.status === 206) {
      const m = res.headers.get("content-range")?.match(/^bytes (\d+)-/);
      if (!m || Number(m[1]) !== start) throw new Error("续传位置不一致，重试");
    }
    const total = res.status === 206 ? Number(res.headers.get("content-range")?.split("/")[1]) : Number(res.headers.get("content-length"));
    if (Number.isFinite(total) && total > 0 && total !== opts.size) {
      throw new DownloadError(`下载源上的文件大小与预期不一致（${total} ≠ ${opts.size}），可能已更新，请换一个下载源`);
    }

    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      clearTimeout(stall);
      stall = setTimeout(() => ac.abort(new Error("下载卡住，重试")), stallMs);
      if (have + chunk.byteLength > opts.size) throw new DownloadError("下载的数据比预期多，请换一个下载源");
      await fh.write(chunk, 0, chunk.byteLength, have);
      hash.update(chunk);
      have += chunk.byteLength;
      opts.onProgress?.(have);
    }
    if (have < opts.size) throw new Error("连接提前断开，重试");
    return { have, hash };
  } catch (e) {
    // 已写入的数据都已计入哈希，外层从 have 继续
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { have, hashState: hash });
  } finally {
    clearTimeout(stall);
    await fh.close();
  }
}

async function hashFile(file: string, length: number, hash: Hash, signal?: AbortSignal) {
  if (length === 0) return;
  const stream = createReadStream(file, { start: 0, end: length - 1, highWaterMark: 4 * 1024 * 1024, signal });
  for await (const chunk of stream) hash.update(chunk as Buffer);
}
