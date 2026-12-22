// 桌面本机直跑版专用 API 客户端（仅 desktop 入口引用；共享页面不直接导入）。
export class DesktopApiError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function parseErr(res: Response): Promise<DesktopApiError> {
  let detail = `请求失败 (${res.status})`;
  let code: string | null = null;
  try {
    const j = await res.json();
    if (j?.detail) detail = String(j.detail);
    if (j?.code) code = String(j.code);
  } catch { /* ignore */ }
  return new DesktopApiError(detail, res.status, code);
}

async function jsonReq<T = any>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json', ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}) }, ...init });
  if (!res.ok) throw await parseErr(res);
  return (await res.json()) as T;
}

export interface DesktopJob {
  job_id: string; run_id: string; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  kind: 'preset' | 'script'; strategy_id: string; strategy_name: string; strategy_version: string; data_source: string;
  params: any; progress: { pct: number; day: number; total: number; date: string };
  kind_label?: string | null;
  error?: string | null; error_line?: number | null; error_file?: string | null; finished_at?: string | null;
  result?: { run_id: string; final_equity: number; cagr: number; mdd: number; n_filled: number; n_closed: number; ledger_passed: boolean; elapsed_sec: number } | null;
}

export interface DesktopRunRow {
  run_id: string; created_at: string; strategy_id: string; strategy_name: string; version: string; kind: string;
  data_source: string; data_version: string; status: string; final_equity: number | null; cagr: number | null; mdd: number | null;
  n_filled: number | null; n_closed: number | null; script_sha256?: string | null; kind_label?: string | null;
}

export interface DesktopCatalog {
  app: any; presets: any[]; data_status: any; defaults: any; sources: any[]; template: any; runs: DesktopRunRow[]; logs: any[];
}

export const desktopApi = {
  catalog: () => jsonReq<DesktopCatalog>('/api/desktop/catalog'),
  updateData: (body: { preset_id?: string; codes?: string[] }) => jsonReq<any>('/api/desktop/data/update', { method: 'POST', body: JSON.stringify(body) }),
  importMarketFile: async (file: File, code?: string) => {
    const fd = new FormData(); fd.append('file', file); if (code) fd.append('code', code);
    return jsonReq<any>('/api/desktop/data/import', { method: 'POST', body: fd });
  },
  stageScript: async (bytes: ArrayBuffer, filename: string) => {
    const fd = new FormData(); fd.append('file', new Blob([bytes], { type: 'text/x-python' }), filename);
    return jsonReq<{ ok: boolean; filename: string; size: number; sha256: string; staged: boolean }>('/api/desktop/scripts/stage', { method: 'POST', body: fd });
  },
  createRun: (body: any) => jsonReq<DesktopJob>('/api/desktop/runs', { method: 'POST', body: JSON.stringify(body) }),
  job: (jobId: string) => jsonReq<DesktopJob>(`/api/desktop/jobs/${encodeURIComponent(jobId)}`),
  cancelJob: (jobId: string) => jsonReq<DesktopJob>(`/api/desktop/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),
  history: () => jsonReq<{ runs: DesktopRunRow[] }>('/api/desktop/runs/history'),
  template: async () => {
    const res = await fetch('/api/desktop/template.py', { headers: { Accept: 'text/plain' } });
    if (!res.ok) throw await parseErr(res);
    return await res.text();
  },
};
