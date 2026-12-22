// 技术指标（仅用于可视化研究，不改变原策略交易逻辑）。每个指标附带公式、参数与数据来源说明。
import type { BarRow, IntradayBar } from '../types';

export interface KBar { t: string; d: string; o: number; h: number; l: number; c: number; v: number | null; a: number | null; raw: BarRow | IntradayBar; dir: 'day' | '30m' | '5m' }

export interface IndicatorDef { id: string; name: string; subtitle: string; formula: string; params: string; source: string; group: '主图叠加' | '副图' | '策略真实指标' }
export const INDICATOR_DEFS: IndicatorDef[] = [
  { id: 'MA', name: 'MA 均线', subtitle: 'MA5 / MA10 / MA20 / MA60 / MA120 / MA250', formula: 'MA(n)_t = mean(close_{t-n+1..t})', params: 'n = 5, 10, 20, 60, 120, 250（周K/月K 按同参数根数）', source: '主图叠加：所选复权模式下的收盘价', group: '主图叠加' },
  { id: 'VOL', name: 'VOL 成交量', subtitle: '成交量与均量', formula: 'VOL_t = volume_t；MAVOL(n)_t = mean(volume_{t-n+1..t})', params: 'n = 5, 10', source: '原始日线/分钟线成交量（单位见行情核验）', group: '副图' },
  { id: 'MACD', name: 'MACD 指数平滑异同', subtitle: 'DIF / DEA / 柱', formula: 'EMA12 − EMA26 = DIF；DEA = EMA9(DIF)；BAR = 2×(DIF − DEA)', params: 'fast=12, slow=26, signal=9', source: '收盘价（所选复权模式）', group: '副图' },
  { id: 'RSI', name: 'RSI 相对强弱', subtitle: 'RSI(6) / RSI(12)', formula: 'RSI(n) = 100 − 100 / (1 + RS)；RS = Wilder 平滑上涨均值 / 下跌均值', params: 'n = 6, 12', source: '收盘价（所选复权模式）', group: '副图' },
  { id: 'KDJ', name: 'KDJ 随机指标', subtitle: 'K / D / J', formula: 'RSV = (C − LLV(L,n)) / (HHV(H,n) − LLV(L,n)) × 100；K = 2/3·K₋₁ + 1/3·RSV；D = 2/3·D₋₁ + 1/3·K；J = 3K − 2D', params: 'n=9, m1=3, m2=3；初值 K=D=50', source: '最高/最低/收盘（所选复权模式）', group: '副图' },
  { id: 'BOLL', name: 'BOLL 布林带', subtitle: '中轨 / 上轨 / 下轨', formula: 'MID = MA(n)；UP = MID + k×STD(close, n, n−1)；DN = MID − k×STD', params: 'n = 20, k = 2', source: '收盘价（所选复权模式）；标准差为样本标准差', group: '副图' },
  { id: 'ATR', name: 'ATR 平均真实波幅', subtitle: 'ATR(14) / TR', formula: 'TR = max(H−L, |H−C₋₁|, |L−C₋₁|)；ATR = Wilder 平滑(TR, n)', params: 'n = 14', source: '最高/最低/前收盘（所选复权模式）', group: '副图' },
  { id: 'ST', name: 'SuperTrend 超级趋势', subtitle: '方向 / 轨道', formula: 'HL2 = (H+L)/2；基本轨道 = HL2 ∓ mult×ATR(n)；按前值与价格穿越规则滚动切换', params: 'n = 10, mult = 3', source: '（阶段二研究指标）', group: '副图' },
  { id: 'MOM', name: '动量收益率', subtitle: '20 日 / 60 日动量', formula: 'MOM(n)_t = close_t / close_{t−n} − 1', params: 'n = 20, 60', source: '（阶段二研究指标）', group: '副图' },
  { id: 'HV', name: '历史波动率', subtitle: '20 日年化波动', formula: 'HV(n) = STD(ln(C_t/C_{t−1}), n) × √252', params: 'n = 20', source: '（阶段二研究指标）', group: '副图' },
  { id: 'RS', name: '相对强弱（相对沪深300）', subtitle: '20 日相对收益', formula: 'RS(n)_t = R_ETF(n)_t − R_510300(n)_t（n 日收益之差）', params: 'n = 20, 60', source: '（阶段二研究指标；基准 510300 原始价）', group: '副图' },
  { id: 'DDHIGH', name: '距离历史高点回撤', subtitle: '距历史最高收盘价', formula: 'DDHIGH_t = close_t / max(close_1..t) − 1', params: '全历史滚动高点（起点为当前加载区间首日）', source: '（阶段二研究指标）', group: '副图' },
];
export const MA_COLORS: Record<number, string> = { 5: '#f2f756', 10: '#f28c28', 20: '#e040fb', 60: '#3fa9f5', 120: '#4cd964', 250: '#ffffff' };

