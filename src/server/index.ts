// 控制台服务：桌面端（desktop/main.js）在本机启动，应用窗口加载这里的页面和接口。
// 只依赖 Node 内置 http 模块；前端是 web/ 下的静态文件，无需构建。
//
// 安全：只监听本机地址；校验 Host（防 DNS 重绑定）和 Origin（防 CSRF）；
// 设置 token 时每个请求都必须带上对应的 Cookie（桌面端每次启动随机生成），浏览器直接打开会被拒绝；接口从不返回密钥。

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { analyzePrompt, analyzeSystemPrompt, loadRulesText, MAX_IMAGES } from "../ai/analyze.js";
import { complete, createAIClient, errorMessage, PROVIDER_INFO, type ImageInput } from "../ai/providers.js";
import { prepareAnalysis } from "../ai/run.js";
import { fetchFx, prepareCheck, settleConfirmed } from "../check.js";
import { ConfigError, loadConfig, updateHoldingInFile, type Config, type HoldingPatch } from "../config.js";
import { MARKETS, normalizeSymbol } from "../core/symbol.js";
import type { Quote } from "../core/types.js";
import { estimateFill } from "../core/fill.js";
import { describeSessions, isMarketOpen, localTime, nextOpen } from "../market/hours.js";
import { ALL_MARKETS, describeNextOpen } from "../scheduler.js";
import { dayStatus } from "../market/holidays.js";
import { channelName } from "../notify/webhook.js";
import { loadState, saveState, type StateFile } from "../state.js";
import { getQuoteSource } from "../market/source.js";
import { renderTestEmail } from "../notify/render.js";
import { notifierFor } from "../scheduler.js";
import { readSetup, saveAI, saveNotify, saveWatchlist } from "./setup.js";
import { disabledMonitor, type Monitor } from "./monitor.js";
import type { LocalModelManager } from "../local/manager.js";

export interface ServeOptions {
  configPath: string;
  host: string;
  port: number;
  /** 内置定时监控（不开启时只能手动查看） */
  monitor?: Monitor;
  /** 访问令牌：每个请求都必须带 Cookie `gridbot_token=<token>`。桌面端启动时随机生成并写入应用窗口 */
  token?: string;
  /** 内置模型管理（只有桌面端提供） */
  local?: LocalModelManager;
}

export const TOKEN_COOKIE = "gridbot_token";

const WEB_DIR = new URL("../../web/", import.meta.url);
const STATIC: Record<string, { file: URL | string; type: string }> = {
  "/": { file: new URL("index.html", WEB_DIR), type: "text/html; charset=utf-8" },
  "/app.js": { file: new URL("app.js", WEB_DIR), type: "text/javascript; charset=utf-8" },
  "/lib.js": { file: new URL("lib.js", WEB_DIR), type: "text/javascript; charset=utf-8" },
  "/watch.js": { file: new URL("watch.js", WEB_DIR), type: "text/javascript; charset=utf-8" },
  "/ai.js": { file: new URL("ai.js", WEB_DIR), type: "text/javascript; charset=utf-8" },
  "/setup.js": { file: new URL("setup.js", WEB_DIR), type: "text/javascript; charset=utf-8" },
  "/style.css": { file: new URL("style.css", WEB_DIR), type: "text/css; charset=utf-8" },
  "/vendor/marked.js": {
    file: createRequire(import.meta.url).resolve("marked"),
    type: "text/javascript; charset=utf-8",
  },
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

// 6 张图片 × 约 5MB × base64 膨胀 4/3，留出余量
const MAX_BODY = 45 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export function allowedHosts(bindHost: string): Set<string> {
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  if (bindHost !== "0.0.0.0" && bindHost !== "::") hosts.add(bindHost.includes(":") ? `[${bindHost}]` : bindHost);
  return hosts;
}

/** 取出 Host 头中的主机名部分（去掉端口） */
export function hostnameOf(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  const m = hostHeader.match(/^(\[[^\]]+\]|[^:]+)(?::\d+)?$/);
  return m?.[1]?.toLowerCase();
}

/** 从 Cookie 头中取出指定名称的值 */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

