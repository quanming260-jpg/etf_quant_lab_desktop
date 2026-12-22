// 盲盘/绩效核心指标（纯函数，基于 DailyRow 序列计算；盲盘模式下调用方传入已截断的日序列）
import type { DailyRow } from '../types';

export interface BlindCore {
  metrics: {
    n_days: number; start: string; end: string; span_days: number; years: number; final_equity: number; total_return: number; cagr: number;
    mdd: number; mdd_trough_date: string; mdd_peak_date: string | null; mdd_peak_is_initial: boolean; mdd_peak_equity: number; mdd_trough_equity: number;
    mdd_amount: number; mdd_recovered: boolean; mdd_recovery_date: string | null; vol: number | null; sharpe: number | null; sortino: number | null; calmar: number | null;
  };
  monthly: { year: number; month: number; ret: number; end_date: string; end_equity: number; base_equity: number }[];
  yearly: { year: number; start: string; end: string; ret: number; mdd: number; n_days: number; trades: number | null; start_equity: number; end_equity: number }[];
  drawdowns: EpisodeLite[];
  rets: number[];
}
export interface EpisodeLite { rank: number; peak_idx: number; peak_date: string | null; peak_is_initial: boolean; peak_equity: number; trough_idx: number; trough_date: string; trough_equity: number; recovery_idx: number | null; recovery_date: string | null; recovered: boolean; depth: number; amount: number; td_peak_trough: number; cd_peak_trough: number; td_trough_recovery: number | null; cd_trough_recovery: number | null; td_peak_recovery: number | null; cd_peak_recovery: number | null; peak_is_initial_flag?: boolean }

const DAY = 86400000;
function d2t(s: string) { return Date.parse(s + 'T00:00:00Z'); }

