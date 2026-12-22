// K 线数据构建（第二轮修复版）：日/周/月/30m/5m；原始 / 仅调拆分 / 总回报完整复权；交易标记严格按目标 ETF 归属、按真实时间桶映射。
//
// 复权定义：
//  - raw  原始价（成交、估值、默认显示）
//  - split 仅调拆分：原始 OHLC × 已生效拆分累计因子（分红不调整）
//  - tr / qfq 总回报信号价（完整复权，含拆分+分红再投；前复权式）：按日期对齐 signal 收盘价换算因子（OHLC 同乘该因子一次），不再二次乘因子
//  - hfq 后复权式显示：总回报信号价 ÷ 末值（常数缩放；仅图表显示）
// 所有模式 OHLC 使用同一个、且只应用一次的因子；周/月 K 先对逐日合法复权后聚合。
import type { BarFile, OrderRow, Position, Round, IntradayData, CorpEvent } from '../types';
import { aggregate, sma } from './indicators';
import { adjustFactorFor } from './enrich_factor';

export interface KBar { t: string; d: string; o: number; h: number; l: number; c: number; v: number | null; a: number | null; dir: 'day' | '30m' | '5m'; factor?: number }
export interface Marker {
  barIndex: number; kind: 'buy' | 'add' | 'sell' | 'reduce' | 'blocked' | 'signal'; label: string; order: OrderRow | null; color: string;
  hollow?: boolean; below?: boolean; round?: Round | null; key: string; valueY?: number; count?: number; orders?: OrderRow[];
}
export interface KLineModel {
  bars: KBar[]; markers: Marker[]; events: CorpEvent[]; factor: (number | null)[]; signalFactor: (number | null)[];
  adjustNote: string; missingReason: string | null; missingRange?: [string, string] | null; nearestDate?: { date: string; idx: number } | null;
  partialDays?: Record<string, number>; intradayTf?: '30m' | '5m'; source: string; isAdjusted: boolean;
  splitEvents: { idx: number; ev: CorpEvent }[]; targetCode: string; markerStats: { total: number; foreign: number; byKind: Record<string, number> };
}
export type AdjustMode = 'raw' | 'split' | 'tr' | 'qfq' | 'hfq';

const KIND_COLOR: Record<string, string> = { buy: '#ff5d5d', add: '#f2c14e', sell: '#2dd4a7', reduce: '#5b8def', blocked: '#9aa7b8', signal: '#a78bfa' };
export const KIND_LABEL: Record<string, string> = { buy: 'B买', add: 'A加', sell: 'S卖', reduce: 'R减', blocked: 'X拒', signal: '信号' };

export function normCode(c: unknown): string {
  let s = String(c ?? '').trim();
  if (/^\d+\.0$/.test(s)) s = s.slice(0, -2);
  return s;
}
/** 周/月桶键：周 = 周一日期（ISO 周），月 = YYYY-MM */
export function weekKey(d: string): string {
  const t = new Date(d + 'T00:00:00Z'); const w = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - w); return t.toISOString().slice(0, 10);
}
export function bucketKeyOfDate(d: string, tf: 'day' | 'week' | 'month'): string {
  if (tf === 'month') return d.slice(0, 7);
  if (tf === 'week') return weekKey(d);
  return d;
}
function r3(x: number) { return Math.round(x * 1000) / 1000; }