function tokenMatches(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function startServer(opts: ServeOptions): Promise<Server> {
  if (opts.host === "0.0.0.0" || opts.host === "::") return Promise.reject(new Error("控制台只允许监听本机地址"));
  const hosts = allowedHosts(opts.host);

  const server = createServer((req, res) => {
    handle(req, res, opts, hosts).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : e instanceof ConfigError ? 400 : 500;
      if (status === 500) console.error("[serve]", e);
      if (!res.headersSent) sendJson(res, status, { error: (e as Error).message });
      else res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => resolve(server));
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, opts: ServeOptions, hosts: Set<string>) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");

  const hostname = hostnameOf(req.headers.host);
  if (!hostname || !hosts.has(hostname)) throw new HttpError(403, "不允许的 Host");
  if (opts.token && !tokenMatches(cookieValue(req.headers.cookie, TOKEN_COOKIE), opts.token)) {
    throw new HttpError(403, "请在 gridbot 桌面端中打开控制台");
  }

  const url = new URL(req.url ?? "/", "http://localhost");
  const method = req.method ?? "GET";

  if (method === "POST") {
    // 浏览器跨站请求会带 Origin，必须与本站一致
    const origin = req.headers.origin;
    if (origin && origin !== `http://${req.headers.host}`) throw new HttpError(403, "不允许的来源");
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      throw new HttpError(415, "只接受 application/json");
    }
  }

  if (method === "GET" && STATIC[url.pathname]) {
    const { file, type } = STATIC[url.pathname]!;
    const body = await readFile(file);
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      ...(type.startsWith("text/html") ? { "Content-Security-Policy": CSP } : {}),
    });
    res.end(body);
    return;
  }

  const route = `${method} ${url.pathname}`;
  const monitor = opts.monitor ?? disabledMonitor;
  if (route === "GET /api/status") return sendJson(res, 200, { ...(await status(opts.configPath)), monitor: monitor.status() });
  if (route === "POST /api/monitor/check") return sendJson(res, 200, await monitor.checkNow());
  if (route === "GET /api/rules") return sendJson(res, 200, { markdown: await loadRulesText() });
  if (route === "POST /api/analyze") return analyze(req, res, opts.configPath);
  if (route === "GET /api/quote") return sendJson(res, 200, await quote(opts.configPath, url.searchParams.get("symbols") ?? ""));

  // 设置向导
  if (route === "GET /api/setup") return sendJson(res, 200, await readSetup(opts.configPath));
  if (route === "POST /api/setup/watchlist") return saved(res, saveWatchlist(opts.configPath, await readJson(req, 256 * 1024)));
  if (route === "POST /api/setup/notify") return saved(res, saveNotify(opts.configPath, await readJson(req, 64 * 1024)));
  if (route === "POST /api/setup/ai") return saved(res, saveAI(opts.configPath, await readJson(req, 64 * 1024)));
  if (route === "POST /api/setup/test-notify") return sendJson(res, 200, await testNotify(opts.configPath));
  if (route === "POST /api/setup/test-ai") return sendJson(res, 200, await testAI(opts.configPath));
  if (route === "GET /api/setup/local-models") return sendJson(res, 200, await localModels(url.searchParams.get("baseURL")));

  // 内置模型
  if (url.pathname.startsWith("/api/local/")) return sendJson(res, 200, await localRoute(req, route, opts.local));

  const m = url.pathname.match(/^\/api\/holdings\/([^/]+)(\/execute|\/reset|\/dismiss)?$/);
  if (m && method === "POST") {
    const symbol = normalizeSymbol(decodeURIComponent(m[1]!)).symbol;
    const body = await readJson(req, 64 * 1024);
    if (m[2] === "/execute") return sendJson(res, 200, await execute(opts.configPath, symbol, body));
    if (m[2] === "/reset") return sendJson(res, 200, await reset(opts.configPath, symbol));
    if (m[2] === "/dismiss") return sendJson(res, 200, await dismiss(opts.configPath, symbol));
    return sendJson(res, 200, await updateHolding(opts.configPath, symbol, body));
  }

  throw new HttpError(404, "未找到");
}

// ---------------- 接口实现 ----------------

async function localRoute(req: IncomingMessage, route: string, local: LocalModelManager | undefined) {
  if (route === "GET /api/local/status") return local ? { supported: true, ...(await local.status()) } : { supported: false };
  if (!local) throw new HttpError(404, "内置模型只能在 gridbot 桌面端中使用");
  if (route === "GET /api/local/logs") return { lines: local.recentLogs() };
  if (!route.startsWith("POST ")) throw new HttpError(404, "未找到");
  const body = await readJson(req, 16 * 1024);
  const variant = typeof body.variant === "string" ? body.variant : "";
  try {
    switch (route) {
      case "POST /api/local/download":
        await local.startDownload(variant, typeof body.source === "string" ? (body.source as never) : undefined);
        break;
      case "POST /api/local/cancel":
        local.cancelDownload();
        break;
      case "POST /api/local/remove":
        await local.remove(variant);
        break;
      case "POST /api/local/load":
        await local.load(variant);
        break;
      case "POST /api/local/unload":
        await local.unload();
        break;
      case "POST /api/local/settings":
        await local.saveSettings({
          source: typeof body.source === "string" ? (body.source as never) : undefined,
          idleMinutes: body.idleMinutes === undefined ? undefined : Number(body.idleMinutes),
        });
        break;
      default:
        throw new HttpError(404, "未找到");
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, (e as Error).message);
  }
  return { ok: true, ...(await local.status()) };
}

