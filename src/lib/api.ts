// 本地只读 API（local 模式）：所有请求均为同源 /api，不访问外网。
async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`请求失败 ${res.status}: ${url}`);
  return (await res.json()) as T;
}
export const api = {
  meta: () => getJson<any>('/api/meta'),
  verification: () => getJson<any>('/api/verification'),
  intradayVerification: () => getJson<any>('/api/verification/intraday'),
  comparison: () => getJson<any>('/api/comparison'),
  divergence: () => getJson<any>('/api/divergence'),
  summary: (runId: string) => getJson<any>(`/api/runs/${encodeURIComponent(runId)}/summary`),
  daily: (runId: string) => getJson<any>(`/api/runs/${encodeURIComponent(runId)}/daily`),
  orders: (runId: string) => getJson<any>(`/api/runs/${encodeURIComponent(runId)}/orders`),
  closed: (runId: string) => getJson<any>(`/api/runs/${encodeURIComponent(runId)}/closed`),
  bars: (code: string) => getJson<any>(`/api/bars/${encodeURIComponent(code)}?adjust=raw`),
  barsAdjust: (code: string, adjust: string) => getJson<any>(`/api/bars/${encodeURIComponent(code)}?adjust=${encodeURIComponent(adjust)}`),
  intraday: (code: string, tf: string) => getJson<any>(`/api/intraday/${encodeURIComponent(code)}/${encodeURIComponent(tf)}`),
  health: () => getJson<any>('/api/health'),
};
