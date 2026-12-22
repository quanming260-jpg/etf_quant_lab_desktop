// Tauri 运行时检测与 IPC 调用封装（仅桌面入口按需动态导入；local/demo 共享页面不引用本模块）。
// 说明：Tauri 运行时中不发起任何 HTTP 请求，全部经 Rust 枚举窄命令；浏览器打开 8712 时不会被误启用。
export const IS_TAURI_RUNTIME: boolean =
  typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window);

export class IpcError extends Error {
  code: string | null;
  constructor(message: string, code: string | null = null) {
    super(message);
    this.code = code;
  }
}

let coreMod: any = null;

export async function tauriInvoke<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!IS_TAURI_RUNTIME) throw new IpcError('当前不在 Tauri 桌面运行时中', 'not_tauri');
  if (!coreMod) coreMod = await import('@tauri-apps/api/core');
  try {
    const invokeFn = coreMod.invoke as <R>(c: string, a?: Record<string, unknown>) => Promise<R>;
    return await invokeFn<T>(cmd, args);
  } catch (e: any) {
    if (e && typeof e === 'object' && typeof e.message === 'string') {
      throw new IpcError(String(e.message), e.code != null ? String(e.code) : null);
    }
    throw new IpcError(String(e), null);
  }
}