/** 控制台首页数据：各市场状态 + 每个标的的行情与规则计算（试运行，不保存状态） */
async function status(configPath: string) {
  const now = new Date();
  const markets = ALL_MARKETS.map((m) => {
    const open = isMarketOpen(m, now);
    const day = dayStatus(m, localTime(m, now).date);
    return {
      market: m,
      holiday: day.closed ? `${day.closed}休市` : day.halfDay ? `${day.halfDay}半日市` : undefined,
      name: MARKETS[m].name,
      open,
      localTime: localTime(m, now).hhmm,
      sessions: describeSessions(m),
      nextOpen: open ? undefined : describeNextOpen([{ market: m, at: nextOpen(m, now) }]),
    };
  });

  // 还没有配置文件：前端引导用户完成设置
  if (!(await access(configPath).then(() => true, () => false))) {
    return { now: now.toISOString(), configPath: path.resolve(configPath), markets, missing: true };
  }
  const config = await loadConfig(configPath);

  let check: Awaited<ReturnType<typeof prepareCheck>>["result"] | undefined;
  let checkError: string | undefined;
  const state = await loadState(config.statePath);
  try {
    check = withoutPending((await prepareCheck(config)).result, state);
  } catch (e) {
    checkError = `获取行情失败：${(e as Error).message}`;
  }

  return {
    now: now.toISOString(),
    configPath: config.path,
    markets,
    settings: publicSettings(config),
    check,
    checkError,
    state: state.symbols,
  };
}

/** 已在"待确认成交"中的档位信号（含 AI 暂缓中的）不再作为新信号显示 */
function withoutPending(check: Awaited<ReturnType<typeof prepareCheck>>["result"], state: StateFile) {
  const items = check.items.map((i) => {
    const st = state.symbols[i.holding.symbol];
    const pending = new Set([...(st?.alerted?.signals ?? []).filter((s) => s.layer === "tier").map((s) => s.ruleId), ...Object.keys(st?.deferred ?? {})]);
    if (!i.evaluation || !pending.size) return i;
    return { ...i, evaluation: { ...i.evaluation, signals: i.evaluation.signals.filter((s) => !(s.layer === "tier" && pending.has(s.ruleId))) } };
  });
  return { ...check, items, signalCount: items.reduce((n, i) => n + (i.evaluation?.signals.length ?? 0), 0) };
}

/** 只返回不含密钥的配置摘要 */
export function publicSettings(config: Config) {
  const ai = config.ai;
  const email = config.notify?.email;
  return {
    interval: config.schedule.interval,
    ai: ai ? { provider: ai.provider, name: PROVIDER_INFO[ai.provider].name, model: ai.model || PROVIDER_INFO[ai.provider].defaultModel, emailComment: ai.emailComment } : null,
    email: email ? { host: email.host, to: email.to } : null,
    // 只返回渠道名称：机器人地址、Key 都是密钥
    channels: [
      ...(email ? [`邮件（${email.to.join("、")}）`] : []),
      ...(config.notify?.webhooks ?? []).map(channelName),
    ],
  };
}

function numberField(body: Record<string, unknown>, key: string, opts: { positive?: boolean } = {}): number | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || (opts.positive && v === 0)) {
    throw new HttpError(400, `${key} 必须是${opts.positive ? "正数" : "非负数"}`);
  }
  return v;
}

async function updateHolding(configPath: string, symbol: string, body: Record<string, unknown>) {
  const patch: HoldingPatch = {
    position: numberField(body, "position"),
    basePrice: numberField(body, "basePrice", { positive: true }),
    // cash 传 null 表示删除该字段（不限制资金）
    cash: body.cash === null ? null : numberField(body, "cash"),
  };
  await updateHoldingInFile(configPath, symbol, patch);
  return { ok: true };
}

/**
 * "已按信号成交"：重新计算一次，保存该标的的状态（标记档位已触发、网格前进），并把持仓更新为成交后的数量。
 * 用户可以传入实际成交后的持仓（部分成交等情况）。
 */
