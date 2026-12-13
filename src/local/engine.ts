// 内置推理引擎：管理 llama.cpp 的 llama-server 子进程（OpenAI 兼容接口）。
// 只监听 127.0.0.1 的随机端口，并用每次启动随机生成的 API Key 保护，本机其他程序无法使用。

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface EngineLaunch {
  /** llama-server 可执行文件 */
  binary: string;
  /** 模型第 1 个分片（其余分片在同目录，按文件名找到） */
  model: string;
  /** 识别截图用的视觉投影，可选 */
  mmproj?: string;
  /** API 中使用的模型名 */
  alias: string;
  contextSize: number;
  sampling: { temperature: number; topP: number; topK: number; minP: number };
  /** 模型自带 MTP 层时开启投机解码（约快 1.5 倍）；没有 MTP 层的模型开启会加载失败 */
  mtp?: boolean;
  /** 额外参数（调试用） */
  extraArgs?: string[];
}

export interface EngineEndpoint {
  baseURL: string;
  apiKey: string;
  model: string;
}

export class EngineError extends Error {}

const LOG_LINES = 200;
const LOAD_TIMEOUT_MS = 15 * 60_000;

export function engineArgs(launch: EngineLaunch, port: number, apiKey: string): string[] {
  const s = launch.sampling;
  return [
    "--model", launch.model,
    ...(launch.mmproj ? ["--mmproj", launch.mmproj] : []),
    "--host", "127.0.0.1",
    "--port", String(port),
    "--api-key", apiKey,
    "--alias", launch.alias,
    "--ctx-size", String(launch.contextSize),
    // 一次只处理一个请求，内存占用最小；定时检查和控制台的请求会排队
    "--parallel", "1",
    "--jinja",
    // engram（每层 n-gram 嵌入表）留在 CPU 侧按需读取，不占显存
    "--override-tensor", "per_layer_token_embd=CPU",
    ...(launch.mtp ? ["--spec-type", "draft-mtp", "--spec-draft-n-max", "2"] : []),
    "--temp", String(s.temperature),
    "--top-p", String(s.topP),
    "--top-k", String(s.topK),
    "--min-p", String(s.minP),
    "--no-webui",
    // GPU 层数、Flash Attention 由 llama.cpp 按本机显存自动决定（--fit 默认开启）
    ...(launch.extraArgs ?? []),
  ];
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

export class LlamaEngine {
  private proc: ChildProcess | undefined;
  private endpoint: EngineEndpoint | undefined;
  private starting: Promise<EngineEndpoint> | undefined;
  private logs: string[] = [];
  private exitInfo: string | undefined;

  constructor(private readonly onExit?: (info: string) => void) {}

  get running(): boolean {
    return !!this.endpoint;
  }

  get loading(): boolean {
    return !!this.starting && !this.endpoint;
  }

  /** 最近的输出（排查问题用） */
  recentLogs(): string[] {
    return [...this.logs];
  }

  async start(launch: EngineLaunch, signal?: AbortSignal): Promise<EngineEndpoint> {
    if (this.endpoint) return this.endpoint;
    this.starting ??= this.doStart(launch, signal).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async doStart(launch: EngineLaunch, signal?: AbortSignal): Promise<EngineEndpoint> {
    const port = await freePort();
    const apiKey = randomBytes(24).toString("hex");
    const dir = path.dirname(launch.binary);
    this.logs = [];
    this.exitInfo = undefined;

    const proc = spawn(launch.binary, engineArgs(launch, port, apiKey), {
      cwd: dir,
      // Linux 的共享库与可执行文件放在一起；macOS 用 @loader_path，Windows 从 exe 所在目录加载 DLL
      env: { ...process.env, LD_LIBRARY_PATH: [dir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = proc;
    const collect = (buf: Buffer) => {
      for (const line of buf.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.logs.push(line);
        if (this.logs.length > LOG_LINES) this.logs.shift();
      }
    };
    proc.stdout?.on("data", collect);
    proc.stderr?.on("data", collect);

    const exited = new Promise<string>((resolve) => {
      proc.once("error", (e) => resolve(`无法启动推理引擎：${e.message}`));
      proc.once("exit", (code, sig) => resolve(sig ? `推理引擎被终止（${sig}）` : `推理引擎已退出（代码 ${code}）`));
    });
    exited.then((info) => {
      this.exitInfo = info;
      if (this.proc === proc) {
        const wasRunning = !!this.endpoint;
        this.proc = undefined;
        this.endpoint = undefined;
        if (wasRunning) this.onExit?.(info);
      }
    });

    const endpoint = { baseURL: `http://127.0.0.1:${port}/v1`, apiKey, model: launch.alias };
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    try {
      for (;;) {
        signal?.throwIfAborted();
        if (this.exitInfo) throw new EngineError(`${this.exitInfo}：${this.lastError()}`);
        if (Date.now() > deadline) throw new EngineError("加载模型超时");
        const ok = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(2_000),
        }).then(
          (r) => r.ok,
          () => false,
        );
        if (ok) break;
        // 进程退出时立即结束等待
        await Promise.race([sleep(500), exited]);
      }
    } catch (e) {
      await this.stop();
      throw e;
    }
    this.endpoint = endpoint;
    return endpoint;
  }

  /** 从日志里找最能说明问题的一行 */
  private lastError(): string {
    const err = [...this.logs].reverse().find((l) => /error|failed|unable|cannot|out of memory/i.test(l));
    return (err ?? this.logs.at(-1) ?? "没有输出").slice(0, 300);
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    this.endpoint = undefined;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    const gone = new Promise<void>((r) => proc.once("exit", () => r()));
    proc.kill("SIGTERM");
    const timeout = sleep(5_000).then(() => "timeout");
    if ((await Promise.race([gone, timeout])) === "timeout") {
      proc.kill("SIGKILL");
      await gone;
    }
  }
}
