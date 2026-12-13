import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile, chmod } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { complete, createAIClient, type StreamEvent } from "../src/ai/providers.js";
import { setBuiltinRuntime } from "../src/local/builtin.js";
import { fileURL, QWEN4, recommendVariant, type ModelInfo } from "../src/local/catalog.js";
import { downloadFile, DownloadError } from "../src/local/download.js";
import { engineArgs, LlamaEngine } from "../src/local/engine.js";
import { LocalModelManager } from "../src/local/manager.js";
import { parseConfig } from "../src/config.js";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const blob = (n: number, seed: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251));

// ---------------- 模拟下载源：支持 Range，可以模拟断线、不支持续传 ----------------

const FILES: Record<string, Buffer> = {};
let server: Server;
let base: string;
let mode: { dropAfter?: number; noRange?: boolean; status?: number } = {};
const hits: { path: string; range?: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url!, "http://x").pathname).replace(/^\/+/, "");
    hits.push({ path: p, range: req.headers.range });
    if (mode.status) return res.writeHead(mode.status).end();
    const data = FILES[p];
    if (!data) return res.writeHead(404).end();
    const m = !mode.noRange && req.headers.range?.match(/^bytes=(\d+)-$/);
    const start = m ? Number(m[1]) : 0;
    const body = data.subarray(start);
    res.writeHead(m ? 206 : 200, {
      "Content-Length": body.length,
      ...(m ? { "Content-Range": `bytes ${start}-${data.length - 1}/${data.length}` } : {}),
    });
    if (mode.dropAfter !== undefined) {
      // 发出一部分后断开连接（只断一次）
      const n = mode.dropAfter;
      mode.dropAfter = undefined;
      res.write(body.subarray(0, n), () => res.destroy());
      return;
    }
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "gridbot-local-"));
  mode = {};
  hits.length = 0;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("下载", () => {
  const data = blob(200_000, 7);
  beforeAll(() => {
    FILES["a.gguf"] = data;
  });
  const opts = () => ({ url: `${base}/a.gguf`, dest: path.join(dir, "a.gguf"), size: data.length, sha256: sha(data), retryDelays: [10, 10, 10] });

  it("下载完成并校验，正式文件名只在校验通过后出现", async () => {
    const seen: number[] = [];
    await downloadFile({ ...opts(), onProgress: (b) => seen.push(b) });
    expect(await readFile(path.join(dir, "a.gguf"))).toEqual(data);
    expect(seen.at(-1)).toBe(data.length);
    await expect(stat(path.join(dir, "a.gguf.part"))).rejects.toThrow();
  });

  it("从 .part 文件断点续传", async () => {
    await writeFile(path.join(dir, "a.gguf.part"), data.subarray(0, 50_000));
    await downloadFile(opts());
    expect(hits.at(-1)!.range).toBe("bytes=50000-");
    expect(await readFile(path.join(dir, "a.gguf"))).toEqual(data);
  });

  it("连接中途断开时自动从断点重试", async () => {
    mode.dropAfter = 30_000;
    await downloadFile(opts());
    expect(hits.length).toBe(2);
    expect(Number(hits[1]!.range!.match(/\d+/)![0])).toBeGreaterThan(0);
    expect(await readFile(path.join(dir, "a.gguf"))).toEqual(data);
  });

  it("服务器不支持续传时从头下载", async () => {
    await writeFile(path.join(dir, "a.gguf.part"), data.subarray(0, 50_000));
    mode.noRange = true;
    await downloadFile(opts());
    expect(await readFile(path.join(dir, "a.gguf"))).toEqual(data);
  });

  it("sha256 不一致时报错并删除下载的数据", async () => {
    const err = await downloadFile({ ...opts(), sha256: "0".repeat(64) }).catch((e) => e);
    expect(err).toBeInstanceOf(DownloadError);
    expect(err.message).toContain("校验失败");
    await expect(stat(path.join(dir, "a.gguf.part"))).rejects.toThrow();
    await expect(stat(path.join(dir, "a.gguf"))).rejects.toThrow();
  });

  it("404 / 大小不一致不重试，直接提示换下载源", async () => {
    await expect(downloadFile({ ...opts(), url: `${base}/missing.gguf` })).rejects.toThrow("换一个下载源");
    await expect(downloadFile({ ...opts(), size: data.length + 1 })).rejects.toThrow("大小与预期不一致");
  });

  it("可以取消，已下载的部分保留", async () => {
    const ac = new AbortController();
    await expect(
      downloadFile({ ...opts(), signal: ac.signal, onProgress: (b) => b > 0 && ac.abort() }),
    ).rejects.toThrow();
    expect((await stat(path.join(dir, "a.gguf.part"))).size).toBeGreaterThan(0);
  });
});

