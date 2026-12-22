// 桌面前端传输桥：
// - Tauri 运行时（安装态 .app/.dmg）：全部走原生 IPC 窄命令（零 HTTP、原生文件选择/另存为对话框、不透明令牌）。
// - 普通浏览器打开 8712（开发/浏览器直跑版）：保持原有 HTTP 行为（httpProvider + desktopApi）。
import { desktopApi, DesktopApiError, type DesktopCatalog, type DesktopJob } from './api';
import { IS_TAURI_RUNTIME as TAURI_RUNTIME, IpcError, tauriInvoke } from '../src/providers/tauriInvoke';

export const IS_TAURI_RUNTIME = TAURI_RUNTIME;

export interface ScriptPick { token: string; filename: string; size: number; sha256: string; }
export interface ScriptDropInfo extends Partial<ScriptPick> { ok: boolean; error?: string; code?: string; }
export interface MarketPick { token: string; filename: string; size: number; }
export interface SaveResult { saved: boolean; cancelled?: boolean; filename?: string; rows?: number; }

export class BridgeError extends Error {
  code: string | null;
  constructor(message: string, code: string | null = null) {
    super(message);
    this.code = code;
  }
}

function toBridgeError(e: any): BridgeError {
  if (e instanceof BridgeError) return e;
  if (e instanceof IpcError || e instanceof DesktopApiError) return new BridgeError(e.message, e.code ?? null);
  if (e && typeof e === 'object' && typeof e.message === 'string') return new BridgeError(e.message, e.code != null ? String(e.code) : null);
  return new BridgeError(String(e), null);
}

const IS_TAURI = TAURI_RUNTIME;

async function ipc<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args);
  } catch (e) {
    throw toBridgeError(e);
  }
}

function watchBrowserJob(jobId: string, onJob: (st: DesktopJob) => void, onError: (e: any) => void): () => void {
  let stopped = false;
  const iv = setInterval(async () => {
    if (stopped) return;
    try {
      const st = await desktopApi.job(jobId);
      if (!stopped) onJob(st);
    } catch (e) {
      if (!stopped) {
        stopped = true;
        clearInterval(iv);
        onError(e);
      }
    }
  }, 300);
  return () => { stopped = true; clearInterval(iv); };
}