async function execute(configPath: string, symbol: string, body: Record<string, unknown>) {
  const config = await loadConfig(configPath);
  const holding = config.watchlist.find((h) => h.symbol === symbol);
  if (!holding) throw new HttpError(404, `配置中没有 ${symbol}`);
  const state = await loadState(config.statePath);
  const alerted = state.symbols[symbol]?.alerted;
  const { result } = await prepareCheck(config);
  const item = result.items.find((i) => i.holding.symbol === symbol);
  const ev = item?.evaluation;

  // 本次确认的信号：已提醒、待确认的 + 当前新产生的（同一档位只算一次）
  const known = new Set((alerted?.signals ?? []).filter((s) => s.layer === "tier").map((s) => s.ruleId));
  const fresh = (ev?.signals ?? []).filter((s) => !(s.layer === "tier" && known.has(s.ruleId)));
  const signals = [...(alerted?.signals ?? []), ...fresh];
  if (!signals.length) throw new HttpError(409, item?.error ?? item?.skipped ?? "当前没有交易信号，无需确认成交");
  if (ev && fresh.length) state.symbols[symbol] = { ...ev.nextState, alerted, deferred: state.symbols[symbol]?.deferred, updatedAt: new Date().toISOString() };
  if (state.symbols[symbol]) settleConfirmed(state.symbols[symbol]!, signals);

  // 默认按全部成交估算；用户可以填写实际成交后的持仓、可用资金和基准价
  const est = estimateFill(holding, signals, numberField(body, "position"));
  const patch: HoldingPatch = {
    position: est.position,
    cash: body.cash === null ? null : (numberField(body, "cash") ?? est.cash),
    basePrice: numberField(body, "basePrice", { positive: true }) ?? est.basePrice,
  };
  // 先写配置（会校验），再保存状态
  await updateHoldingInFile(configPath, symbol, patch);
  await saveState(config.statePath, state);
  return { ok: true, ...patch };
}

/** 忽略已提醒的信号（没有成交）：清除待确认记录，档位算已触发（AI 暂缓的档位也不再每天重新决策），持仓不变 */
async function dismiss(configPath: string, symbol: string) {
  const config = await loadConfig(configPath);
  const state = await loadState(config.statePath);
  const st = state.symbols[symbol];
  if (st) settleConfirmed(st, st.alerted?.signals ?? []);
  await saveState(config.statePath, state);
  return { ok: true };
}

async function reset(configPath: string, symbol: string) {
  const config = await loadConfig(configPath);
  const state = await loadState(config.statePath);
  delete state.symbols[symbol];
  await saveState(config.statePath, state);
  return { ok: true };
}

/** AI 分析，以 NDJSON 流式返回：meta → extracted → engine → thinking / text → done | error */
async function analyze(req: IncomingMessage, res: ServerResponse, configPath: string) {
  const body = await readJson(req, MAX_BODY);
  const config = await loadConfig(configPath);
  if (!config.ai) throw new HttpError(400, "配置文件中没有 ai 段，无法使用 AI 分析");

  const text = typeof body.text === "string" ? body.text : undefined;
  const symbol = typeof body.symbol === "string" && body.symbol.trim() ? body.symbol.trim() : undefined;
  const rawImages = Array.isArray(body.images) ? body.images : [];
  if (rawImages.length > MAX_IMAGES) throw new HttpError(400, `最多 ${MAX_IMAGES} 张图片`);
  const images: ImageInput[] = rawImages.map((img) => {
    const { mediaType, data } = (img ?? {}) as { mediaType?: unknown; data?: unknown };
    if (typeof mediaType !== "string" || !ALLOWED_IMAGE_TYPES.includes(mediaType) || typeof data !== "string" || !data) {
      throw new HttpError(400, "仅支持 JPG / PNG / WebP / GIF 图片");
    }
    return { mediaType: mediaType as ImageInput["mediaType"], data };
  });

  const ac = new AbortController();
  res.on("close", () => ac.abort()); // 浏览器点"停止"或关闭页面时中止 AI 请求
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
  const send = (obj: object) => res.write(JSON.stringify(obj) + "\n");

  try {
    const client = createAIClient(config.ai);
    send({ t: "meta", v: `${PROVIDER_INFO[client.provider].name} · ${client.model}` });
    const ctx = await prepareAnalysis(config, client, { symbol, text, images, signal: ac.signal });
    if (ctx.extraction) send({ t: "extracted", v: ctx.extraction });
    send({ t: "engine", v: { holding: ctx.holding, quote: ctx.quote, evaluation: ctx.evaluation, portfolio: ctx.portfolio, problems: ctx.problems, source: ctx.source } });
    for await (const ev of client.stream({
      system: await analyzeSystemPrompt(),
      prompt: analyzePrompt(text, ctx, images.length),
      images,
      effort: "high",
      signal: ac.signal,
    })) {
      send(ev);
    }
    send({ t: "done" });
  } catch (e) {
    if (!ac.signal.aborted) {
      send({ t: "error", v: errorMessage(e) });
    }
  } finally {
    res.end();
  }
}