// ---------------- 模型目录 ----------------

describe("模型目录", () => {
  it("按内存推荐版本", () => {
    const GiB = 1024 ** 3;
    expect(recommendVariant(QWEN4, 64 * GiB).id).toBe("UD-Q4_K_XL");
    expect(recommendVariant(QWEN4, 48 * GiB).id).toBe("UD-Q4_K_XL");
    expect(recommendVariant(QWEN4, 36 * GiB).id).toBe("UD-Q3_K_XL");
    expect(recommendVariant(QWEN4, 32 * GiB).id).toBe("UD-Q3_K_XL");
    expect(recommendVariant(QWEN4, 24 * GiB).id).toBe("UD-IQ2_XXS");
    expect(recommendVariant(QWEN4, 8 * GiB).id).toBe("UD-IQ2_XXS");
  });

  it("三个下载源的地址", () => {
    const f = QWEN4.variants[0]!.files[0];
    expect(fileURL(QWEN4, "huggingface", f)).toBe(`https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/resolve/${QWEN4.revision}/${f.path}`);
    expect(fileURL(QWEN4, "hf-mirror", f)).toMatch(/^https:\/\/hf-mirror\.com\/unsloth\/Qwen4-35B-A3B-GGUF\/resolve\//);
    expect(fileURL(QWEN4, "modelscope", f)).toBe(`https://modelscope.cn/models/unsloth/Qwen4-35B-A3B-GGUF/resolve/master/${f.path}`);
  });

  it("各版本的 engram 文件相同（只需下载一次）", () => {
    const engrams = new Set(QWEN4.variants.map((v) => v.files[1].sha256));
    expect(engrams.size).toBe(1);
  });
});

// ---------------- 模型管理 ----------------

/** 用很小的假文件组成的模型目录，下载地址指向本地模拟服务 */
function fakeModel(): ModelInfo {
  const mk = (p: string, seed: number, n = 5_000) => {
    FILES[`repo/${p}`] = blob(n, seed);
    return { path: p, size: n, sha256: sha(FILES[`repo/${p}`]!) };
  };
  const engram = mk("Q4/m-Q4-00002-of-00002.gguf", 2);
  FILES["repo/Q2/m-Q2-00002-of-00002.gguf"] = FILES["repo/Q4/m-Q4-00002-of-00002.gguf"]!;
  return {
    ...QWEN4,
    id: "fake",
    repo: "repo",
    mmproj: mk("mmproj.gguf", 9),
    variants: [
      { id: "Q4", label: "4", note: "", minMemory: 32e9, files: [mk("Q4/m-Q4-00001-of-00002.gguf", 1), engram] },
      { id: "Q2", label: "2", note: "", minMemory: 0, files: [mk("Q2/m-Q2-00001-of-00002.gguf", 3), { ...engram, path: "Q2/m-Q2-00002-of-00002.gguf" }] },
    ],
  };
}

/** 本地模拟服务按 huggingface 地址格式取文件 */
const fetchVia = (): typeof fetch => (input, init) => {
  const u = new URL(String(input));
  const p = u.pathname.replace(/^\/repo\/resolve\/[^/]+\//, "");
  return fetch(`${base}/repo/${p}`, init);
};

class FakeEngine {
  running = false;
  loading = false;
  starts: string[] = [];
  async start(launch: { model: string; mmproj?: string }) {
    this.starts.push(launch.model);
    await stat(launch.model); // 文件必须存在
    if (launch.mmproj) await stat(launch.mmproj);
    this.running = true;
    return { baseURL: "http://127.0.0.1:1/v1", apiKey: "k", model: "fake" };
  }
  async stop() {
    this.running = false;
  }
  recentLogs() {
    return [];
  }
}

async function waitFor(fn: () => Promise<boolean> | boolean, ms = 5_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error("等待超时");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("模型管理", () => {
  const make = async (engine = new FakeEngine()) => {
    const bin = path.join(dir, "llama-server");
    await writeFile(bin, "");
    const m = await new LocalModelManager({ root: path.join(dir, "models"), engineBinary: bin, model: fakeModel(), fetchImpl: fetchVia(), engine }).init();
    return { m, engine };
  };

  it("下载一个版本后可以加载；共用文件只下载一次，删除时保留其他版本在用的文件", async () => {
    const { m, engine } = await make();
    let st = await m.status();
    expect(st.variants.map((v) => [v.id, v.installed, v.remaining])).toEqual([
      ["Q4", false, 15_000],
      ["Q2", false, 15_000],
    ]);

    await m.startDownload("Q4", "huggingface");
    await waitFor(async () => (await m.status()).download?.phase === "done");
    st = await m.status();
    expect(st.variants.find((v) => v.id === "Q4")).toMatchObject({ installed: true, remaining: 0 });
    // Q2 只差主体文件，engram 和视觉投影已经有了
    expect(st.variants.find((v) => v.id === "Q2")).toMatchObject({ installed: false, remaining: 5_000 });

    hits.length = 0;
    await m.startDownload("Q2");
    await waitFor(async () => (await m.status()).download?.phase === "done");
    expect(hits.map((h) => h.path)).toEqual(["repo/Q2/m-Q2-00001-of-00002.gguf"]);

    // 加载时传第 1 个分片；文件按 llama.cpp 的分片命名放在同一目录
    await m.load("Q2");
    expect(engine.starts.at(-1)).toMatch(/fake[/\\]Q2[/\\]m-Q2-00001-of-00002\.gguf$/);
    expect((await stat(path.join(dir, "models/fake/Q2/m-Q2-00002-of-00002.gguf"))).size).toBe(5_000);

    await m.remove("Q4");
    st = await m.status();
    expect(st.variants.map((v) => [v.id, v.installed])).toEqual([
      ["Q4", false],
      ["Q2", true],
    ]);
    expect(st.engine.state).toBe("running"); // 删除的不是已加载的版本
    await m.remove("Q2");
    expect(engine.running).toBe(false);
    expect((await m.status()).variants.every((v) => v.remaining === v.size)).toBe(true);
  });

  it("下载失败时记录原因；设置会保存", async () => {
    const { m } = await make();
    mode.status = 403;
    await m.startDownload("Q4", "modelscope");
    await waitFor(async () => (await m.status()).download?.phase === "error");
    expect((await m.status()).download?.error).toContain("拒绝访问");

    await m.saveSettings({ idleMinutes: 0 });
    const again = await new LocalModelManager({ root: path.join(dir, "models"), engineBinary: "x", model: fakeModel() }).init();
    expect((await again.status()).settings).toEqual({ source: "modelscope", idleMinutes: 0 });
    await expect(m.saveSettings({ source: "nope" as never })).rejects.toThrow("下载源");
  });

  it("AI 调用时自动加载已下载的版本，没有下载时提示", async () => {
    const { m, engine } = await make();
    await expect(m.acquire(undefined)).rejects.toThrow("还没有下载内置模型");
    await m.startDownload("Q2");
    await waitFor(async () => (await m.status()).download?.phase === "done");
    const lease = await m.acquire(undefined);
    expect(engine.running).toBe(true);
    expect(m.engineState()).toMatchObject({ state: "running", variant: "Q2", busy: 1 });
    lease.release();
    lease.release(); // 重复释放无影响
    expect(m.engineState().busy).toBe(0);
  });

  it("没有推理引擎时不能加载", async () => {
    const m = await new LocalModelManager({ root: path.join(dir, "models"), engineBinary: path.join(dir, "nope"), model: fakeModel() }).init();
    const st = await m.status();
    expect(st.available).toBe(false);
    await expect(m.load("Q4")).rejects.toThrow("推理引擎");
  });
});

// ---------------- 推理引擎进程 ----------------

describe("推理引擎", () => {
  it("启动参数：只监听本机、带 API Key、engram 留在 CPU、MTP 投机解码", () => {
    const args = engineArgs(
      { binary: "x", model: "/m/a-00001-of-00002.gguf", mmproj: "/m/mmproj.gguf", alias: "qwen4", contextSize: 32768, sampling: QWEN4.sampling, mtp: true },
      1234,
      "secret",
    );
    const opt = (k: string) => args[args.indexOf(k) + 1];
    expect(opt("--host")).toBe("127.0.0.1");
    expect(opt("--port")).toBe("1234");
    expect(opt("--api-key")).toBe("secret");
    expect(opt("--mmproj")).toBe("/m/mmproj.gguf");
    expect(opt("--override-tensor")).toBe("per_layer_token_embd=CPU");
    expect(opt("--spec-type")).toBe("draft-mtp");
    expect(opt("--temp")).toBe("1");
    expect(args).toContain("--no-webui");
    // 没有 MTP 层的模型不开投机解码
    expect(engineArgs({ binary: "x", model: "m", alias: "a", contextSize: 1, sampling: QWEN4.sampling }, 1, "k")).not.toContain("--spec-type");
  });

  /** 写一个假的 llama-server：一段 Node 脚本，模拟加载过程和 /health */
  async function fakeServer(body: string) {
    const file = path.join(dir, "fake-server.mjs");
    await writeFile(
      file,
      `#!${process.execPath}
import { createServer } from "node:http";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const key = args[args.indexOf("--api-key") + 1];
${body}
`,
    );
    await chmod(file, 0o755);
    return file;
  }

  const launch = (binary: string) => ({ binary, model: "m.gguf", alias: "qwen4", contextSize: 1024, sampling: QWEN4.sampling });

  it.skipIf(process.platform === "win32")("等到 /health 正常后可用，停止时结束进程", async () => {
    const bin = await fakeServer(`
let ready = false;
setTimeout(() => (ready = true), 300);
createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
  res.writeHead(ready ? 200 : 503).end(ready ? "ok" : "loading");
}).listen(port, "127.0.0.1");
console.log("loading model");`);
    const exits: string[] = [];
    const engine = new LlamaEngine((info) => exits.push(info));
    const ep = await engine.start(launch(bin));
    expect(ep.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(engine.running).toBe(true);
    expect(engine.recentLogs()).toContain("loading model");
    const health = await fetch(ep.baseURL.replace("/v1", "/health"), { headers: { Authorization: `Bearer ${ep.apiKey}` } });
    expect(health.status).toBe(200);
    await engine.stop();
    expect(engine.running).toBe(false);
    expect(exits).toEqual([]); // 主动停止不算意外退出
  });

  it.skipIf(process.platform === "win32")("加载失败时报告日志中的错误", async () => {
    const bin = await fakeServer(`console.error("error: failed to load model: out of memory"); process.exit(1);`);
    const engine = new LlamaEngine();
    await expect(engine.start(launch(bin))).rejects.toThrow(/已退出.*out of memory/);
    expect(engine.running).toBe(false);
  });
});

// ---------------- AI 调用 ----------------

describe("provider: builtin", () => {
  afterEach(() => setBuiltinRuntime(undefined));

  it("配置文件支持 builtin，不需要 Key", () => {
    const c = parseConfig("ai: { provider: builtin, model: UD-Q4_K_XL }\nwatchlist: [{ symbol: sh510300, basePrice: 4, position: 1 }]", "/tmp/x/gridbot.yaml");
    expect(c.ai).toMatchObject({ provider: "builtin", model: "UD-Q4_K_XL" });
    expect(createAIClient({ provider: "builtin" }).model).toBe("Qwen4-35B-A3B");
  });

  it("命令行（没有桌面端）中使用时提示", async () => {
    await expect(complete(createAIClient({ provider: "builtin" }), { system: "s", prompt: "p" })).rejects.toThrow("只能在 gridbot 桌面端");
  });

  it("取得推理服务后按 OpenAI 兼容接口调用，传 Qwen4 的思考深度，用完释放", async () => {
    const requests: { auth?: string; body: Record<string, unknown> }[] = [];
    const llama = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        requests.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.write(chunk({ reasoning_content: "想一想" }, null));
        res.write(chunk({ content: "连接成功" }, "stop"));
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => llama.listen(0, "127.0.0.1", r));
    const port = (llama.address() as { port: number }).port;
    const leases: string[] = [];
    setBuiltinRuntime({
      acquire: async (variant) => {
        leases.push(`acquire ${variant}`);
        return { endpoint: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "engine-key", model: "qwen4-35b-a3b-ud-q4_k_xl" }, release: () => leases.push("release") };
      },
    });
    try {
      const evs: StreamEvent[] = [];
      for await (const e of createAIClient({ provider: "builtin", model: "UD-Q4_K_XL" }).stream({ system: "s", prompt: "p", effort: "low" })) evs.push(e);
      expect(evs).toEqual([
        { t: "thinking", v: "想一想" },
        { t: "text", v: "连接成功" },
      ]);
      expect(leases).toEqual(["acquire UD-Q4_K_XL", "release"]);
      expect(requests[0]!.auth).toBe("Bearer engine-key");
      expect(requests[0]!.body).toMatchObject({
        model: "qwen4-35b-a3b-ud-q4_k_xl",
        reasoning_effort: "low",
        chat_template_kwargs: { reasoning_effort: "low" },
      });
      // medium / high 都按模型默认的 high
      await complete(createAIClient({ provider: "builtin" }), { system: "s", prompt: "p", effort: "medium" });
      expect(requests[1]!.body).toMatchObject({ reasoning_effort: "high" });
    } finally {
      await new Promise<void>((r) => llama.close(() => r()));
    }
  });

  it("加载失败时给出中文原因", async () => {
    setBuiltinRuntime({ acquire: async () => Promise.reject(new Error("还没有下载内置模型")) });
    await expect(complete(createAIClient({ provider: "builtin" }), { system: "s", prompt: "p" })).rejects.toThrow("内置模型无法使用：还没有下载内置模型");
  });
});