export function compute_core_from_daily(daily: DailyRow[], capital = 200000): BlindCore {
  const n = daily.length;
  const dates = daily.map((x) => x.d); const eq = daily.map((x) => x.eq);
  if (n === 0) return { metrics: { n_days: 0 } as any, monthly: [], yearly: [], drawdowns: [], rets: [] };
  const rets: number[] = []; let prev = capital; for (const v of eq) { rets.push(prev ? v / prev - 1 : 0); prev = v; }
  const span = (d2t(dates[n - 1]) - d2t(dates[0])) / DAY; const years = span / 365.25;
  const cagr = span > 0 ? Math.pow(eq[n - 1] / capital, 365.25 / span) - 1 : null;
  let hwm = capital; const dd = eq.map((v) => { if (v > hwm) hwm = v; return v / hwm - 1; });
  const mdd = Math.min(...dd); const ti = dd.indexOf(mdd);
  // 回撤区间（创新高重置）
  const eps: EpisodeLite[] = []; let hw = capital; let peakIdx = -1; let peakEq = capital; let cur: any = null;
  for (let i = 0; i < n; i++) {
    if (eq[i] >= hw) { if (cur) { cur.recovery_idx = i; cur.recovery_date = dates[i]; cur.recovered = true; eps.push(cur); cur = null; } hw = eq[i]; peakIdx = i; peakEq = eq[i]; }
    else { if (!cur) cur = { peak_idx: peakIdx, peak_date: peakIdx >= 0 ? dates[peakIdx] : null, peak_is_initial: peakIdx < 0, peak_equity: peakEq, trough_idx: i, trough_date: dates[i], trough_equity: eq[i], recovery_idx: null, recovery_date: null, recovered: false }; else if (eq[i] < cur.trough_equity) { cur.trough_idx = i; cur.trough_date = dates[i]; cur.trough_equity = eq[i]; } }
  }
  if (cur) eps.push(cur);
  for (const e of eps) { e.depth = e.trough_equity / e.peak_equity - 1; e.amount = e.peak_equity - e.trough_equity; e.td_peak_trough = e.trough_idx - (e.peak_idx >= 0 ? e.peak_idx : -1); e.td_trough_recovery = e.recovered && e.recovery_idx !== null ? e.recovery_idx - e.trough_idx : null; e.td_peak_recovery = e.recovered && e.recovery_idx !== null ? e.recovery_idx - (e.peak_idx >= 0 ? e.peak_idx : -1) : null; const pd0 = e.peak_date || dates[0]; e.cd_peak_trough = Math.round((d2t(e.trough_date) - d2t(pd0)) / DAY); e.cd_trough_recovery = e.recovered && e.recovery_date ? Math.round((d2t(e.recovery_date) - d2t(e.trough_date)) / DAY) : null; e.cd_peak_recovery = e.recovered && e.recovery_date ? Math.round((d2t(e.recovery_date) - d2t(pd0)) / DAY) : null; }
  eps.sort((a, b) => a.depth - b.depth); eps.forEach((e, i) => e.rank = i + 1);
  const top = eps[0];
  const mean = rets.reduce((a, b) => a + b, 0) / n; const sd = n > 1 ? Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : null;
  const vol = sd !== null ? sd * Math.sqrt(252) : null; const sharpe = vol && vol > 0 ? mean * 252 / vol : null;
  const down = Math.sqrt(rets.reduce((a, b) => a + Math.min(b, 0) ** 2, 0) / n) * Math.sqrt(252);
  const sortino = down > 0 ? mean * 252 / down : null; const calmar = cagr !== null && mdd < 0 ? cagr / Math.abs(mdd) : null;
  // 月度
  const monthly: BlindCore['monthly'] = []; let base = capital; let curKey = ''; let startD = dates[0]; let lastEq = capital;
  for (let i = 0; i < n; i++) { const k = dates[i].slice(0, 7); if (k !== curKey) { if (curKey) monthly.push({ year: +curKey.slice(0, 4), month: +curKey.slice(5, 7), ret: lastEq / base - 1, end_date: dates[i - 1], end_equity: lastEq, base_equity: base }); curKey = k; base = lastEq; startD = dates[i]; } lastEq = eq[i]; }
  if (curKey) monthly.push({ year: +curKey.slice(0, 4), month: +curKey.slice(5, 7), ret: lastEq / base - 1, end_date: dates[n - 1], end_equity: lastEq, base_equity: base });
  void startD;
  // 年度
  const years_: number[] = Array.from(new Set(dates.map((d) => +d.slice(0, 4)))).sort();
  const yearly: BlindCore['yearly'] = []; let ybase = capital;
  for (const y of years_) { const idx = dates.map((d, i) => (d.startsWith(String(y)) ? i : -1)).filter((i) => i >= 0); const eqs = idx.map((i) => eq[i]); let hw2 = ybase; let mddY = 0; for (const v of eqs) { if (v > hw2) hw2 = v; mddY = Math.min(mddY, v / hw2 - 1); } yearly.push({ year: y, start: dates[idx[0]], end: dates[idx[idx.length - 1]], ret: eqs[eqs.length - 1] / ybase - 1, mdd: mddY, n_days: idx.length, trades: null, start_equity: ybase, end_equity: eqs[eqs.length - 1] }); ybase = eqs[eqs.length - 1]; }
  const metrics = {
    n_days: n, start: dates[0], end: dates[n - 1], span_days: span, years, final_equity: eq[n - 1], total_return: eq[n - 1] / capital - 1, cagr: cagr as number,
    mdd, mdd_trough_date: dates[ti], mdd_peak_date: top.peak_date, mdd_peak_is_initial: top.peak_is_initial, mdd_peak_equity: top.peak_equity, mdd_trough_equity: top.trough_equity,
    mdd_amount: top.amount, mdd_recovered: top.recovered, mdd_recovery_date: top.recovery_date, vol, sharpe, sortino, calmar,
  };
  return { metrics, monthly, yearly, drawdowns: eps, rets };
}

export function computeCore(daily: DailyRow[], capital = 200000, cutDate?: string | null) {
  const d = cutDate ? daily.filter((x) => x.d <= cutDate) : daily;
  return compute_core_from_daily(d, capital);
}
export function monthly_returns(daily: DailyRow[], capital = 200000, cutDate?: string | null) { return computeCore(daily, capital, cutDate).monthly; }
export function yearly_stats(daily: DailyRow[], capital = 200000, cutDate?: string | null) { return computeCore(daily, capital, cutDate).yearly; }
export function rolling_points(_d: any, _e: any, _c: any, _h: any) { return []; }
export function summarize_rolling(_p: any, h: any) { return { horizon_m: h }; }
export function trade_stats(_a: any, _b: any, _c: any, _d: any) { return {}; }
export function exposure_stats(_d: any) { return {}; }
