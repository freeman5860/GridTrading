// 内置模型管理：下载 / 删除 / 加载 / 卸载，并为 AI 调用提供推理服务地址。
//
// 目录结构（root 默认是桌面端的 <应用数据>/models）：
//   blobs/<sha256>            下载完成且校验通过的文件（内容寻址，多个版本共用的文件只下载一次）
//   blobs/<sha256>.part       下载中的文件
//   <模型>/<版本>/<文件名>     指向 blobs 的硬链接（llama.cpp 按文件名找到同目录的分片）
//   settings.json             下载源、空闲释放时间
//
// 模型按需加载：AI 调用时自动启动推理引擎，空闲一段时间后释放内存（可设为常驻）。

import { link, mkdir, readFile, rm, statfs, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { baseName, fileURL, filesOf, findVariant, isSourceId, QWEN4, recommendVariant, SOURCES, type ModelFile, type ModelInfo, type SourceId } from "./catalog.js";
import { downloadFile, exists } from "./download.js";
import { LlamaEngine, type EngineEndpoint, type EngineLaunch } from "./engine.js";

export interface LocalSettings {
  source: SourceId;
  /** 空闲多少分钟后释放模型，0 表示常驻内存 */
  idleMinutes: number;
}

export interface DownloadProgress {
  variant: string;
  phase: "downloading" | "verifying" | "done" | "error" | "cancelled";
  /** 本次需要下载的总字节数（不含已有的共用文件） */
  total: number;
  done: number;
  /** 字节 / 秒（最近几秒的平均） */
  speed: number;
  file: string;
  source: SourceId;
  error?: string;
}

export interface EngineStatus {
  state: "stopped" | "loading" | "running";
  variant?: string;
  error?: string;
  /** 正在处理的请求数 */
  busy: number;
}

export interface LocalStatus {
  available: boolean;
  /** 推理引擎不可用的原因 */
  unavailableReason?: string;
  model: { id: string; name: string; license: string; repo: string };
  memory: number;
  diskFree?: number;
  recommended: string;
  variants: {
    id: string;
    label: string;
    note: string;
    minMemory: number;
    /** 全部文件大小 */
    size: number;
    /** 还需要下载的大小（扣除已下载、可共用的文件） */
    remaining: number;
    installed: boolean;
  }[];
  settings: LocalSettings;
  sources: { id: SourceId; name: string; note: string }[];
  download?: DownloadProgress;
  engine: EngineStatus;
}

export interface BuiltinLease {
  endpoint: EngineEndpoint;
  release(): void;
}

export interface LocalManagerOptions {
  root: string;
  /** llama-server 可执行文件；不存在时只能下载，不能加载 */
  engineBinary: string;
  model?: ModelInfo;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** 测试用：替换推理引擎 */
  engine?: Pick<LlamaEngine, "start" | "stop" | "running" | "loading" | "recentLogs">;
}

const DEFAULT_SETTINGS: LocalSettings = { source: "huggingface", idleMinutes: 10 };
/** 下载前要求留出的额外磁盘空间 */
const DISK_MARGIN = 2e9;

export class LocalModelManager {
  readonly model: ModelInfo;
  private settings: LocalSettings = { ...DEFAULT_SETTINGS };
  private download: DownloadProgress | undefined;
  private downloadAbort: AbortController | undefined;
  private engine: NonNullable<LocalManagerOptions["engine"]>;
  private loadedVariant: string | undefined;
  private engineError: string | undefined;
  private leases = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private log: (line: string) => void;

  constructor(private readonly opts: LocalManagerOptions) {
    this.model = opts.model ?? QWEN4;
    this.log = opts.log ?? (() => {});
    this.engine =
      opts.engine ??
      new LlamaEngine((info) => {
        this.engineError = info;
        this.loadedVariant = undefined;
        this.log(`[模型] ${info}`);
      });
  }

  async init(): Promise<this> {
    await mkdir(this.blobDir, { recursive: true });
    try {
      const saved = JSON.parse(await readFile(this.settingsFile, "utf8")) as Partial<LocalSettings>;
      if (isSourceId(saved.source)) this.settings.source = saved.source;
      if (typeof saved.idleMinutes === "number" && saved.idleMinutes >= 0) this.settings.idleMinutes = saved.idleMinutes;
    } catch {
      // 第一次使用
    }
    return this;
  }

  private get blobDir() {
    return path.join(this.opts.root, "blobs");
  }
  private get settingsFile() {
    return path.join(this.opts.root, "settings.json");
  }
  private blob(file: ModelFile) {
    return path.join(this.blobDir, file.sha256);
  }
  private variantDir(variant: string) {
    return path.join(this.opts.root, this.model.id, variant);
  }
  private linked(variant: string, file: ModelFile) {
    return path.join(this.variantDir(variant), baseName(file));
  }

  async engineAvailable(): Promise<boolean> {
    return (await exists(this.opts.engineBinary)) !== undefined;
  }

  async isInstalled(variantId: string): Promise<boolean> {
    const variant = findVariant(this.model, variantId);
    if (!variant) return false;
    for (const f of filesOf(this.model, variant)) {
      if ((await exists(this.linked(variant.id, f))) !== f.size) return false;
    }
    return true;
  }

  /** 还需要下载的字节数 */
  private async remaining(files: ModelFile[]): Promise<number> {
    let n = 0;
    const seen = new Set<string>();
    for (const f of files) {
      if (seen.has(f.sha256)) continue;
      seen.add(f.sha256);
      if ((await exists(this.blob(f))) === f.size) continue;
      n += f.size - Math.min((await exists(`${this.blob(f)}.part`)) ?? 0, f.size);
    }
    return n;
  }

  async status(): Promise<LocalStatus> {
    const available = await this.engineAvailable();
    let diskFree: number | undefined;
    try {
      const s = await statfs(this.opts.root);
      diskFree = s.bavail * s.bsize;
    } catch {
      // 不支持时不显示
    }
    const variants = [];
    for (const v of this.model.variants) {
      const files = filesOf(this.model, v);
      variants.push({
        id: v.id,
        label: v.label,
        note: v.note,
        minMemory: v.minMemory,
        size: files.reduce((n, f) => n + f.size, 0),
        remaining: await this.remaining(files),
        installed: await this.isInstalled(v.id),
      });
    }
    return {
      available,
      unavailableReason: available ? undefined : "没有找到推理引擎（llama-server），请重新安装 gridbot 桌面端",
      model: { id: this.model.id, name: this.model.name, license: this.model.license, repo: this.model.repo },
      memory: os.totalmem(),
      diskFree,
      recommended: recommendVariant(this.model, os.totalmem()).id,
      variants,
      settings: { ...this.settings },
      sources: (Object.keys(SOURCES) as SourceId[]).map((id) => ({ id, ...SOURCES[id] })),
      download: this.download ? { ...this.download } : undefined,
      engine: this.engineState(),
    };
  }

  async saveSettings(patch: Partial<LocalSettings>): Promise<LocalSettings> {
    if (patch.source !== undefined) {
      if (!isSourceId(patch.source)) throw new Error("未知的下载源");
      this.settings.source = patch.source;
    }
    if (patch.idleMinutes !== undefined) {
      const m = Number(patch.idleMinutes);
      if (!Number.isFinite(m) || m < 0 || m > 24 * 60) throw new Error("空闲释放时间无效");
      this.settings.idleMinutes = m;
      this.scheduleIdle();
    }
    await writeFile(this.settingsFile, JSON.stringify(this.settings, null, 2));
    return { ...this.settings };
  }

  // ---------------- 下载 ----------------

  /** 开始下载（后台进行，用 status() 查看进度）。同一时间只下载一个版本 */
  async startDownload(variantId: string, source?: SourceId): Promise<void> {
    const variant = findVariant(this.model, variantId);
    if (!variant) throw new Error(`未知的模型版本：${variantId}`);
    if (this.download?.phase === "downloading" || this.download?.phase === "verifying") {
      throw new Error("已有下载任务在进行，请等它完成或先取消");
    }
    if (source) await this.saveSettings({ source });
    const src = this.settings.source;
    const files = filesOf(this.model, variant);
    const total = await this.remaining(files);
    const free = await statfs(this.opts.root).then((s) => s.bavail * s.bsize, () => undefined);
    if (free !== undefined && free < total + DISK_MARGIN) {
      throw new Error(`磁盘空间不足：需要约 ${gb(total + DISK_MARGIN)}，可用 ${gb(free)}`);
    }

    const ac = new AbortController();
    this.downloadAbort = ac;
    const progress: DownloadProgress = { variant: variant.id, phase: "downloading", total, done: 0, speed: 0, file: "", source: src };
    this.download = progress;
    this.log(`[模型] 开始下载 ${this.model.name} ${variant.id}（${SOURCES[src].name}，需下载 ${gb(total)}）`);

    void this.runDownload(variant.id, files, src, progress, ac.signal).then(
      () => {
        progress.phase = "done";
        progress.speed = 0;
        this.log(`[模型] 下载完成 ${variant.id}`);
      },
      (e: unknown) => {
        progress.speed = 0;
        if (ac.signal.aborted) {
          progress.phase = "cancelled";
          this.log(`[模型] 已取消下载 ${variant.id}（已下载的部分会保留，下次继续）`);
        } else {
          progress.phase = "error";
          progress.error = (e as Error).message;
          this.log(`[模型] 下载失败 ${variant.id}：${progress.error}`);
        }
      },
    );
  }

  private async runDownload(variant: string, files: ModelFile[], source: SourceId, progress: DownloadProgress, signal: AbortSignal) {
    let finished = 0; // 已完成文件的字节数（本次下载的部分）
    const samples: { t: number; bytes: number }[] = [];
    const seen = new Set<string>();
    for (const f of files) {
      if (seen.has(f.sha256)) continue;
      seen.add(f.sha256);
      progress.file = baseName(f);
      const already = (await exists(this.blob(f))) === f.size;
      if (!already) {
        const startedAt = Math.min((await exists(`${this.blob(f)}.part`)) ?? 0, f.size);
        await downloadFile({
          url: fileURL(this.model, source, f),
          dest: this.blob(f),
          size: f.size,
          sha256: f.sha256,
          signal,
          fetchImpl: this.opts.fetchImpl,
          onVerifying: () => {
            progress.phase = "verifying";
          },
          onProgress: (bytes) => {
            progress.phase = "downloading";
            progress.done = finished + Math.max(0, bytes - startedAt);
            const now = Date.now();
            samples.push({ t: now, bytes: progress.done });
            while (samples.length > 2 && now - samples[0]!.t > 5_000) samples.shift();
            const first = samples[0]!;
            progress.speed = now > first.t ? ((progress.done - first.bytes) * 1000) / (now - first.t) : 0;
          },
        });
        finished += f.size - startedAt;
        progress.done = finished;
      }
    }
    // 链接到版本目录
    await mkdir(this.variantDir(variant), { recursive: true });
    for (const f of files) {
      const target = this.linked(variant, f);
      if ((await exists(target)) === f.size) continue;
      await rm(target, { force: true });
      await link(this.blob(f), target);
    }
  }

  cancelDownload(): void {
    this.downloadAbort?.abort();
  }

  /** 删除一个版本；其他版本仍在用的共用文件保留 */
  async remove(variantId: string): Promise<void> {
    const variant = findVariant(this.model, variantId);
    if (!variant) throw new Error(`未知的模型版本：${variantId}`);
    if (this.download?.variant === variantId && this.download.phase === "downloading") {
      throw new Error("这个版本正在下载，请先取消");
    }
    if (this.loadedVariant === variantId) await this.unload();
    await rm(this.variantDir(variantId), { recursive: true, force: true });

    const keep = new Set<string>();
    for (const v of this.model.variants) {
      if (v.id === variantId) continue;
      if (await this.isInstalled(v.id)) for (const f of filesOf(this.model, v)) keep.add(f.sha256);
    }
    // 正在下载的其他版本也要保留它的文件
    const active = this.download?.phase === "downloading" ? findVariant(this.model, this.download.variant) : undefined;
    if (active) for (const f of filesOf(this.model, active)) keep.add(f.sha256);
    for (const f of filesOf(this.model, variant)) {
      if (keep.has(f.sha256)) continue;
      await unlink(this.blob(f)).catch(() => {});
      await unlink(`${this.blob(f)}.part`).catch(() => {});
    }
    if (this.download?.variant === variantId) this.download = undefined;
    this.log(`[模型] 已删除 ${variantId}`);
  }

  // ---------------- 加载 ----------------

  private launchFor(variantId: string): EngineLaunch {
    const variant = findVariant(this.model, variantId)!;
    return {
      binary: this.opts.engineBinary,
      model: this.linked(variant.id, variant.files[0]),
      mmproj: this.linked(variant.id, this.model.mmproj),
      alias: `${this.model.id}-${variant.id}`.toLowerCase(),
      contextSize: this.model.contextSize,
      sampling: this.model.sampling,
      mtp: this.model.mtp,
    };
  }

  /** 加载指定版本（已加载其他版本时先卸载） */
  async load(variantId: string, signal?: AbortSignal): Promise<EngineEndpoint> {
    if (!findVariant(this.model, variantId)) throw new Error(`未知的模型版本：${variantId}`);
    if (!(await this.engineAvailable())) throw new Error("没有找到推理引擎（llama-server），请重新安装 gridbot 桌面端");
    if (!(await this.isInstalled(variantId))) throw new Error(`${this.model.name} ${variantId} 还没有下载`);
    if (this.loadedVariant && this.loadedVariant !== variantId) await this.unload();
    this.engineError = undefined;
    const started = Date.now();
    if (!this.engine.running && !this.engine.loading) this.log(`[模型] 正在加载 ${this.model.name} ${variantId}…`);
    this.loadedVariant = variantId;
    try {
      const ep = await this.engine.start(this.launchFor(variantId), signal);
      if (Date.now() - started > 1_000) this.log(`[模型] 加载完成，用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
      this.scheduleIdle();
      return ep;
    } catch (e) {
      this.loadedVariant = undefined;
      this.engineError = (e as Error).message;
      throw e;
    }
  }

  async unload(): Promise<void> {
    clearTimeout(this.idleTimer);
    if (this.engine.running || this.engine.loading) this.log("[模型] 已卸载，释放内存");
    this.loadedVariant = undefined;
    await this.engine.stop();
  }

  /** AI 调用前取得推理服务（未加载时自动加载），用完必须 release */
  async acquire(variantId: string | undefined, signal?: AbortSignal): Promise<BuiltinLease> {
    const id = variantId || (await this.firstInstalled());
    if (!id) throw new Error(`还没有下载内置模型：请在「设置 → AI」中下载 ${this.model.name}`);
    this.leases++;
    clearTimeout(this.idleTimer);
    try {
      const endpoint = await this.load(id, signal);
      let released = false;
      return {
        endpoint,
        release: () => {
          if (released) return;
          released = true;
          this.leases--;
          this.scheduleIdle();
        },
      };
    } catch (e) {
      this.leases--;
      this.scheduleIdle();
      throw e;
    }
  }

  private async firstInstalled(): Promise<string | undefined> {
    for (const v of this.model.variants) if (await this.isInstalled(v.id)) return v.id;
    return undefined;
  }

  private scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.leases > 0 || !this.engine.running || this.settings.idleMinutes === 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.leases === 0) void this.unload();
    }, this.settings.idleMinutes * 60_000);
    this.idleTimer.unref?.();
  }

  /** 推理引擎状态（同步，供托盘菜单使用） */
  engineState(): EngineStatus {
    return {
      state: this.engine.running ? "running" : this.engine.loading ? "loading" : "stopped",
      variant: this.loadedVariant,
      error: this.engineError,
      busy: this.leases,
    };
  }

  recentLogs(): string[] {
    return this.engine.recentLogs();
  }

  async dispose(): Promise<void> {
    this.cancelDownload();
    clearTimeout(this.idleTimer);
    await this.engine.stop();
  }
}

function gb(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}
