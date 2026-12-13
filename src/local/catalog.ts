// 内置模型目录：桌面端可以下载并在本机运行的模型，以及下载源。
// 文件大小和 sha256 来自 Hugging Face（unsloth/Qwen4-35B-A3B-GGUF，固定到下面的版本），下载后逐个校验。

export interface ModelFile {
  /** 仓库内路径 */
  path: string;
  /** 字节数 */
  size: number;
  sha256: string;
}

export interface ModelVariant {
  /** 量化版本，也是配置文件 ai.model 的值 */
  id: string;
  label: string;
  /** 给用户看的一句话 */
  note: string;
  /**
   * 建议的最少内存（字节）：第 1 个文件要放进显存才快，engram 表按需从 SSD 读取。
   * Apple 芯片默认只有约 70% 的内存可以给 GPU 用，所以要比文件大不少。
   */
  minMemory: number;
  /** 按 llama.cpp 分片顺序：第 1 个是主体，第 2 个是 engram（每层 n-gram 嵌入表） */
  files: [ModelFile, ModelFile];
}

export interface ModelInfo {
  id: string;
  name: string;
  repo: string;
  /** Hugging Face 上固定的提交，避免仓库更新后文件和 sha256 对不上 */
  revision: string;
  license: string;
  /** 识别截图用的视觉投影 */
  mmproj: ModelFile;
  variants: ModelVariant[];
  /** 官方推荐的采样参数（思考模式） */
  sampling: { temperature: number; topP: number; topK: number; minP: number };
  /** 上下文长度：行情 + 截图 + 规则约 1–2 万 token，留出思考的余量 */
  contextSize: number;
  /** 模型自带 MTP 层，可以投机解码 */
  mtp: boolean;
}

/** 内存按系统的口径（1024³）；留 10% 余量，避免标称 32 GB 的机器因统计误差被判为不够 */
const memGB = (n: number) => n * 1024 ** 3 * 0.9;
const ENGRAM_IQ4_NL: Omit<ModelFile, "path"> = {
  size: 11520258240,
  sha256: "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4",
};

export const QWEN4: ModelInfo = {
  id: "qwen4-35b-a3b",
  name: "Qwen4-35B-A3B",
  repo: "unsloth/Qwen4-35B-A3B-GGUF",
  revision: "252c8a4e6592fd0e6e9a603f0230eb55eddcbe5c",
  license: "Apache-2.0",
  mmproj: {
    path: "mmproj-F16.gguf",
    size: 899283200,
    sha256: "3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6",
  },
  variants: [
    {
      id: "UD-Q4_K_XL",
      label: "标准（4-bit）",
      note: "效果最好，需要 48 GB 以上内存",
      minMemory: memGB(48),
      files: [
        {
          path: "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf",
          size: 24719106144,
          sha256: "df7f699db92f4950ec820c89925eb40d912ea6a4c3f0388610b37ffe8a9421e6",
        },
        { path: "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf", ...ENGRAM_IQ4_NL },
      ],
    },
    {
      id: "UD-Q3_K_XL",
      label: "均衡（3-bit）",
      note: "效果略降，需要 32 GB 以上内存",
      minMemory: memGB(32),
      files: [
        {
          path: "UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf",
          size: 19360743520,
          sha256: "8f74f0d5a9dda914c5dc2046249002d529cdbb84155559514921779d68b61810",
        },
        { path: "UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00002-of-00002.gguf", ...ENGRAM_IQ4_NL },
      ],
    },
    {
      id: "UD-IQ2_XXS",
      label: "省内存（2-bit）",
      note: "效果明显下降，16–24 GB 内存可用（会比较慢）",
      minMemory: memGB(16),
      files: [
        {
          path: "UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00001-of-00002.gguf",
          size: 11876524128,
          sha256: "a3279790ac5ed52479275f9d7877f473f98261620541184d51a46d4414e2cc3b",
        },
        { path: "UD-IQ2_XXS/Qwen4-35B-A3B-UD-IQ2_XXS-00002-of-00002.gguf", ...ENGRAM_IQ4_NL },
      ],
    },
  ],
  sampling: { temperature: 1.0, topP: 0.95, topK: 20, minP: 0 },
  contextSize: 32768,
  mtp: true,
};

export type SourceId = "huggingface" | "hf-mirror" | "modelscope";

export const SOURCES: Record<SourceId, { name: string; note: string }> = {
  huggingface: { name: "Hugging Face", note: "官方源，海外网络快" },
  "hf-mirror": { name: "HF 镜像（hf-mirror.com）", note: "国内可直连" },
  modelscope: { name: "魔搭社区（ModelScope）", note: "国内速度快" },
};

export function isSourceId(v: unknown): v is SourceId {
  return typeof v === "string" && v in SOURCES;
}

/** 文件在某个下载源上的地址（都支持断点续传；内容以 sha256 为准） */
export function fileURL(model: ModelInfo, source: SourceId, file: ModelFile): string {
  const p = file.path.split("/").map(encodeURIComponent).join("/");
  switch (source) {
    case "huggingface":
      return `https://huggingface.co/${model.repo}/resolve/${model.revision}/${p}`;
    case "hf-mirror":
      return `https://hf-mirror.com/${model.repo}/resolve/${model.revision}/${p}`;
    case "modelscope":
      // 魔搭的提交号与 Hugging Face 不同，取 master，下载后同样校验 sha256
      return `https://modelscope.cn/models/${model.repo}/resolve/master/${p}`;
  }
}

export function findVariant(model: ModelInfo, id: string | undefined): ModelVariant | undefined {
  return model.variants.find((v) => v.id === id);
}

/** 按本机内存推荐版本：选内存够用的里面效果最好的；都不够时选最小的 */
export function recommendVariant(model: ModelInfo, totalMemory: number): ModelVariant {
  return model.variants.find((v) => totalMemory >= v.minMemory) ?? model.variants.at(-1)!;
}

/** 某个版本需要的全部文件（含识别截图用的视觉投影） */
export function filesOf(model: ModelInfo, variant: ModelVariant): ModelFile[] {
  return [...variant.files, model.mmproj];
}

/** 文件名（不含目录） */
export function baseName(file: ModelFile): string {
  return file.path.split("/").at(-1)!;
}