async function saved(res: ServerResponse, p: Promise<void>) {
  await p;
  sendJson(res, 200, { ok: true });
}

/** 查询行情，用于设置向导中核对代码、填入现价 */
async function quote(configPath: string, input: string) {
  const inputs = input.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 20);
  if (!inputs.length) throw new HttpError(400, "缺少代码");
  const source = await loadConfig(configPath).then((c) => c.market.source, () => undefined);
  const parsed = inputs.map((i) => {
    try {
      return { input: i, symbol: normalizeSymbol(i).symbol };
    } catch (e) {
      return { input: i, error: (e as Error).message };
    }
  });
  const symbols = parsed.flatMap((p) => (p.symbol ? [p.symbol] : []));
  let quotes = new Map<string, Quote>();
  // 有港股时附带港元兑人民币汇率，供港股通标的把现价折算成人民币基准价
  const fx = symbols.some((s) => s.startsWith("hk")) ? fetchFx() : undefined;
  if (symbols.length) {
    try {
      quotes = await getQuoteSource(source).fetchQuotes(symbols, { timeoutMs: 10_000 });
    } catch (e) {
      throw new HttpError(502, `获取行情失败：${(e as Error).message}`);
    }
  }
  return {
    fx: await fx,
    quotes: parsed.map((p) => {
      if (!p.symbol) return p;
      const q = quotes.get(p.symbol);
      return q
        ? { input: p.input, symbol: p.symbol, name: q.name, price: q.price, currency: q.currency, market: q.market, lotSize: q.lotSize }
        : { input: p.input, symbol: p.symbol, error: "未查到行情，请检查代码" };
    }),
  };
}

/** 向所有提醒渠道发送测试消息，逐个返回结果 */
async function testNotify(configPath: string) {
  const config = await loadConfig(configPath);
  const notifier = notifierFor(config);
  if (!notifier) throw new HttpError(400, "还没有配置提醒渠道");
  const results = await Promise.allSettled(notifier.channels.map((c) => c.notifier.send(renderTestEmail())));
  return {
    results: results.map((r, i) => ({
      channel: notifier.channels[i]!.name,
      ok: r.status === "fulfilled",
      error: r.status === "rejected" ? ((r.reason as Error)?.message ?? String(r.reason)) : undefined,
    })),
  };
}

/** 列出本地模型服务（Ollama / LM Studio / vLLM，OpenAI 兼容的 /models 接口）上可用的模型 */
async function localModels(baseURL: string | null) {
  const base = (baseURL?.trim() || PROVIDER_INFO.local.baseURL).replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s]+$/i.test(base)) throw new HttpError(400, "API 地址需要以 http:// 或 https:// 开头");
  try {
    const res = await fetch(`${base}/models`, { signal: AbortSignal.timeout(3_000) });
    if (!res.ok) return { ok: false, error: `模型服务返回 HTTP ${res.status}，请检查 API 地址（通常以 /v1 结尾）` };
    const data = (await res.json()) as { data?: { id?: unknown }[] };
    const models = (data.data ?? []).map((m) => String(m.id ?? "")).filter(Boolean).sort();
    return { ok: true, models };
  } catch {
    return { ok: false, error: `连接不上 ${base}：请确认本地模型服务已启动（Ollama：打开 Ollama 应用，或运行 ollama serve）` };
  }
}

/** 用一个很短的请求测试 AI 是否可用 */
async function testAI(configPath: string) {
  const config = await loadConfig(configPath);
  if (!config.ai) throw new HttpError(400, "还没有配置 AI");
  try {
    const client = createAIClient(config.ai);
    const reply = await complete(client, {
      system: "你是连接测试助手。",
      prompt: "请只回复四个字：连接成功",
      effort: "low",
      // 本地模型首次调用需要加载到内存，给更长时间
      signal: AbortSignal.timeout(config.ai.provider === "local" || config.ai.provider === "builtin" ? 300_000 : 60_000),
    });
    return { ok: true, model: `${PROVIDER_INFO[client.provider].name} · ${client.model}`, reply: reply.trim().slice(0, 200) };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

// ---------------- 工具 ----------------

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readJson(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "请求内容过大");
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    return data as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "请求格式错误（需要 JSON 对象）");
  }
}
