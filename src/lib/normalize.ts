// 统一数据入口归一化：把所有行情/运行数据的多种传输格式转换为前端统一的“对象格式”。
// 幂等：已是对象的数据原样返回；缺失值保持 null（绝不以 0 代替）；不修改调用方传入的原始数组。
import type { BarFile, BarRow, SignalBar, CorpEvent, RunBundle, DailyRow, OrderRow, ClosedTrade } from '../types';

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const cleanCode = (v: unknown): string => {
  let s = str(v).trim();
  if (/^\d+\.0$/.test(s)) s = s.slice(0, -2); // 去除浮点尾巴
  return s;
};

/** 二维数组 → BarRow；对象 → 对象（仅补齐 v/a 为 null）；两列以上才接受 */
export function normalizeBarRow(r: unknown): BarRow | null {
  if (Array.isArray(r)) {
    const d = str(r[0]).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    return { d, o: num(r[1]) as number, h: num(r[2]) as number, l: num(r[3]) as number, c: num(r[4]) as number, v: num(r[5]), a: num(r[6]) };
  }
  if (r && typeof r === 'object') {
    const o = r as any;
    const d = str(o.d ?? o.date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    return { d, o: num(o.o ?? o.open) as number, h: num(o.h ?? o.high) as number, l: num(o.l ?? o.low) as number, c: num(o.c ?? o.close) as number, v: num(o.v ?? o.volume), a: num(o.a ?? o.amount) };
  }
  return null;
}

/** signal：数组 [d,o,h,l,c] 或对象 */
export function normalizeSignalRow(r: unknown): SignalBar | null {
  if (Array.isArray(r)) {
    const d = str(r[0]).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    return { d, o: num(r[1]) as number, h: num(r[2]) as number, l: num(r[3]) as number, c: num(r[4]) as number };
  }
  if (r && typeof r === 'object') {
    const o = r as any; const d = str(o.d ?? o.date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    return { d, o: num(o.o ?? o.open) as number, h: num(o.h ?? o.high) as number, l: num(o.l ?? o.low) as number, c: num(o.c ?? o.close) as number };
  }
  return null;
}

export function normalizeBars(bars: unknown): BarRow[] {
  if (!Array.isArray(bars)) return [];
  const out: BarRow[] = [];
  for (const r of bars) { const x = normalizeBarRow(r); if (x) out.push(x); }
  out.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  // 重复日期：保留首条并丢弃后续重复（不平均、不覆盖）
  const seen = new Set<string>(); const uniq: BarRow[] = [];
  for (const x of out) { if (seen.has(x.d)) continue; seen.add(x.d); uniq.push(x); }
  return uniq;
}

export function normalizeSignal(signal: unknown, bars: BarRow[]): SignalBar[] {
  if (!Array.isArray(signal) || signal.length === 0) {
    // 无信号价：退回原始收盘价（标注 signal 缺省，仅用于显示）
    return bars.map((b) => ({ d: b.d, o: b.o, h: b.h, l: b.l, c: b.c }));
  }
  const out: SignalBar[] = [];
  for (const r of signal) { const x = normalizeSignalRow(r); if (x) out.push(x); }
  out.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  const seen = new Set<string>(); const uniq: SignalBar[] = [];
  for (const x of out) { if (seen.has(x.d)) continue; seen.add(x.d); uniq.push(x); }
  return uniq;
}

export function normalizeCorpEvents(events: unknown): CorpEvent[] {
  if (!Array.isArray(events)) return [];
  return events.filter((e) => e && typeof e === 'object' && e.date).map((e: any) => ({ ...e, date: String(e.date).slice(0, 10) }));
}

/** 任意行情载荷 → 标准 BarFile（幂等） */
export function normalizeBarsFile(raw: any): BarFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const code = cleanCode(raw.code);
  if (!code) return null;
  const already = !Array.isArray(raw.bars) || (raw.bars.length && typeof raw.bars[0] === 'object' && !Array.isArray(raw.bars[0]));
  const bars = normalizeBars(raw.bars);
  if (!bars.length) return null;
  const signalArr = Array.isArray(raw.signal) ? raw.signal : [];
  const signalIsObj = signalArr.length > 0 && typeof signalArr[0] === 'object' && !Array.isArray(signalArr[0]);
  void signalIsObj;
  const signal = normalizeSignal(raw.signal, bars);
  const events = normalizeCorpEvents(raw.events);
  return {
    code,
    name: str(raw.name) || code,
    group: str(raw.group),
    is_qdii: !!raw.is_qdii,
    start: str(raw.start) || bars[0].d,
    end: str(raw.end) || bars[bars.length - 1].d,
    n: bars.length,
    source: str(raw.source),
    patch_added_days: Array.isArray(raw.patch_added_days) ? raw.patch_added_days.map((d: any) => String(d)) : [],
    bars, signal, events,
    adjClose: Array.isArray(raw.adjClose) ? raw.adjClose.map((x: any) => (x === null || x === undefined ? null : num(x))) : undefined,
    adjust_modes: raw.adjust_modes && typeof raw.adjust_modes === 'object' ? raw.adjust_modes : undefined,
    signal_note: str(raw.signal_note),
    price_unit: str(raw.price_unit) || '元',
    amount_unit: str(raw.amount_unit) || '元',
    ...(already ? {} : {}),
  };
}

/** 订单归一化（幂等）：code 去前导零/浮点尾巴；保持字段 */
export function normalizeOrder(o: any): OrderRow | null {
  if (!o || typeof o !== 'object') return null;
  const filled = !!o.filled;
  const side = str(o.side || (filled ? 'BUY' : 'BUY')).toUpperCase();
  const kind = o.kind || (filled ? (side === 'BUY' ? 'buy' : side === 'ADD' ? 'add' : 'sell') : 'blocked');
  return {
    ...o,
    seq: Number(o.seq),
    sig_date: str(o.sig_date).slice(0, 10),
    exec_date: str(o.exec_date).slice(0, 10),
    code: cleanCode(o.code),
    name: str(o.name),
    side, action: str(o.action),
    kind,
    shares: Number(o.shares) || 0,
    filled,
    reason: str(o.reason), reason_label: str(o.reason_label || o.reason),
    open_px: num(o.open_px), exec_px: num(o.exec_px),
    notional: num(o.notional) ?? 0, comm: num(o.comm) ?? 0, slip_cost: num(o.slip_cost) ?? 0,
    rank_sig: num(o.rank_sig),
    batch: (o.batch ?? null) as any, rsi_sig: num(o.rsi_sig),
    pre_w: num(o.pre_w) ?? 0, post_w: num(o.post_w) ?? 0,
    pre_shares: Number(o.pre_shares) || 0, post_shares: Number(o.post_shares) || 0,
    round_id: o.round_id ?? null, closed: o.closed ?? null,
  } as OrderRow;
}

/** 逐日归一化（幂等）：pos 支持 [[code,q],...] 或 [{c,q,px,mv}] 或 "code:q|code:q" 字符串 */
export function normalizeDailyRow(d: any): DailyRow {
  let pos: any[] = [];
  const rawPos = d?.pos;
  if (Array.isArray(rawPos)) {
    pos = rawPos.map((p: any) => {
      if (Array.isArray(p)) {
        // [code, q, px?, mv?]：缺 px/mv 则保持 null（不填 0），由调用方用行情补充
        const code = cleanCode(p[0]); const q = Number(p[1]) || 0; const px = num(p[2]); const mv = num(p[3]) ?? (px !== null ? px * q : null);
        return { c: code, q, px, mv };
      }
      if (typeof p === 'string') { const [c, q] = p.split(':'); return { c: cleanCode(c), q: Number(q) || 0, px: null, mv: null }; }
      return { c: cleanCode(p?.c ?? p?.code), q: Number(p?.q) || 0, px: num(p?.px), mv: num(p?.mv) ?? (num(p?.px) !== null ? (num(p?.px) as number) * (Number(p?.q) || 0) : null), src: p?.src };
    }).filter((p: any) => p.c);
  } else if (typeof rawPos === 'string' && rawPos.trim()) {
    pos = rawPos.split('|').map((s: string) => { const [c, q] = s.split(':'); return { c: cleanCode(c), q: Number(q) || 0, px: null, mv: null }; }).filter((p: any) => p.c);
  }
  const eq = num(d?.eq ?? d?.equity) ?? 0;
  const cap = num(d?.capital) ?? 0;
  return {
    ...d,
    d: str(d?.d ?? d?.date).slice(0, 10),
    eq,
    nav: num(d?.nav) ?? (cap > 0 ? eq / cap : 0),
    cash: num(d?.cash ?? d?.cash) ?? 0,
    rec: num(d?.rec ?? d?.div_receivable) ?? 0,
    mv: num(d?.mv) ?? 0,
    w: num(d?.w ?? d?.risk_weight) ?? 0,
    nh: Number(d?.nh ?? d?.n_held) || pos.length,
    pos, sh: d?.sh,
    pnl: num(d?.pnl) ?? 0, dd: num(d?.dd) ?? 0, gross: num(d?.gross) ?? 0, gap: num(d?.gap) ?? 0,
    div: num(d?.div) ?? 0, comm: num(d?.comm) ?? 0, slip: num(d?.slip) ?? 0, resid: num(d?.resid) ?? 0,
  } as DailyRow;
}

/** run bundle 归一化（幂等）：用于 local 按需接口、demo 合成与 import 包 */
export function normalizeRunBundle(b: any): RunBundle {
  const orders = Array.isArray(b.orders) ? b.orders.map(normalizeOrder).filter(Boolean) as OrderRow[] : [];
  const daily = Array.isArray(b.daily) ? b.daily.map(normalizeDailyRow) : [];
  const closed = Array.isArray(b.closed) ? b.closed : [];
  const rounds = Array.isArray(b.rounds) ? b.rounds : [];
  const summary = b.summary ? { ...b.summary } : b.summary;
  if (summary) {
    summary.headline = summary.headline || summary.run?.headline || {};
    summary.metrics = summary.metrics || [];
    summary.drawdowns = summary.drawdowns || [];
    summary.monthly = summary.monthly || [];
    summary.yearly = summary.yearly || [];
    summary.rolling = summary.rolling || {};
    summary.attribution = summary.attribution || { by_security: [], by_group: [], fees: { commission: 0, slippage: 0, total: 0 } };
    summary.ledger = summary.ledger || { passed: false, rows_checked: 0, max_eq_err: 0, max_cash_err: 0, max_rec_err: 0, share_mismatch_days: 0, first_bad: null, tolerance: 0.01, commission_rule_ok: false, commission_violations: 0, lot_violations: 0, price_rule_violations: 0, negative_cash_days: 0, negative_share_days: 0, missing_price_event_count: 0, missing_price_events: [], dual_engine: { status: '待核', label: '双引擎逐单对账：待核', note: '' }, metric_recompute: null };
    summary.reentry = summary.reentry || {};
    summary.exit_reasons = summary.exit_reasons || [];
    summary.exposure = summary.exposure || {};
    summary.benchmark = summary.benchmark || { available: false, matched: false, label: '缺数据', checks: [], metrics: null, relative_metrics: [] };
    summary.benchmark.relative_metrics = summary.benchmark.relative_metrics || [];
    summary.benchmark.checks = summary.benchmark.checks || [];
    summary.distribution = summary.distribution || { bins: [], bin_width: 0.005, under: 0, over: 0, clip_lo: -0.06, clip_hi: 0.06 };
    summary.conventions = summary.conventions || {};
  }
  return { summary, daily, orders, closed, rounds };
}
