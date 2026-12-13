// 内置模型的运行时：桌面端启动时注册模型管理器，AI 调用（provider: builtin）通过这里取得推理服务。
// 命令行没有推理引擎，不注册，调用时提示只能在桌面端使用。

import type { BuiltinLease } from "./manager.js";

export interface BuiltinRuntime {
  acquire(variant: string | undefined, signal?: AbortSignal): Promise<BuiltinLease>;
}

let runtime: BuiltinRuntime | undefined;

export function setBuiltinRuntime(r: BuiltinRuntime | undefined): void {
  runtime = r;
}

export function getBuiltinRuntime(): BuiltinRuntime | undefined {
  return runtime;
}