export function sma(arr: number[], n: number): (number | null)[] { const out: (number | null)[] = []; let s = 0; for (let i = 0; i < arr.length; i++) { s += arr[i]; if (i >= n) s -= arr[i - n]; out.push(i >= n - 1 ? s / n : null); } return out; }
export function ema(arr: number[], n: number): number[] { const k = 2 / (n + 1); const out: number[] = []; let prev = arr[0] ?? 0; for (let i = 0; i < arr.length; i++) { prev = i === 0 ? arr[0] : arr[i] * k + prev * (1 - k); out.push(prev); } return out; }
export function macd(c: number[], f = 12, s = 26, sig = 9) { const ef = ema(c, f), es = ema(c, s); const dif = c.map((_, i) => ef[i] - es[i]); const dea = ema(dif, sig); return { dif, dea, bar: dif.map((x, i) => 2 * (x - dea[i])) }; }
export function rsi(c: number[], n: number): (number | null)[] { const out: (number | null)[] = []; let up = 0, dn = 0; for (let i = 0; i < c.length; i++) { if (i === 0) { out.push(null); continue; } const ch = c[i] - c[i - 1]; const g = Math.max(ch, 0), l = Math.max(-ch, 0); if (i <= n) { up += g; dn += l; if (i < n) { out.push(null); continue; } up /= n; dn /= n; } else { up = (up * (n - 1) + g) / n; dn = (dn * (n - 1) + l) / n; } out.push(dn === 0 ? 100 : 100 - 100 / (1 + up / dn)); } return out; }
export function kdj(h: number[], l: number[], c: number[], n = 9) { const K: (number | null)[] = [], D: (number | null)[] = [], J: (number | null)[] = []; let k = 50, d = 50; for (let i = 0; i < c.length; i++) { const s = Math.max(0, i - n + 1); const hh = Math.max(...h.slice(s, i + 1)), ll = Math.min(...l.slice(s, i + 1)); const rsv = hh === ll ? 50 : (c[i] - ll) / (hh - ll) * 100; k = (2 / 3) * k + rsv / 3; d = (2 / 3) * d + k / 3; K.push(k); D.push(d); J.push(3 * k - 2 * d); } return { K, D, J }; }
export function boll(c: number[], n = 20, k = 2) { const mid = sma(c, n); const up: (number | null)[] = [], dn: (number | null)[] = []; for (let i = 0; i < c.length; i++) { if (i < n - 1) { up.push(null); dn.push(null); continue; } const seg = c.slice(i - n + 1, i + 1); const m = seg.reduce((a, b) => a + b, 0) / n; const sd = Math.sqrt(seg.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1)); up.push(m + k * sd); dn.push(m - k * sd); } return { mid, up, dn }; }
export function atr(h: number[], l: number[], c: number[], n = 14) { const TR: number[] = []; for (let i = 0; i < c.length; i++) { TR.push(i === 0 ? h[i] - l[i] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]))); } const out: (number | null)[] = []; let prev = 0; for (let i = 0; i < c.length; i++) { if (i < n) { prev += TR[i]; if (i === n - 1) { prev /= n; out.push(prev); } else out.push(null); } else { prev = (prev * (n - 1) + TR[i]) / n; out.push(prev); } } return out; }
export function supertrend(h: number[], l: number[], c: number[], n = 10, mult = 3) { const a = atr(h, l, c, n); const line: (number | null)[] = [], up: (boolean | null)[] = []; let fu = 0, fl = 0, dir = 1; for (let i = 0; i < c.length; i++) { const av = a[i]; if (av === null) { line.push(null); up.push(null); continue; } const hl2 = (h[i] + l[i]) / 2; let u = hl2 + mult * av, lw = hl2 - mult * av; if (i === 0) { fu = u; fl = lw; dir = 1; line.push(lw); up.push(true); continue; } fu = c[i - 1] > fu ? Math.max(u, fu) : u; fl = c[i - 1] < fl ? Math.min(lw, fl) : lw; if (c[i] > fu) dir = 1; else if (c[i] < fl) dir = -1; line.push(dir === 1 ? fl : fu); up.push(dir === 1); } return { line, up }; }
export function momentum(c: number[], n: number) { return c.map((_, i) => i >= n ? c[i] / c[i - n] - 1 : null); }
export function hv(c: number[], n = 20) { const lr = c.map((x, i) => i === 0 ? 0 : Math.log(x / c[i - 1])); const out: (number | null)[] = []; for (let i = 0; i < c.length; i++) { if (i < n) { out.push(null); continue; } const seg = lr.slice(i - n + 1, i + 1); const m = seg.reduce((a, b) => a + b, 0) / n; const sd = Math.sqrt(seg.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1)); out.push(sd * Math.sqrt(252)); } return out; }
export function ddFromHigh(c: number[]) { let hwm = -Infinity; return c.map((x) => { hwm = Math.max(hwm, x); return x / hwm - 1; }); }

/** 由真实日 K 聚合周/月 K（按实际交易日聚合：周=ISO 周，月=自然月） */
export function aggregate(bars: { d: string; o: number; h: number; l: number; c: number; v: number | null; a: number | null }[], by: 'week' | 'month') {
  const map = new Map<string, { d: string; o: number; h: number; l: number; c: number; v: number | null; a: number | null; n: number }>();
  const monday = (ds: string) => { const t = new Date(ds + 'T00:00:00Z'); const w = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - w); return t.toISOString().slice(0, 10); };
  for (const b of bars) {
    const k = by === 'week' ? monday(b.d) : b.d.slice(0, 7);
    const cur = map.get(k);
    if (!cur) map.set(k, { d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, a: b.a, n: 1 });
    else { cur.d = b.d; cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l); cur.c = b.c; cur.n++; if (b.v !== null) cur.v = (cur.v ?? 0) + b.v; if (b.a !== null) cur.a = (cur.a ?? 0) + b.a; }
  }
  return [...map.entries()].map(([k, x]) => ({ key: k, ...x }));
}