/** 逐日复权因子序列（与 bf.bars 同长；1 = 不调整）。仅基于原始价与已核公司行为；与 signal 按真实日期对齐 */
export function factorSeries(bf: BarFile, mode: AdjustMode, cutDate?: string | null): { f: number[]; note: string; isAdjusted: boolean } {
  const n = bf.bars.length;
  if (mode === 'raw') return { f: new Array(n).fill(1), note: '原始价格（不复权）', isAdjusted: false };
  if (mode === 'split') {
    const pre = adjustFactorFor(bf, 'split') as number[];
    return { f: pre, note: '仅调整拆分（原始 OHLC × 已生效拆分累计因子；分红不调整）', isAdjusted: pre.some((x) => x !== 1) };
  }
  const sigMap = new Map(bf.signal.map((s) => [s.d, s.c]));
  const f: number[] = new Array(n).fill(1);
  let ok = 0;
  for (let i = 0; i < n; i++) { const b = bf.bars[i]; const sc = sigMap.get(b.d); if (sc && sc > 0 && b.c > 0) { f[i] = sc / b.c; ok++; } }
  if (ok === 0) return { f: new Array(n).fill(1), note: '缺总回报信号价（不可用）', isAdjusted: false };
  if (mode === 'hfq') {
    // 以截断日（若给定）或末值作为基准分母：盲盘下未来数据被篡改不影响 hfq 输出
    let base = f[n - 1] || 1;
    if (cutDate) { for (let i = n - 1; i >= 0; i--) { if (bf.bars[i].d <= cutDate) { base = f[i] || 1; break; } } }
    return { f: f.map((x) => x / base), note: '后复权式显示（总回报信号价 ÷ 末值，常数缩放；仅图表）', isAdjusted: true };
  }
  return { f, note: '完整复权 · 总回报信号价（61_ 因果重建：拆分 + 分红再投，前复权式；仅图表/信号，不用于成交估值）', isAdjusted: true };
}

/** 用同一因子缩放 OHLC（仅一次） */
export function applyFactor(b: { o: number; h: number; l: number; c: number }, f: number) {
  if (!Number.isFinite(f) || f === 1) return { o: b.o, h: b.h, l: b.l, c: b.c };
  return { o: r3(b.o * f), h: r3(b.h * f), l: r3(b.l * f), c: r3(b.c * f) };
}

/** 给定日期所在 bar 的下标（日：精确日期；周/月：所属周/月聚合 bar；分钟：当日最后一根） */
export function barIndexForDate(bars: KBar[], tf: 'day' | 'week' | 'month' | '30m' | '5m', date: string): number | null {
  if (!bars.length || !date) return null;
  if (tf === 'day') { for (let i = bars.length - 1; i >= 0; i--) if (bars[i].d === date) return i; return null; }
  if (tf === 'week' || tf === 'month') {
    const k = bucketKeyOfDate(date, tf);
    for (let i = bars.length - 1; i >= 0; i--) if (bucketKeyOfDate(bars[i].d, tf) === k) return i;
    return null;
  }
  let last: number | null = null;
  for (let i = bars.length - 1; i >= 0; i--) { if (bars[i].d === date) { last = i; break; } if (bars[i].d < date) break; }
  return last;
}

