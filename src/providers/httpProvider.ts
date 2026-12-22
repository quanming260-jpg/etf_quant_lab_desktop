// 本机 HTTP 数据适配器工厂：local（8710 只读快照）与 desktop（8712 桌面直跑版）共用传输实现。
import type { AppProvider, BootResult } from './types';
import type { Dataset, Meta, RunBundle } from '../types';
import { findDefaultSelection } from '../lib/demo';
import { normalizeRunBundle } from '../lib/normalize';

async function getJson<T = any>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    let detail = '';
    try { const j = await res.json(); detail = j?.detail ? `：${j.detail}` : ''; } catch { /* ignore */ }
    throw new Error(`请求失败 ${res.status}${detail}`);
  }
  return (await res.json()) as T;
}

export function pickSelectionForBundle(ds: Dataset, runId: string, bundleIn: RunBundle): any {
  const bundle = normalizeRunBundle(bundleIn);
  const daily = bundle.daily || [];
  const last = daily.length ? daily[daily.length - 1] : null;
  const y = last ? last.d.slice(0, 4) : '';
  let peak = -Infinity; let date = last ? last.d : '';
  for (const d of daily) { if (y && !d.d.startsWith(y)) continue; if (d.eq > peak) { peak = d.eq; date = d.d; } }
  const day = daily.find((d) => d.d === date) || null;
  let code = '';
  if (day && day.pos.length) {
    const sorted = [...day.pos].sort((a: any, b: any) => (b.mv ?? (b.px ?? 0) * b.q) - (a.mv ?? (a.px ?? 0) * a.q));
    code = sorted[0].c;
  }
  if (!code) {
    const filled = bundle.orders.filter((o: any) => o.filled);
    code = (filled.filter((o: any) => o.exec_date === date).map((o: any) => o.code)[0]) || ([...filled].reverse().map((o: any) => o.code)[0]) || '';
  }
  if (!code) code = ds.meta.etf_codes?.[0] || ds.bars && Object.keys(ds.bars)[0] || '';
  return { runId, date, locked: true, code, tf: 'day', adjust: 'raw', tradeSeq: null, roundId: null, source: 'init' };
}

export function createHttpProvider(mode: 'local' | 'desktop'): AppProvider {
  const loadRun = async (runId: string): Promise<RunBundle> => {
    const [summary, daily, orders, closed] = await Promise.all([
      getJson(`/api/runs/${encodeURIComponent(runId)}/summary`),
      getJson(`/api/runs/${encodeURIComponent(runId)}/daily`),
      getJson(`/api/runs/${encodeURIComponent(runId)}/orders`),
      getJson(`/api/runs/${encodeURIComponent(runId)}/closed`),
    ]);
    return normalizeRunBundle({ summary, daily, orders, closed, rounds: [] });
  };

  const boot = async (selectRunId?: string): Promise<BootResult> => {
    const [meta, verification, intradayVerification, comparison, divergence] = await Promise.all([
      getJson<any>('/api/meta'), getJson<any>('/api/verification'), getJson<any>('/api/verification/intraday'),
      getJson<any>('/api/comparison'), getJson<any>('/api/divergence'),
    ]);
    if (!meta || !Array.isArray(meta.runs)) throw new Error('快照 meta.json 格式异常');
    const ds: Dataset = {
      mode, meta: meta as Meta, bundle: null as any, bundles: {}, verification, intradayVerification, comparison, divergence,
      bars: {}, intraday: {}, intradayMissing: {}, intradayChecked: true,
    };
    if (mode === 'desktop') {
      // 桌面版：每次最多加载一个运行（选中的或最新完成的），避免启动时拉取全部历史
      const rid = selectRunId || (meta.runs[0] && meta.runs[0].run_id) || '';
      if (rid) {
        const b = await loadRun(rid);
        ds.bundles[rid] = b;
        const sel = pickSelectionForBundle(ds, rid, b);
        return { dataset: ds, sel };
      }
      return { dataset: ds, sel: { runId: '', date: '', locked: true, code: '', tf: 'day', adjust: 'raw', tradeSeq: null, roundId: null, source: 'init' } };
    }
    const sel = findDefaultSelection(ds);
    return { dataset: ds, sel };
  };

  return {
    id: mode,
    network: true,
    boot,
    loadRun,
    loadBars: (code: string, runId?: string) => {
      const q = `/api/bars/${encodeURIComponent(code)}?adjust=raw${mode === 'desktop' && runId ? `&run=${encodeURIComponent(runId)}` : ''}`;
      return getJson(q);
    },
    loadIntraday: (code: string, tf: string) => getJson(`/api/intraday/${encodeURIComponent(code)}/${encodeURIComponent(tf)}`),
    loadVerification: () => getJson('/api/verification'),
    loadIntradayVerification: () => getJson('/api/verification/intraday'),
    loadComparison: () => getJson('/api/comparison'),
    loadDivergence: () => getJson('/api/divergence'),
  };
}
