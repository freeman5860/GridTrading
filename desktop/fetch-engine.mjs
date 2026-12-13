// 下载桌面端内置的推理引擎（llama.cpp 的 llama-server），放到 desktop/engine/<平台>-<架构>/。
// 版本和 sha256 固定在下面；升级时改 VERSION 和对应的哈希（GitHub release 页面的 digest）。
//
// 用法：node desktop/fetch-engine.mjs [平台] [架构]   默认当前机器，如 darwin arm64 / win32 x64 / linux x64

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "b13083";
const ASSETS = {
  // Apple 芯片用 Metal 加速
  "darwin-arm64": { file: `llama-${VERSION}-bin-macos-arm64.tar.gz`, sha256: "b80b74810e85e8164d528191fe5e9f0ea1dc2763e4dedd7baed7887219254f09" },
  "darwin-x64": { file: `llama-${VERSION}-bin-macos-x64.tar.gz`, sha256: "06327c7060f187ee591919c2081d2a4840bf589af25f7480bdeb5bf49cf89486" },
  // Windows / Linux 用 Vulkan：NVIDIA、AMD、Intel 显卡都能加速，没有显卡时自动用 CPU
  "win32-x64": { file: `llama-${VERSION}-bin-win-vulkan-x64.zip`, sha256: "2481f9c9d63a03bbc9c0a116843f3e1ba5e4fb27472464f43def80b871728755" },
  "linux-x64": { file: `llama-${VERSION}-bin-ubuntu-vulkan-x64.tar.gz`, sha256: "ca9377735a47468e48e623e1ad3f7c5c87fb19f22884d73f75d131591e118a64" },
};

const platform = process.argv[2] ?? process.platform;
const arch = process.argv[3] ?? process.arch;
const key = `${platform}-${arch}`;
const asset = ASSETS[key];
if (!asset) {
  console.error(`不支持的平台：${key}（支持 ${Object.keys(ASSETS).join("、")}）`);
  process.exit(1);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(HERE, "engine", key);
const stamp = path.join(out, "VERSION");
if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === `${VERSION} ${asset.sha256}`) {
  console.log(`推理引擎已是 ${VERSION}：${out}`);
  process.exit(0);
}

const url = `https://github.com/ggml-org/llama.cpp/releases/download/${VERSION}/${asset.file}`;
console.log(`下载 ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
const buf = Buffer.from(await res.arrayBuffer());
const digest = createHash("sha256").update(buf).digest("hex");
if (digest !== asset.sha256) throw new Error(`sha256 不一致：${digest}，预期 ${asset.sha256}`);

// 解压到单独的临时目录，只复制需要的文件
const work = mkdtempSync(path.join(tmpdir(), "gridbot-engine-"));
try {
  const archive = path.join(work, asset.file);
  writeFileSync(archive, buf);
  const extracted = path.join(work, "x");
  mkdirSync(extracted);
  if (asset.file.endsWith(".zip") && process.platform !== "win32") execFileSync("unzip", ["-q", archive, "-d", extracted]);
  else execFileSync("tar", ["-xf", archive, "-C", extracted]);

  const binName = platform === "win32" ? "llama-server.exe" : "llama-server";
  const binDir = findDir(extracted, binName);
  if (!binDir) throw new Error(`压缩包中没有 ${binName}`);

  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const isLib = (name) => /\.(dylib|dll)$/.test(name) || /\.so(\.\d+)*$/.test(name);
  // 其他命令行工具（bench、quantize 等）各自的实现库用不到
  const otherTool = (name) => /-impl\./.test(name) && !/server-impl\./.test(name);
  const wanted = (name) => name === binName || name === "LICENSE" || (isLib(name) && !otherTool(name));
  let n = 0;
  for (const name of readdirSync(binDir)) {
    if (!wanted(name)) continue;
    // 保留符号链接（macOS / Linux 的共享库版本链接）
    cpSync(path.join(binDir, name), path.join(out, name), { verbatimSymlinks: true });
    n++;
  }
  writeFileSync(stamp, `${VERSION} ${asset.sha256}\n`);
  console.log(`推理引擎 ${VERSION}（${n} 个文件）→ ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

function findDir(dir, name) {
  if (existsSync(path.join(dir, name))) return dir;
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    if (statSync(p).isDirectory()) {
      const found = findDir(p, name);
      if (found) return found;
    }
  }
  return undefined;
}