export function buildKline(bf: BarFile, tf: 'day' | 'week' | 'month' | '30m' | '5m', adjust: string, ordersIn: OrderRow[], dailyDates: string[], intraday?: IntradayData | null, cutDate?: string | null, roundsIn?: Round[]): KLineModel {
  const targetCode = normCode(bf.code);
  const empty: KLineModel = { bars: [], markers: [], events: [], factor: [], signalFactor: [], adjustNote: '', missingReason: null, source: bf.source, isAdjusted: false, splitEvents: [], targetCode, markerStats: { total: 0, foreign: 0, byKind: {} } };
  const isMinute = tf === '30m' || tf === '5m';
  if (isMinute && !intraday) return { ...empty, missingReason: '缺少该标的的分钟数据' };
  const adj = factorSeries(bf, adjust as AdjustMode, cutDate);
  let raw: KBar[];
  let intradayTf: '30m' | '5m' | undefined; let partialDays: Record<string, number> | undefined;
  if (isMinute) {
    const ib = intraday!; intradayTf = ib.tf; partialDays = ib.partialDays;
    raw = ib.bars.map((b) => ({ t: b.dt.slice(0, 16), d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, a: null, dir: ib.tf as '30m' | '5m' }));
  } else {
    raw = bf.bars.map((b, i) => { const a = applyFactor(b, adj.f[i]); return { t: b.d, d: b.d, o: a.o, h: a.h, l: a.l, c: a.c, v: b.v, a: b.a, dir: 'day' as const, factor: adj.f[i] }; });
    if (tf === 'week' || tf === 'month') raw = aggregate(raw, tf).map((b) => ({ t: b.d, d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, a: b.a, dir: 'day' as const }));
  }
  if (cutDate) raw = raw.filter((b) => b.d <= cutDate);
  if (!raw.length) return { ...empty, missingReason: '区间内无行情' };
  const factorNum: number[] = isMinute ? raw.map(() => 1) : raw.map((b) => {
    if (tf === 'day') return b.factor ?? 1;
    const bi = bf.bars.findIndex((x) => x.d === b.d); return bi >= 0 ? adj.f[bi] : 1;
  });
  const factor: (number | null)[] = factorNum.map((x) => x);
  let adjustNote = adj.note;
  let isAdjusted = adj.isAdjusted;
  if (isMinute && adjust !== 'raw') {
    // 分钟线为原始价；非 raw 模式按最新一日因子常数缩放（保持末日原始价），只缩放一次
    const k = adj.f[bf.bars.length - 1] ?? 1;
    raw = raw.map((b) => { const a = applyFactor(b, k); return { ...b, o: a.o, h: a.h, l: a.l, c: a.c, factor: k }; });
    for (let i = 0; i < factorNum.length; i++) factorNum[i] = k;
    adjustNote = `分钟线（${intradayTf === '5m' ? '5 分钟' : '30 分钟'}，原始分钟价）按最新交易日因子常数缩放显示：${adj.note}`;
    isAdjusted = k !== 1;
  }
  // 事件
  const events: CorpEvent[] = [];
  const splitEvents: { idx: number; ev: CorpEvent }[] = [];
  for (const e of bf.events) {
    if (cutDate && e.date > cutDate) continue;
    let idx = -1;
    if (tf === 'week' || tf === 'month') { const k = bucketKeyOfDate(e.date, tf); idx = raw.findIndex((b) => bucketKeyOfDate(b.d, tf) === k); }
    else if (tf === 'day') idx = raw.findIndex((b) => b.d === e.date);
    else { for (let i = raw.length - 1; i >= 0; i--) { if (raw[i].d === e.date) { idx = i; break; } if (raw[i].d < e.date) break; } }
    if (idx >= 0) { const evx = { ...e, _idx: idx } as any; events.push(evx); splitEvents.push({ idx, ev: evx }); }
  }

  // ===== 交易标记：严格按目标 ETF 过滤；按真实执行日 → 时间桶；周/月按所属周/月聚合并保留全部订单明细 =====
  const ownOrders = (ordersIn || []).filter((o) => normCode(o.code) === targetCode);
  const markers: Marker[] = [];
  const roundBySeq = new Map<number, Round>();
  for (const r of roundsIn || []) { if (normCode(r.code) !== targetCode) continue; for (const seq of r.orders) roundBySeq.set(seq, r); }
  const agg = new Map<string, Marker>();
  const factorForDate = (date: string): number => {
    if (adjust === 'raw') return 1;
    if (isMinute) return (raw[0]?.factor ?? 1); // 分钟 K 非 raw：与 K 线一致的常数缩放因子 k
    if (tf === 'day') { const bi = raw.findIndex((b) => b.d === date); return bi >= 0 ? (factorNum[bi] ?? 1) : 1; }
    const bi = barIndexForDate(raw, tf, date); return bi !== null ? (factorNum[bi] ?? 1) : 1;
  };
  const scaleOrder = (o: OrderRow, f: number): OrderRow => {
    if (f === 1 || !Number.isFinite(f)) return o;
    return { ...o, exec_px_raw: o.exec_px, open_px_raw: o.open_px, px_factor: f, exec_px: o.exec_px !== null ? +(o.exec_px * f).toFixed(6) : null, open_px: o.open_px !== null ? +(o.open_px * f).toFixed(6) : null } as any;
  };
  for (const o of ownOrders) {
    if (!o.exec_date) continue;
    if (cutDate) { if (o.exec_date > cutDate || o.sig_date > cutDate) continue; }
    if (o.kind === 'blocked') {
      const idx = barIndexForDate(raw, tf, o.exec_date);
      if (tf === 'week' || tf === 'month' || isMinute) {
        if (idx !== null) {
          const key = `${idx}|blocked`;
          const ex = agg.get(key);
          if (ex) { ex.count = (ex.count || 1) + 1; ex.orders!.push(o); ex.label = `X${ex.count}`; }
          else { const m: Marker = { barIndex: idx, kind: 'blocked', label: 'X', order: o, orders: [o], count: 1, color: KIND_COLOR.blocked, hollow: true, key: `o${o.seq}` }; agg.set(key, m); markers.push(m); }
        }
      } else {
        const sidx = barIndexForDate(raw, tf, o.sig_date);
        if (idx !== null) markers.push({ barIndex: idx, kind: 'blocked', label: 'X', order: o, orders: [o], count: 1, color: KIND_COLOR.blocked, hollow: true, key: `o${o.seq}` });
        if (sidx !== null) markers.push({ barIndex: sidx, kind: 'signal', label: '', order: o, orders: [o], count: 1, color: KIND_COLOR.signal, key: `s${o.seq}` });
      }
      continue;
    }
    // 成交单：执行日必须落在该 ETF 自身行情的时间桶内，否则不绘制（停牌/未上市等，不虚构位置）
    const idx = barIndexForDate(raw, tf, o.exec_date);
    if (idx === null) continue;
    const f = factorForDate(o.exec_date);
    const oo = scaleOrder(o, f);
    if (tf === 'week' || tf === 'month' || isMinute) {
      const key = `${idx}|${o.kind}`;
      const ex = agg.get(key);
      if (ex) { ex.count = (ex.count || 1) + 1; ex.orders!.push(o); ex.label = `${KIND_LABEL[o.kind]}${ex.count}`; continue; }
      const m: Marker = { barIndex: idx, kind: o.kind, label: KIND_LABEL[o.kind], order: oo, orders: [o], count: 1, color: KIND_COLOR[o.kind], below: o.kind === 'sell' || o.kind === 'reduce', key: `o${o.seq}`, round: roundBySeq.get(o.seq) || null };
      agg.set(key, m); markers.push(m);
      continue;
    }
    markers.push({ barIndex: idx, kind: o.kind, label: KIND_LABEL[o.kind], order: oo, orders: [o], count: 1, color: KIND_COLOR[o.kind], below: o.kind === 'sell' || o.kind === 'reduce', key: `o${o.seq}`, round: roundBySeq.get(o.seq) || null });
    if (tf === 'day') {
      const sidx = barIndexForDate(raw, tf, o.sig_date);
      if (sidx !== null) markers.push({ barIndex: sidx, kind: 'signal', label: '', order: o, orders: [o], count: 1, color: KIND_COLOR.signal, key: `s${o.seq}` });
    }
  }
  const byKind: Record<string, number> = {}; let total = 0; let foreign = 0;
  for (const m of markers) { if (m.kind === 'blocked' || m.kind === 'signal') continue; for (const o of m.orders || (m.order ? [m.order] : [])) { total++; byKind[o.kind] = (byKind[o.kind] || 0) + 1; if (normCode(o.code) !== targetCode) foreign++; } }
  const sigByDate = new Map<string, number>(); for (const sg of bf.signal) sigByDate.set(sg.d, sg.c);
  const rawByDate = new Map<string, number>(); for (const rb of bf.bars) rawByDate.set(rb.d, rb.c);
  const signalFactor: (number | null)[] = isMinute ? raw.map(() => null) : raw.map((b) => { const sc = sigByDate.get(b.d); const rc = rawByDate.get(b.d); return sc && rc ? sc / rc : null; });
  return { bars: raw, markers, events, factor: factorNum, signalFactor, adjustNote, missingReason: null, nearestDate: null, partialDays, intradayTf, source: intraday ? intraday.source : bf.source, isAdjusted, splitEvents, targetCode, markerStats: { total, foreign, byKind } };
}

/** 将账户日映射到 K 线 bar 索引（分钟周期：当日最后一根；周/月：所属周/月） */
export function accountDateToBarIndex(bars: KBar[], date: string, tf: string): number | null {
  return barIndexForDate(bars, tf as any, date);
}
export function nearestBar(bars: KBar[], date: string): { date: string; idx: number } | null {
  if (!bars.length) return null;
  let lo = 0, hi = bars.length - 1; let best = 0;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (bars[mid].d <= date) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  return { date: bars[best].d, idx: best };
}
export const MA_LIST = [5, 10, 20, 60, 120, 250];
export function computeMas(bars: KBar[], on: number[]): Record<number, (number | null)[]> { const c = bars.map((b) => b.c); const o: Record<number, (number | null)[]> = {}; for (const n of on) o[n] = sma(c, n); return o; }
export function positionValues(d: { risk_weight?: number; pos: Position[]; eq?: number }): (number | null)[] { return d.pos.map((p) => p.mv); }