export const bridge = {
  isTauri: IS_TAURI,

  async catalog(): Promise<DesktopCatalog> {
    if (IS_TAURI) return ipc<DesktopCatalog>('desktop_catalog');
    try { return await desktopApi.catalog(); } catch (e) { throw toBridgeError(e); }
  },

  async updateData(body: { preset_id?: string; codes?: string[] }) {
    if (IS_TAURI) return ipc<any>('desktop_market_refresh', { presetId: body.preset_id ?? null, codes: body.codes ?? null });
    try { return await desktopApi.updateData(body); } catch (e) { throw toBridgeError(e); }
  },

  async importMarketFile(file: File, code?: string) {
    // 仅浏览器 8712 路径使用（原生文件输入）；Tauri 走 pickMarketFile + importMarketToken
    try { return await desktopApi.importMarketFile(file, code); } catch (e) { throw toBridgeError(e); }
  },

  async pickMarketFile(): Promise<MarketPick | null> {
    return ipc<MarketPick | null>('desktop_pick_market_file');
  },

  async importMarketToken(token: string, code?: string) {
    return ipc<any>('desktop_import_market_file', { token, code: code ?? null });
  },

  async pickScriptFile(): Promise<ScriptPick | null> {
    return ipc<ScriptPick | null>('desktop_pick_script_file');
  },

  /** 浏览器路径：暂存（只存字节不执行）-> 复核 SHA-256 -> 启动任务 */
  async startScriptRunBrowser(bytes: ArrayBuffer, filename: string, sha: string, dataSource: string, params: any): Promise<DesktopJob> {
    try {
      const staged = await desktopApi.stageScript(bytes, filename);
      if (staged.sha256 !== sha) throw new BridgeError('服务端复核 SHA-256 与本地计算不一致，已中止', 'hash_mismatch');
      return await desktopApi.createRun({
        kind: 'script', script_sha256: staged.sha256, client_sha256: sha, script_filename: staged.filename,
        confirmed: true, data_source: dataSource, params,
      });
    } catch (e) {
      throw toBridgeError(e);
    }
  },

  /** Tauri 路径：Rust 重读文件复核哈希 -> Sidecar 暂存复核 -> 启动独立 worker */
  async startScriptRun(token: string, dataSource: string, params: any): Promise<DesktopJob> {
    return ipc<DesktopJob>('desktop_start_script_run', { token, dataSource, params });
  },

  async createPresetRun(presetId: string, dataSource: string, params: any): Promise<DesktopJob> {
    if (IS_TAURI) return ipc<DesktopJob>('desktop_start_preset_run', { presetId, dataSource, params });
    try {
      return await desktopApi.createRun({ kind: 'preset', strategy_id: presetId, data_source: dataSource, params });
    } catch (e) {
      throw toBridgeError(e);
    }
  },

  async cancelJob(jobId: string): Promise<DesktopJob> {
    if (IS_TAURI) return ipc<DesktopJob>('desktop_cancel_job', { jobId });
    try { return await desktopApi.cancelJob(jobId); } catch (e) { throw toBridgeError(e); }
  },

  async templateText(): Promise<string> {
    return desktopApi.template();
  },

  async saveTemplate(): Promise<SaveResult> {
    return ipc<SaveResult>('desktop_export_template');
  },

  async exportCsv(runId: string): Promise<SaveResult> {
    return ipc<SaveResult>('desktop_export_csv', { runId });
  },

  /** 监听任务进度：浏览器每 300ms 轮询；Tauri 监听 Rust 转发的 Sidecar 事件 + 1s 兜底查询。返回停止函数。 */
  watchJob(jobId: string, onJob: (st: DesktopJob) => void, onError: (e: any) => void): () => void {
    if (!IS_TAURI) return watchBrowserJob(jobId, onJob, onError);
    let stopped = false;
    let unlisten: (() => void) | null = null;
    let iv: any = null;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (unlisten) { try { unlisten(); } catch { /* ignore */ } unlisten = null; }
      if (iv) { clearInterval(iv); iv = null; }
    };
    const handle = (st: DesktopJob) => {
      if (stopped || !st) return;
      onJob(st);
      if (st.status === 'completed' || st.status === 'failed' || st.status === 'cancelled') stop();
    };
    void (async () => {
      try {
        const [{ listen }, st0] = await Promise.all([
          import('@tauri-apps/api/event'),
          ipc<DesktopJob>('desktop_job_status', { jobId }),
        ]);
        if (stopped) return;
        unlisten = await listen<DesktopJob>('eql-job', (ev) => {
          const p = ev.payload as any;
          if (p && p.job_id === jobId) handle(p);
        });
        if (stopped) { if (unlisten) { unlisten(); unlisten = null; } return; }
        handle(st0);
        if (!stopped) {
          iv = setInterval(() => {
            void ipc<DesktopJob>('desktop_job_status', { jobId }).then((st) => handle(st)).catch(() => { /* 事件已覆盖，轮询失败静默 */ });
          }, 1000);
        }
      } catch (e) {
        if (!stopped) { stop(); onError(e); }
      }
    })();
    return stop;
  },

  /** 原生拖入 .py：Rust 读取字节并计算 SHA-256 后以不透明令牌通知前端（不暴露路径）；确认前不导入不执行。 */
  async onScriptDropped(cb: (info: ScriptDropInfo) => void): Promise<() => void> {
    if (!IS_TAURI) return () => {};
    const { listen } = await import('@tauri-apps/api/event');
    return await listen<ScriptDropInfo>('eql-script-dropped', (ev) => cb(ev.payload as any));
  },
};
