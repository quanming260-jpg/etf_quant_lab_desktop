// 右侧账户图表：收益表现（净值/权益/累计收益/基准/超额/E1E2/多策略/对数）、回撤水下曲线、仓位变化（互斥分类 / 单只 ETF 堆叠）。
// 三图共享日期轴与十字光标；交易标记与所选区间；点击/悬停 → 全局日期。
// R12：PerfChart + DrawdownChart 共享 ZoomController，实现 1:1 联动滚轮缩放 / 左键拖拽平移 / filterMode:'filter' Y 轴自适应；
// 复用 R7/R8 的持久化视窗 + 拖拽/单击隔离 + 选中日期线增量更新（防回弹、不误选日）；最大回撤区间红框加「最大回撤区间」标签并支持显隐开关。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { EChart, echarts } from './EChart';
import type { DailyRow, Episode, OrderRow, RunBundle, RunMeta, CrossSeries, Round, BarFile } from '../types';
import { fmtNum, fmtPct, fmtMoney } from '../lib/format';
import type { SubIndicator } from './KLineChart';
import { skipCrossSeries } from '../lib/legacyNotes';

const GOLD = '#f2c14e'; const UP = '#ff5d5d'; const DOWN = '#2dd4a7';
const GROUP_COLORS: Record<string, string> = { 'A股宽基': '#6f9cf5', 'A股成长': '#5fb3ff', '黄金有色': '#e0a93b', 'QDII·美股': '#a78bfa', 'QDII·港股': '#c084fc', 'QDII·日欧': '#8b7cf6', '半导体': '#ff5d5d', '消费': '#f08c5a', '现金': '#4b5668', '其他': '#8a9ab0' };
const STOCK_GROUPS = ['A股宽基', 'A股成长', '半导体', '消费'];
const QDII_GROUPS = ['QDII·美股', 'QDII·港股', 'QDII·日欧'];
const REGION_OF: Record<string, string> = { 'A股宽基': '中国A股', 'A股成长': '中国A股', '半导体': '中国A股', '消费': '中国A股', '黄金有色': '黄金/商品', 'QDII·美股': '海外QDII', 'QDII·港股': '海外QDII', 'QDII·日欧': '海外QDII' };

// ===== R12：收益 / 回撤联动缩放控制器（页面级 useRef 持有，跨 PerfChart / DrawdownChart 共享） =====
export interface ZoomWin { key: string; s: number; e: number; n: number }
export interface ZoomController {
  win: ZoomWin | null;
  charts: Set<echarts.ECharts>;
  lastZoomTs: number;
  notify: Set<() => void>;
}
export const ZOOM_MIN_SPAN = 10;
export function createZoomController(): ZoomController {
  return { win: null, charts: new Set<echarts.ECharts>(), lastZoomTs: 0, notify: new Set<() => void>() };
}
function zoomEmit(z: ZoomController) { for (const fn of Array.from(z.notify)) { try { fn(); } catch { /* ignore */ } } }
export function zoomEnsure(z: ZoomController, key: string, n: number): ZoomWin {
  const total = Math.max(0, n - 1);
  if (!z.win || z.win.key !== key || z.win.n !== n) z.win = { key, s: 0, e: total, n };
  const w = z.win;
  w.s = Math.max(0, Math.min(total, Math.round(w.s)));
  w.e = Math.max(w.s, Math.min(total, Math.round(w.e)));
  return w;
}
/** 由任一图表（滚轮/拖拽）或工具栏触发：写入共享视窗并广播给其余图表；source 为触发图（跳过重复 dispatch） */
export function zoomApply(z: ZoomController, s: number, e: number, source?: echarts.ECharts | null): boolean {
  const w = z.win; if (!w) return false;
  const total = Math.max(0, w.n - 1);
  let ns = Math.max(0, Math.min(total, Math.round(Number.isFinite(s) ? s : 0)));
  let ne = Math.max(0, Math.min(total, Math.round(Number.isFinite(e) ? e : total)));
  if (ne < ns) ne = ns;
  if (ns === w.s && ne === w.e) return false;
  w.s = ns; w.e = ne; z.lastZoomTs = Date.now();
  for (const c of Array.from(z.charts)) {
    if (source && c === source) continue;
    try { c.dispatchAction({ type: 'dataZoom', startValue: ns, endValue: ne }); } catch { /* ignore */ }
  }
  zoomEmit(z);
  return true;
}
/** 工具栏 ＋ / － / ⟲ 重置（围绕当前视窗中心缩放；最小可视 10 个交易日） */
export function zoomCommand(z: ZoomController, cmd: 'in' | 'out' | 'reset', minSpan: number = ZOOM_MIN_SPAN): boolean {
  const w = z.win; if (!w) return false;
  const total = Math.max(0, w.n - 1);
  if (cmd === 'reset') {
    if (w.s === 0 && w.e === total) { zoomEmit(z); return false; }
    w.s = 0; w.e = total; z.lastZoomTs = Date.now();
    for (const c of Array.from(z.charts)) { try { c.dispatchAction({ type: 'dataZoom', startValue: 0, endValue: total }); } catch { /* ignore */ } }
    zoomEmit(z);
    return true;
  }
  const span = Math.max(1, w.e - w.s + 1);
  const center = (w.s + w.e) / 2;
  const minS = Math.max(2, Math.min(w.n, minSpan));
  const nspan = cmd === 'in' ? Math.max(minS, Math.round(span * 0.65)) : Math.min(w.n, Math.round(span * 1.45));
  if (nspan >= w.n) return zoomCommand(z, 'reset', minSpan);
  let ns = Math.round(center - (nspan - 1) / 2);
  ns = Math.max(0, Math.min(w.n - nspan, ns));
  const ne = ns + nspan - 1;
  if (ns === w.s && ne === w.e) { z.lastZoomTs = Date.now(); return false; }
  w.s = ns; w.e = ne; z.lastZoomTs = Date.now();
  for (const c of Array.from(z.charts)) { try { c.dispatchAction({ type: 'dataZoom', startValue: ns, endValue: ne }); } catch { /* ignore */ } }
  zoomEmit(z);
  return true;
}

/** 资产分类（互斥）：黄金 与 有色商品 分列；QDII、A股股票、其他、现金（分类来自快照 meta.etf_groups，gold/含金 组按名称归类） */
export type AssetClass = '黄金' | '有色商品' | 'QDII' | 'A股股票ETF' | '其他' | '现金';
export const ASSET_CLASSES: AssetClass[] = ['A股股票ETF', '黄金', '有色商品', 'QDII', '其他', '现金'];
export const ASSET_CLASS_COLORS: Record<string, string> = { 'A股股票ETF': '#ff5d5d', '黄金': '#e0a93b', '有色商品': '#c9a227', 'QDII': '#a78bfa', '其他': '#8a9ab0', '现金': '#4b5668' };
export function classOf(code: string, groupOf: (c: string) => string): AssetClass {
  const g = (groupOf(code) || '').trim();
  if (g === '黄金') return '黄金';
  if (g === '有色商品' || g === '黄金有色') return '有色商品';
  if (g.startsWith('QDII')) return 'QDII';
  if (g) return 'A股股票ETF';
  return '其他';
}
function mvOf(p: { mv: number | null; q: number; px: number | null }): number | null { return p.mv !== null && p.mv !== undefined ? p.mv : (p.px !== null && p.px !== undefined ? p.px * p.q : null); }
/** 某日各资产类别市值（互斥；黄金与有色商品分列；缺市值时该类别不参与占比） */
export function classValues(d: DailyRow, groupOf: (c: string) => string): Record<AssetClass, number | null> {
  const out: Record<AssetClass, number | null> = { 'A股股票ETF': 0, '黄金': 0, '有色商品': 0, 'QDII': 0, '其他': 0, '现金': Math.max(0, d.eq - d.mv - d.rec > 0 ? d.eq - d.mv : d.cash) };
  for (const p of d.pos) { const mv = mvOf(p); const k = classOf(p.c, groupOf); if (mv !== null) out[k] = (out[k] as number) + mv; }
  return out;
}
export function exposureBuckets(d: DailyRow) { return classValues(d, (c) => (window as any).__etfGroup?.[c] || ''); }

interface PerfProps {
  bundle: RunBundle; daily: DailyRow[]; meta: RunMeta; mode: 'nav' | 'equity' | 'cumret';
  compareRuns: { id: string; name: string; daily: DailyRow[]; color: string; capital: number }[];
  benchmark: { d: string; nav: number }[] | null; benchmarkName: string | null;
  crossSeries: CrossSeries[] | null; logScale: boolean; height: number;
  selectedIdx: number; hoverIdx: number | null; episodes: Episode[]; highlightEp: Episode | null;
  onHover: (i: number | null) => void; onPick: (i: number) => void;
  orders: OrderRow[]; round: Round | null; showTrades: boolean; blindMaxIdx: number | null;
  onlyBenchless?: boolean;
  zoom: ZoomController; zoomKey: string; showMddBox?: boolean;
  onView?: (v: { s: number; e: number; n: number }) => void;
}
export const PerfChart: React.FC<PerfProps> = (p) => {
  const chartRef = useRef<echarts.ECharts | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const dates = p.daily.map((d) => d.d);
  const n = p.daily.length;
  const cap = p.meta.capital;
  const zoom = p.zoom;
  const zKey = `${p.zoomKey}|${n}`;
  // R12：持久化视窗（与 DrawdownChart 共享）。主 option 重建（切模式/叠加层/回撤框开关等）时沿用当前视窗，绝不回弹
  const zw = zoomEnsure(zoom, zKey, n);
  const winS = zw.s, winE = zw.e;
  const inChartRef = useRef(false); const syncedHoverRef = useRef<number | null>(null);
  // R8/R12：拖拽/单击隔离 + 最近一次 datazoom 时间戳（拖拽松手或刚缩放 250ms 内不触发选日）
  const dragRef = useRef({ down: false, startX: 0, startY: 0, moved: false });
  const [view, setView] = useState<{ s: number; e: number; n: number }>({ s: winS, e: winE, n });
  const viewRafRef = useRef(0);
  const lastEmitRef = useRef('');
  const nRef = useRef(n); nRef.current = n;
  const zoomRef = useRef(zoom); zoomRef.current = zoom;
  const onViewRef = useRef(p.onView); onViewRef.current = p.onView;
  const syncView = () => {
    if (viewRafRef.current) return;
    const flush = () => {
      viewRafRef.current = 0;
      const w = zoomRef.current.win; if (!w) return;
      const snap = { s: w.s, e: w.e, n: w.n };
      const sig = `${snap.s}:${snap.e}:${snap.n}`;
      if (sig === lastEmitRef.current) return;
      lastEmitRef.current = sig;
      setView((prev) => (prev.s === snap.s && prev.e === snap.e && prev.n === snap.n ? prev : snap));
      try { onViewRef.current?.(snap); } catch { /* ignore */ }
    };
    if (typeof requestAnimationFrame !== 'undefined') viewRafRef.current = requestAnimationFrame(flush);
    else flush();
  };
  const syncViewRef = useRef<() => void>(() => {}); syncViewRef.current = syncView;
  // R12：datazoom 事件通过 EChart.events 绑定（EChart 内部会重绑事件，若在 onReady 中 chart.on 会被 c.off 清掉）
  const onDataZoomRef = useRef<() => void>(() => {});
  const handleDataZoom = () => {
    const z = zoomRef.current; const chart = chartRef.current; if (!chart) return;
    try {
      const opt = chart.getOption() as any; const dz = opt?.dataZoom?.[0];
      if (!dz) { syncViewRef.current(); return; }
      const nn = Math.max(1, nRef.current);
      let sv: number, ev: number;
      if (typeof dz.startValue === 'number' && typeof dz.endValue === 'number') { sv = dz.startValue; ev = dz.endValue; }
      else if (typeof dz.start === 'number' && typeof dz.end === 'number') { sv = (dz.start / 100) * (nn - 1); ev = (dz.end / 100) * (nn - 1); }
      else { syncViewRef.current(); return; }
      const w = z.win;
      const changed = !w || Math.round(sv) !== w.s || Math.round(ev) !== w.e;
      if (changed) {
        z.lastZoomTs = Date.now();
        if (dragRef.current.down) dragRef.current.moved = true;
      }
      zoomApply(z, sv, ev, chart);
    } catch { /* ignore */ }
    syncViewRef.current();
  };
  onDataZoomRef.current = handleDataZoom;
  // R12：悬停索引由 ECharts updateAxisPointer 事件驱动（与原生 tooltip 同一索引；convertFromPixel 在类别边界可能 ±1 天）
  const onHoverRef = useRef(p.onHover); onHoverRef.current = p.onHover;
  const onAxisPointerRef = useRef<(ev: any) => void>(() => {});
  const handleAxisPointer = (ev: any) => {
    if (!inChartRef.current || dragRef.current.down) return;
    const info = ev?.axesInfo?.[0];
    const v = info?.value;
    if (v === undefined || v === null) return;
    let idx = typeof v === 'number' ? v : dates.indexOf(String(v));
    if (!Number.isFinite(idx)) return;
    idx = Math.max(0, Math.min(nRef.current - 1, Math.round(idx)));
    onHoverRef.current(idx);
  };
  onAxisPointerRef.current = handleAxisPointer;
  // 寄存器式：订阅 controller 视窗变化 + 清理 rAF
  useEffect(() => {
    const z = zoom;
    const onNotify = () => syncViewRef.current();
    z.notify.add(onNotify);
    syncViewRef.current();
    return () => {
      z.notify.delete(onNotify);
      if (viewRafRef.current && typeof cancelAnimationFrame !== 'undefined') { cancelAnimationFrame(viewRafRef.current); viewRafRef.current = 0; }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);
  // 数据/运行切换（key 或长度变化）时同步一次视窗属性
  useEffect(() => { lastEmitRef.current = ''; syncViewRef.current(); }, [zKey]);
  // 卸载时从共享 controller 注销图表，避免跨页/切运行后向已销毁实例 dispatch
  useEffect(() => () => {
    const c = chartRef.current;
    if (c) zoomRef.current.charts.delete(c);
    chartRef.current = null;
  }, []);
  useEffect(() => {
    const onUp = () => { dragRef.current.down = false; };
    window.addEventListener('mouseup', onUp);
    return () => window.removeEventListener('mouseup', onUp);
  }, []);

  const option = useMemo(() => {
    const mainSeries: any[] = [];
    const showCross = p.compareRuns.some((c) => c.id === 'CROSS') && p.crossSeries;
    // 主策略（金色）
    const mainData = p.daily.map((d) => (p.mode === 'nav' ? d.nav : p.mode === 'equity' ? d.eq : d.eq / cap - 1));
    // R11：主策略图例动态读取当前运行策略/脚本名称（不再硬编码旧策略名）
    const mainName = (p.bundle?.summary?.run as any)?.strategy_name || (p.meta as any)?.strategy_name || '主策略';
    mainSeries.push({ name: mainName, type: 'line', data: mainData, showSymbol: false, lineStyle: { width: 2, color: GOLD }, itemStyle: { color: GOLD }, z: 6, emphasis: { disabled: true }, areaStyle: p.mode === 'nav' ? { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: 'rgba(242,193,78,.18)' }, { offset: 1, color: 'rgba(242,193,78,0)' }]) } : undefined });
    // E1/E2 对比（来自同窗口另一个 engine）
    for (const c of p.compareRuns) {
      if (c.id === 'CROSS') continue;
      const m = new Map(c.daily.map((d) => [d.d, d]));
      const data = p.daily.map((d) => { const x = m.get(d.d); if (!x) return null; return p.mode === 'nav' ? x.eq / c.capital : p.mode === 'equity' ? x.eq : x.eq / c.capital - 1; });
      mainSeries.push({ name: c.name, type: 'line', data, showSymbol: false, lineStyle: { width: 1.3, color: c.color, type: 'dashed' }, itemStyle: { color: c.color }, connectNulls: false, z: 4, emphasis: { disabled: true } });
    }
    if (showCross && p.crossSeries) {
      for (const cs of p.crossSeries) {
        if (skipCrossSeries(cs.id)) continue;
        const m = new Map(cs.daily.map((x) => [x.d, x.nav]));
        const aligned = dates.every((d) => m.has(d));
        if (!aligned) continue;
        mainSeries.push({ name: cs.short, type: 'line', data: dates.map((d) => (p.mode === 'equity' ? (m.get(d) as number) * cap : p.mode === 'cumret' ? (m.get(d) as number) - 1 : (m.get(d) as number))), showSymbol: false, lineStyle: { width: 1, color: cs.color, opacity: 0.85 }, itemStyle: { color: cs.color }, z: 3, emphasis: { disabled: true } });
      }
    }
    if (p.benchmark) {
      const m = new Map(p.benchmark.map((x) => [x.d, x.nav]));
      mainSeries.push({ name: p.benchmarkName || '基准 510300', type: 'line', data: dates.map((d) => { const v = m.get(d); return v === undefined ? null : p.mode === 'equity' ? v * cap : p.mode === 'cumret' ? v - 1 : v; }), showSymbol: false, lineStyle: { width: 1.2, color: '#93a4b8' }, itemStyle: { color: '#93a4b8' }, connectNulls: true, z: 2, emphasis: { disabled: true } });
      if (p.mode === 'cumret') {
        mainSeries.push({ name: '超额收益（策略−基准）', type: 'line', data: p.daily.map((d, i) => { const v = m.get(d.d); return v === undefined ? null : d.eq / cap - v; }), showSymbol: false, lineStyle: { width: 1, color: '#6f9cf5', type: 'dotted' }, itemStyle: { color: '#6f9cf5' }, connectNulls: true, z: 2, emphasis: { disabled: true } });
      }
    }
    // 交易标记（在主曲线散点）
    const tradeScatter: any[] = [];
    if (p.showTrades) {
      for (const o of p.orders) {
        if (!o.filled || o.kind === 'blocked') continue;
        const i = dates.indexOf(o.exec_date); if (i < 0) continue;
        if (p.blindMaxIdx !== null && i > p.blindMaxIdx) continue;
        const y = mainData[i];
        const inRound = p.round && o.round_id === p.round.id;
        tradeScatter.push({ value: [i, y], itemStyle: { color: o.kind === 'sell' ? DOWN : o.kind === 'add' ? GOLD : UP, borderColor: '#0b0f15', opacity: inRound ? 1 : 0.85 }, symbolSize: inRound ? 9 : 5, symbol: o.kind === 'sell' ? 'triangle' : 'circle', symbolRotate: o.kind === 'sell' ? 180 : 0 });
      }
    }
    // R12：最大回撤区间（红色虚线框）加「最大回撤区间」小标签，并支持「回撤框」一键显隐
    const ep = p.highlightEp || p.episodes[0];
    if (ep && p.showMddBox !== false) {
      const a = ep.peak_is_initial ? 0 : ep.peak_idx + 1; const t = ep.trough_idx; const r = ep.recovery_idx ?? p.daily.length - 1;
      const lastI = p.daily.length - 1; const tC = Math.max(0, Math.min(lastI, t));
      mainSeries.push({
        name: '_mdd', type: 'line', data: [], silent: true, z: 1,
        markArea: {
          silent: true,
          label: { show: true, position: 'insideTopLeft', formatter: '最大回撤区间', color: '#ffb0b0', fontSize: 10, fontFamily: 'JetBrains Mono, Menlo, monospace', backgroundColor: 'rgba(255,93,93,.16)', borderColor: 'rgba(255,93,93,.35)', borderWidth: 1, borderRadius: 3, padding: [2, 5] },
          data: [[{ xAxis: Math.max(0, Math.min(tC, a)), itemStyle: { color: 'rgba(255,93,93,.07)', borderColor: 'rgba(255,93,93,.4)', borderWidth: 1, borderType: 'dashed' } }, { xAxis: tC }]],
        },
        markPoint: { silent: true, symbol: 'circle', symbolSize: 7, label: { show: false }, data: [{ coord: [tC, mainData[tC]], itemStyle: { color: '#ff5d5d' } }] },
      });
    }
    // R6：图例只列显式可见系列，过滤以下划线开头的内部辅助系列（_sel 选中日期线 / _mdd 回撤区间底色），不再泄漏到 legend
    const allSeries = [...mainSeries, ...(tradeScatter.length ? [{ name: '成交', type: 'scatter', data: tradeScatter, z: 8, symbolSize: 5, tooltip: { show: false }, emphasis: { disabled: true } }] : [])];
    const legendNames = allSeries.map((x: any) => String(x.name)).filter((nm) => !nm.startsWith('_'));
    const rowByDate = new Map(p.daily.map((d) => [d.d, d]));
    return {
      animation: false, backgroundColor: 'transparent',
      grid: { left: 62, right: 58, top: 24, bottom: 22 },
      legend: { top: 0, left: 62, itemWidth: 12, itemHeight: 2, textStyle: { color: '#9aaabb', fontSize: 10.5 }, icon: 'rect', itemGap: 10, data: legendNames },
      tooltip: { trigger: 'axis', confine: true, backgroundColor: 'rgba(15,21,31,.96)', borderColor: '#2d394b', textStyle: { color: '#e6edf6', fontSize: 11, fontFamily: 'JetBrains Mono, Menlo, monospace' }, axisPointer: { type: 'cross', lineStyle: { color: '#8a9ab0', type: 'dashed' } }, formatter: (ps: any) => {
        const p0 = ps?.[0];
        const d = (p0?.axisValue !== undefined ? rowByDate.get(String(p0.axisValue)) : undefined) || p.daily[p0?.dataIndex];
        if (!d) return '';
        const lines = ps.filter((x: any) => !String(x.seriesName).startsWith('_') && x.value !== null && x.value !== undefined).map((x: any) => `<div class="r"><span>${x.marker}${escape(x.seriesName)}</span><span>${p.mode === 'nav' ? fmtNum(x.value, 4) : p.mode === 'equity' ? fmtMoney(x.value, 0) : fmtPct(x.value)}</span></div>`).join('');
        return `<div class="t">${d.d}</div><div class="r"><span>权益</span><span>${fmtMoney(d.eq, 2)}</span></div><div class="r"><span>单位净值</span><span>${fmtNum(d.nav, 4)}</span></div><div class="r"><span>累计收益</span><span style="color:${d.eq >= cap ? UP : DOWN}">${fmtPct(d.eq / cap - 1)}</span></div><div class="r"><span>回撤</span><span style="color:${DOWN}">${fmtPct(d.dd, 2, false)}</span></div><div class="r"><span>仓位</span><span>${fmtPct(d.w, 1, false)}</span></div>${lines}`;
      } },
      xAxis: { type: 'category', data: dates, boundaryGap: false, axisLine: { lineStyle: { color: '#2d394b' } }, axisTick: { show: false }, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace', hideOverlap: true }, axisPointer: { label: { show: true, backgroundColor: '#2d394b', color: '#e6edf6', fontSize: 10 } } },
      yAxis: { type: p.logScale && p.mode !== 'cumret' ? 'log' : 'value', scale: true, position: 'right', logBase: 10, axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } }, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace', formatter: (v: number) => p.mode === 'equity' ? (v / 10000).toFixed(0) + '万' : p.mode === 'cumret' ? (v * 100).toFixed(0) + '%' : v.toFixed(p.logScale ? 3 : 2) } },
      // R12：滚轮缩放 + 左键拖拽平移；filterMode:'filter' 使 Y 轴按当前可视区间自动缩放（不再是 none 导致压扁/失效）
      dataZoom: [{ type: 'inside', xAxisIndex: 0, startValue: winS, endValue: winE, filterMode: 'filter', zoomOnMouseWheel: true, moveOnMouseMove: true, moveOnMouseWheel: false, minValueSpan: Math.min(ZOOM_MIN_SPAN, Math.max(1, n - 1)), zoomLock: false }],
      series: allSeries,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.daily, p.compareRuns, p.benchmark, p.crossSeries, p.mode, p.logScale, p.highlightEp, p.episodes, p.showTrades, p.round?.id, p.orders, p.blindMaxIdx, dates.length, p.showMddBox]);
  // R8/R12：选中日期竖线改为轻量增量更新（series id='sel'，notMerge:false），选日/点击/步进不触发整图重建，不触碰 dataZoom；
  // 主 option 因模式/叠加层/回撤框开关等重建后，本 effect 依赖 option 自动补画竖线。
  useEffect(() => {
    const c = chartRef.current; if (!c) return;
    try {
      const has = p.selectedIdx >= 0 && !!p.daily[p.selectedIdx];
      c.setOption({
        series: [{
          id: 'sel', name: '_sel', type: 'line', data: [], silent: true, z: 9, tooltip: { show: false },
          markLine: {
            symbol: ['none', 'none'], silent: true, animation: false,
            label: { show: has, position: 'insideEndTop', formatter: has ? p.daily[p.selectedIdx].d : '', color: '#e6edf6', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' },
            lineStyle: { color: '#e6edf6', width: 1, opacity: 0.55, type: 'solid' },
            data: has ? [{ xAxis: p.selectedIdx }] : [],
          },
        }],
      }, { notMerge: false });
    } catch { /* ignore */ }
  }, [p.selectedIdx, p.daily.length, option]);
  // R6：与相邻图表共享悬停十字光标（hoverIdx 由页面统一维护；本图内移动由 ECharts 原生 tooltip 处理）
  useEffect(() => {
    const c = chartRef.current; if (!c) return;
    const hv = p.hoverIdx;
    if (hv === null || hv === undefined) { if (syncedHoverRef.current !== null) { try { c.dispatchAction({ type: 'hideTip' }); } catch { /* ignore */ } syncedHoverRef.current = null; } return; }
    if (inChartRef.current || syncedHoverRef.current === hv) return;
    syncedHoverRef.current = hv;
    try { c.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: hv }); } catch { /* ignore */ }
  }, [p.hoverIdx]);
  // R12：坐标 → 原始交易日索引（兼容 filterMode:'filter' 过滤后的坐标映射；按可视窗口起点/终点的像素位置比例换算）
  const idxFromEvent = (e: React.MouseEvent): number | null => {
    const c = chartRef.current; const w = zoomRef.current.win; const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (!c || !w || !dates.length) return null;
    const x = e.clientX - box.left, y = e.clientY - box.top;
    try {
      const pS = c.convertToPixel({ xAxisIndex: 0 }, w.s);
      const pE = c.convertToPixel({ xAxisIndex: 0 }, w.e);
      if (Array.isArray(pS) && Array.isArray(pE) && Number.isFinite(pS[0]) && Number.isFinite(pE[0]) && Math.abs(pE[0] - pS[0]) > 1) {
        const f = (x - pS[0]) / (pE[0] - pS[0]);
        if (f < -0.01 || f > 1.01) return null;
        const idx = Math.round(w.s + Math.max(0, Math.min(1, f)) * (w.e - w.s));
        return Math.max(0, Math.min(dates.length - 1, idx));
      }
    } catch { /* ignore */ }
    try {
      const pt = c.convertFromPixel({ gridIndex: 0 }, [x, y]);
      if (!pt || pt[0] < 0 || pt[0] > dates.length - 1) return null;
      return Math.round(pt[0]);
    } catch { return null; }
  };
  // R8/R12：拖拽/单击隔离（mousedown 记录起点；捕获阶段记录拖拽位移；window mouseup 复位，松手在图表内外都能结束）
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const dr = dragRef.current; dr.down = true; dr.startX = e.clientX; dr.startY = e.clientY; dr.moved = false;
  };
  const handleMoveCapture = (e: React.MouseEvent) => {
    const dr = dragRef.current;
    if (dr.down || (e.buttons & 1) === 1) {
      if (Math.hypot(e.clientX - dr.startX, e.clientY - dr.startY) > 4) { dr.moved = true; zoomRef.current.lastZoomTs = Date.now(); }
    }
  };
  const onMove = (e: React.MouseEvent) => {
    inChartRef.current = true;
    const dr = dragRef.current;
    if (dr.down || (e.buttons & 1) === 1) {
      // 按住左键拖拽平移期间只记录是否移动（>4px），不更新悬停日期，避免拖拽时全页高频重渲染与抖动
      if (Math.hypot(e.clientX - dr.startX, e.clientY - dr.startY) > 4) { dr.moved = true; zoomRef.current.lastZoomTs = Date.now(); }
    }
  };
  const onClick = (e: React.MouseEvent) => {
    // R8/R12：拖拽松手后（moved=true）或距最近一次缩放/平移 < 250ms，一律不视为单击，绝不误选日期
    if (dragRef.current.moved || Date.now() - zoomRef.current.lastZoomTs < 250) { dragRef.current.moved = false; return; }
    const i = idxFromEvent(e); if (i !== null) p.onPick(i);
  };
  const onChartReady = (chart: echarts.ECharts) => {
    chartRef.current = chart;
    zoom.charts.add(chart);
    chart.on('finished', () => syncViewRef.current());
    requestAnimationFrame(() => syncViewRef.current());
  };
  const legendAttr = ((option as any)?.legend?.data || []).join('|');
  const mddOn = p.showMddBox !== false;
  const perfEvents = useMemo(() => ({ datazoom: () => onDataZoomRef.current(), updateAxisPointer: (ev: any) => onAxisPointerRef.current(ev) }), []);
  return <div ref={boxRef} className="chart-box" style={{ height: p.height }} onMouseDown={handleMouseDown} onMouseMoveCapture={handleMoveCapture} onMouseMove={onMove} onMouseEnter={() => { inChartRef.current = true; }} onMouseLeave={() => { inChartRef.current = false; p.onHover(null); }} onClick={onClick} data-testid="perf-chart" data-legend={legendAttr} data-zoom-mode="filter" data-win-start={view.s} data-win-end={view.e} data-win-count={view.e - view.s + 1} data-win-total={view.n} data-mdd-box={mddOn ? '1' : '0'} data-mdd-label="最大回撤区间"><EChart option={option} height={p.height} onReady={onChartReady} events={perfEvents} /></div>;
};
function escape(s: string) { return s.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string)); }

interface DdProps { daily: DailyRow[]; episodes: Episode[]; selectedIdx: number; highlightEp: Episode | null; height: number; onHover: (i: number | null) => void; onPick: (i: number) => void; blindMaxIdx: number | null; hoverIdx?: number | null; zoom: ZoomController; zoomKey: string; showMddBox?: boolean }
export const DrawdownChart: React.FC<DdProps> = (p) => {
  const chartRef = useRef<echarts.ECharts | null>(null);
  const dates = p.daily.map((d) => d.d);
  const n = p.daily.length;
  const zoom = p.zoom;
  const zKey = `${p.zoomKey}|${n}`;
  // R12：与 PerfChart 共享同一持久化视窗（1:1 联动）
  const zw = zoomEnsure(zoom, zKey, n);
  const winS = zw.s, winE = zw.e;
  const inChartRef = useRef(false); const syncedHoverRef = useRef<number | null>(null);
  const dragRef = useRef({ down: false, startX: 0, startY: 0, moved: false });
  const [view, setView] = useState<{ s: number; e: number; n: number }>({ s: winS, e: winE, n });
  const viewRafRef = useRef(0);
  const lastEmitRef = useRef('');
  const nRef = useRef(n); nRef.current = n;
  const zoomRef = useRef(zoom); zoomRef.current = zoom;
  const syncView = () => {
    if (viewRafRef.current) return;
    const flush = () => {
      viewRafRef.current = 0;
      const w = zoomRef.current.win; if (!w) return;
      const snap = { s: w.s, e: w.e, n: w.n };
      const sig = `${snap.s}:${snap.e}:${snap.n}`;
      if (sig === lastEmitRef.current) return;
      lastEmitRef.current = sig;
      setView((prev) => (prev.s === snap.s && prev.e === snap.e && prev.n === snap.n ? prev : snap));
    };
    if (typeof requestAnimationFrame !== 'undefined') viewRafRef.current = requestAnimationFrame(flush);
    else flush();
  };
  const syncViewRef = useRef<() => void>(() => {}); syncViewRef.current = syncView;
  // R12：datazoom 事件通过 EChart.events 绑定（避免 onReady 中 chart.on 被 EChart 重绑事件时 c.off 清掉）
  const onDataZoomRef = useRef<() => void>(() => {});
  const handleDataZoom = () => {
    const z = zoomRef.current; const chart = chartRef.current; if (!chart) return;
    try {
      const opt = chart.getOption() as any; const dz = opt?.dataZoom?.[0];
      if (!dz) { syncViewRef.current(); return; }
      const nn = Math.max(1, nRef.current);
      let sv: number, ev: number;
      if (typeof dz.startValue === 'number' && typeof dz.endValue === 'number') { sv = dz.startValue; ev = dz.endValue; }
      else if (typeof dz.start === 'number' && typeof dz.end === 'number') { sv = (dz.start / 100) * (nn - 1); ev = (dz.end / 100) * (nn - 1); }
      else { syncViewRef.current(); return; }
      const w = z.win;
      const changed = !w || Math.round(sv) !== w.s || Math.round(ev) !== w.e;
      if (changed) {
        z.lastZoomTs = Date.now();
        if (dragRef.current.down) dragRef.current.moved = true;
      }
      zoomApply(z, sv, ev, chart);
    } catch { /* ignore */ }
    syncViewRef.current();
  };
  onDataZoomRef.current = handleDataZoom;
  // R12：悬停索引由 ECharts updateAxisPointer 事件驱动（与原生 tooltip 同步；仅鼠标在图内时生效，避免外部 showTip 触发回环）
  const onHoverRef = useRef(p.onHover); onHoverRef.current = p.onHover;
  const onAxisPointerRef = useRef<(ev: any) => void>(() => {});
  const handleAxisPointer = (ev: any) => {
    if (!inChartRef.current || dragRef.current.down) return;
    const info = ev?.axesInfo?.[0];
    const v = info?.value;
    if (v === undefined || v === null) return;
    let idx = typeof v === 'number' ? v : dates.indexOf(String(v));
    if (!Number.isFinite(idx)) return;
    idx = Math.max(0, Math.min(nRef.current - 1, Math.round(idx)));
    onHoverRef.current(idx);
  };
  onAxisPointerRef.current = handleAxisPointer;
  useEffect(() => {
    const z = zoom;
    const onNotify = () => syncViewRef.current();
    z.notify.add(onNotify);
    syncViewRef.current();
    return () => {
      z.notify.delete(onNotify);
      if (viewRafRef.current && typeof cancelAnimationFrame !== 'undefined') { cancelAnimationFrame(viewRafRef.current); viewRafRef.current = 0; }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);
  useEffect(() => { lastEmitRef.current = ''; syncViewRef.current(); }, [zKey]);
  useEffect(() => () => {
    const c = chartRef.current;
    if (c) zoomRef.current.charts.delete(c);
    chartRef.current = null;
  }, []);
  useEffect(() => {
    const onUp = () => { dragRef.current.down = false; };
    window.addEventListener('mouseup', onUp);
    return () => window.removeEventListener('mouseup', onUp);
  }, []);

  const option = useMemo(() => {
    // 每个回撤区间为一对 [起点, 终点]：下跌段 = 峰后一日 → 谷底；完整水下区间 = 峰后一日 → 修复日（未修复则为期末）
    // 峰值为期初本金时 peak_idx = -1，下跌段从 0 起始；相同起止日期（单日下跌）仍保留合法的一对坐标
    const last = dates.length - 1;
    const areas: any[] = [];
    const subs: any[] = [];
    p.episodes.slice(0, 10).forEach((e, i) => {
      const start = Math.max(0, Math.min(last, e.peak_is_initial ? 0 : e.peak_idx + 1));
      const trough = Math.max(0, Math.min(last, e.trough_idx));
      const rec = e.recovery_idx !== null && e.recovery_idx !== undefined ? Math.max(0, Math.min(last, e.recovery_idx)) : last;
      if (start > last) return; // 区间完全在可视范围外
      const color = i % 2 ? 'rgba(255,93,93,.07)' : 'rgba(255,93,93,.12)';
      if (trough >= start) areas.push([{ xAxis: start, itemStyle: { color } }, { xAxis: Math.max(start, trough) }]);
      // 修复期单独标注（谷底 → 修复日，未修复不标）
      if (e.recovered && e.recovery_idx !== null && e.recovery_idx !== undefined && e.recovery_idx > trough) subs.push([{ xAxis: trough, itemStyle: { color: 'rgba(45,212,167,.06)' } }, { xAxis: rec }]);
    });
    const rowByDate = new Map(p.daily.map((d) => [d.d, d]));
    return {
      animation: false, backgroundColor: 'rgba(18,24,35,.6)',
      grid: { left: 62, right: 58, top: 10, bottom: 18 },
      tooltip: { trigger: 'axis', confine: true, backgroundColor: 'rgba(15,21,31,.96)', borderColor: '#2d394b', textStyle: { color: '#e6edf6', fontSize: 11, fontFamily: 'JetBrains Mono, Menlo, monospace' }, axisPointer: { type: 'line', lineStyle: { color: '#8a9ab0', type: 'dashed' } }, formatter: (ps: any) => {
        const p0 = ps?.[0];
        const d = (p0?.axisValue !== undefined ? rowByDate.get(String(p0.axisValue)) : undefined) || p.daily[p0?.dataIndex];
        return d ? `<div class="t">${d.d} 水下回撤</div><div class="r"><span>回撤</span><span style="color:${DOWN}">${fmtPct(d.dd, 2, false)}</span></div><div class="r"><span>权益</span><span>${fmtMoney(d.eq, 0)}</span></div><div class="r"><span>仓位</span><span>${fmtPct(d.w, 1, false)}</span></div>` : '';
      } },
      xAxis: { type: 'category', data: dates, boundaryGap: false, axisLine: { lineStyle: { color: '#2d394b' } }, axisTick: { show: false }, axisLabel: { show: false } },
      yAxis: { type: 'value', max: 0, min: (v: any) => Math.min(-0.30, Math.floor(v.min * 20) / 20), position: 'right', splitNumber: 3, axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } }, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace', formatter: (v: number) => (v * 100).toFixed(0) + '%' } },
      // R12：与上方收益主图共享同一 dataZoom 视窗（index 对齐、filterMode:'filter'），滚轮缩放/左键拖拽平移 1:1 联动
      dataZoom: [{ type: 'inside', xAxisIndex: 0, startValue: winS, endValue: winE, filterMode: 'filter', zoomOnMouseWheel: true, moveOnMouseMove: true, moveOnMouseWheel: false, minValueSpan: Math.min(ZOOM_MIN_SPAN, Math.max(1, n - 1)), zoomLock: false }],
      series: [{
        name: '回撤', type: 'line', data: p.daily.map((d) => +d.dd.toFixed(5)), showSymbol: false, lineStyle: { width: 1.2, color: '#ff6b6b' }, itemStyle: { color: '#ff6b6b' }, areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: 'rgba(255,93,93,.05)' }, { offset: 1, color: 'rgba(255,93,93,.35)' }]) }, emphasis: { disabled: true },
        markArea: { silent: true, label: { show: false }, data: areas.length ? (areas as any) : undefined },
        markLine: { silent: true, symbol: ['none', 'none'], label: { show: true, position: 'insideStartTop', fontSize: 9, color: '#8a9ab0', fontFamily: 'JetBrains Mono, monospace' }, data: [{ yAxis: -0.10, lineStyle: { color: 'rgba(125,140,160,.4)', type: 'dashed' }, label: { formatter: '-10%' } }, { yAxis: -0.15, lineStyle: { color: 'rgba(125,140,160,.5)', type: 'dashed' }, label: { formatter: '-15%' } }, { yAxis: -0.20, lineStyle: { color: '#b0655f', type: 'dashed' }, label: { formatter: '-20% 参考线', color: '#e08880' } }, { yAxis: -0.25, lineStyle: { color: 'rgba(125,140,160,.5)', type: 'dashed' }, label: { formatter: '-25%' } }] },
      }, ...(p.highlightEp && p.highlightEp.trough_idx >= 0 && p.highlightEp.trough_idx <= last ? [{ name: 'mdd', type: 'line', data: [], silent: true, markPoint: { symbol: 'pin', symbolSize: 30, data: [{ coord: [Math.min(last, p.highlightEp.trough_idx), +p.daily[Math.min(last, p.highlightEp.trough_idx)].dd.toFixed(5)], value: `#${p.highlightEp.rank}`, itemStyle: { color: '#ff5d5d' }, label: { color: '#fff', fontSize: 10, fontWeight: 700 } }] } }, { name: '修复', type: 'line', data: [], silent: true, markArea: subs.length ? { silent: true, label: { show: false }, data: subs } : undefined }] : [])],
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.daily, p.episodes, p.highlightEp, dates.length]);
  // R8/R12：选中日期竖线增量更新（不重建整图、不触碰 dataZoom）
  useEffect(() => {
    const c = chartRef.current; if (!c) return;
    try {
      c.setOption({ series: [{ id: 'dd-sel', name: '_s', type: 'line', data: [], silent: true, z: 9, tooltip: { show: false }, markLine: { silent: true, symbol: ['none', 'none'], animation: false, label: { show: false }, lineStyle: { color: '#e6edf6', width: 1, opacity: 0.5 }, data: p.selectedIdx >= 0 ? [{ xAxis: p.selectedIdx }] : [] } }] }, { notMerge: false });
    } catch { /* ignore */ }
  }, [p.selectedIdx, p.daily.length, option]);
  // R6：与上方收益图共享悬停十字光标（与 PerfChart 使用相同左右 grid 边距，可上下紧贴组合）
  useEffect(() => {
    const c = chartRef.current; if (!c) return;
    const hv = p.hoverIdx;
    if (hv === null || hv === undefined) { if (syncedHoverRef.current !== null) { try { c.dispatchAction({ type: 'hideTip' }); } catch { /* ignore */ } syncedHoverRef.current = null; } return; }
    if (inChartRef.current || syncedHoverRef.current === hv) return;
    syncedHoverRef.current = hv;
    try { c.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: hv }); } catch { /* ignore */ }
  }, [p.hoverIdx]);
  const idxFrom = (e: React.MouseEvent): number | null => {
    const c = chartRef.current; const w = zoomRef.current.win; const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (!c || !w || !dates.length) return null;
    const x = e.clientX - box.left, y = e.clientY - box.top;
    try {
      const pS = c.convertToPixel({ xAxisIndex: 0 }, w.s);
      const pE = c.convertToPixel({ xAxisIndex: 0 }, w.e);
      if (Array.isArray(pS) && Array.isArray(pE) && Number.isFinite(pS[0]) && Number.isFinite(pE[0]) && Math.abs(pE[0] - pS[0]) > 1) {
        const f = (x - pS[0]) / (pE[0] - pS[0]);
        if (f < -0.01 || f > 1.01) return null;
        const idx = Math.round(w.s + Math.max(0, Math.min(1, f)) * (w.e - w.s));
        return Math.max(0, Math.min(dates.length - 1, idx));
      }
    } catch { /* ignore */ }
    try {
      const pt = c.convertFromPixel({ gridIndex: 0 }, [x, y]);
      if (!pt || pt[0] < 0 || pt[0] > dates.length - 1) return null;
      return Math.round(pt[0]);
    } catch { return null; }
  };
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const dr = dragRef.current; dr.down = true; dr.startX = e.clientX; dr.startY = e.clientY; dr.moved = false;
  };
  const handleMoveCapture = (e: React.MouseEvent) => {
    const dr = dragRef.current;
    if (dr.down || (e.buttons & 1) === 1) {
      if (Math.hypot(e.clientX - dr.startX, e.clientY - dr.startY) > 4) { dr.moved = true; zoomRef.current.lastZoomTs = Date.now(); }
    }
  };
  const onMove = (e: React.MouseEvent) => {
    inChartRef.current = true;
    const dr = dragRef.current;
    if (dr.down || (e.buttons & 1) === 1) {
      if (Math.hypot(e.clientX - dr.startX, e.clientY - dr.startY) > 4) { dr.moved = true; zoomRef.current.lastZoomTs = Date.now(); }
    }
  };
  const onClick = (e: React.MouseEvent) => {
    if (dragRef.current.moved || Date.now() - zoomRef.current.lastZoomTs < 250) { dragRef.current.moved = false; return; }
    const i = idxFrom(e); if (i !== null) p.onPick(i);
  };
  const onChartReady = (chart: echarts.ECharts) => {
    chartRef.current = chart;
    zoom.charts.add(chart);
    chart.on('finished', () => syncViewRef.current());
    requestAnimationFrame(() => syncViewRef.current());
  };
  const ddEvents = useMemo(() => ({ datazoom: () => onDataZoomRef.current(), updateAxisPointer: (ev: any) => onAxisPointerRef.current(ev) }), []);
  return <div className="chart-box" style={{ height: p.height }} onMouseDown={handleMouseDown} onMouseMoveCapture={handleMoveCapture} onMouseMove={onMove} onMouseEnter={() => { inChartRef.current = true; }} onMouseLeave={() => { inChartRef.current = false; p.onHover(null); }} onClick={onClick} data-testid="dd-chart" data-zoom-mode="filter" data-win-start={view.s} data-win-end={view.e} data-win-count={view.e - view.s + 1} data-win-total={view.n}><EChart option={option} height={p.height} onReady={onChartReady} events={ddEvents} /></div>;
};

interface PosProps { daily: DailyRow[]; height: number; view: 'class' | 'stock'; groupOf: (c: string) => string; selectedIdx: number; onHover: (i: number | null) => void; onPick: (i: number) => void; barsGroups: Record<string, string>; hoverIdx?: number | null }
const STACK_ORDER = ['A股宽基', 'A股成长', '半导体', '消费', '黄金有色', 'QDII·美股', 'QDII·港股', 'QDII·日欧', '其他', '现金'];
export const PositionChart: React.FC<PosProps> = (p) => {
  const chartRef = useRef<echarts.ECharts | null>(null);
  const dates = p.daily.map((d) => d.d);
  const option = useMemo(() => {
    const series: any[] = [];
    if (p.view === 'class') {
      const buckets = ['A股股票ETF', '黄金', '有色商品', 'QDII', '其他', '现金'] as AssetClass[];
      const colors = ASSET_CLASS_COLORS;
      for (const b of buckets) {
        const data = p.daily.map((d) => { const vals = classValues(d, p.groupOf); const v = vals[b as AssetClass] ?? 0; const tot = d.eq; return +((v === null ? 0 : v) / tot * 100).toFixed(3); });
        series.push({ name: b === '现金' ? '现金（含应收）' : b, type: 'line', stack: 'total', data, showSymbol: false, areaStyle: { opacity: 0.75 }, lineStyle: { width: 0.4, color: colors[b] }, itemStyle: { color: colors[b] }, emphasis: { disabled: true }, smooth: false });
      }
    } else if (p.view === 'stock') {
      const codes = Array.from(new Set(p.daily.flatMap((d) => d.pos.map((x) => x.c))));
      const palette = ['#ff5d5d', '#f2c14e', '#6f9cf5', '#a78bfa', '#2dd4a7', '#f08c5a', '#5fb3ff', '#c084fc', '#e0a93b', '#8b7cf6', '#ff8b8b', '#4cd964', '#ffd166', '#2bb3c0', '#d0d0d0'];
      const idxMap = new Map(p.daily.map((d, i) => [d.d, i]));
      codes.forEach((c, k) => {
        const arr: (number | null)[] = new Array(p.daily.length).fill(null);
        for (const d of p.daily) { const x = d.pos.filter((pp) => pp.c === c).reduce((a, p2) => a + (mvOf(p2) ?? 0), 0); if (x) arr[idxMap.get(d.d)!] = +(x / d.eq * 100).toFixed(3); }
        series.push({ name: `${c} ${p.barsGroups[c] || ''}`, type: 'line', stack: 'single', data: arr, showSymbol: false, areaStyle: { opacity: 0.8 }, lineStyle: { width: 0.3, color: palette[k % palette.length] }, itemStyle: { color: palette[k % palette.length] }, connectNulls: false, emphasis: { disabled: true } });
      });
    }
    if (p.selectedIdx >= 0) series.push({ name: '_s', type: 'line', data: [], markLine: { silent: true, symbol: ['none', 'none'], animation: false, label: { show: false }, lineStyle: { color: '#e6edf6', width: 1, opacity: 0.5 }, data: [{ xAxis: p.selectedIdx }] } });
    // R6：图例显式过滤内部辅助系列（_s 选中日期线），不再泄漏到 legend
    const legendNames = series.map((x: any) => String(x.name)).filter((nm) => !nm.startsWith('_'));
    return {
      animation: false, backgroundColor: 'transparent', grid: { left: 62, right: 58, top: 20, bottom: 18 },
      legend: { top: 0, left: 62, itemWidth: 10, itemHeight: 2, textStyle: { color: '#9aaabb', fontSize: 10 }, type: 'scroll', icon: 'rect', pageIconColor: '#f2c14e', pageTextStyle: { color: '#7d8ca0' }, data: legendNames },
      tooltip: { trigger: 'axis', confine: true, backgroundColor: 'rgba(15,21,31,.96)', borderColor: '#2d394b', textStyle: { color: '#e6edf6', fontSize: 11, fontFamily: 'JetBrains Mono, Menlo, monospace' }, axisPointer: { type: 'line', lineStyle: { color: '#8a9ab0', type: 'dashed' } }, formatter: (ps: any) => { const d = p.daily[ps?.[0]?.dataIndex]; if (!d) return ''; const rows = ps.filter((x: any) => !String(x.seriesName).startsWith('_') && x.value !== null && x.value !== undefined && x.value !== 0 && x.seriesType !== 'line' || (p.view !== 'stock' && !String(x.seriesName).startsWith('_') && x.value)).map((x: any) => `<div class="r"><span>${x.marker}${escape(x.seriesName)}</span><span>${Number(x.value).toFixed(1)}%</span></div>`).join(''); return `<div class="t">${d.d} 仓位结构（占权益）</div>${rows}<div class="r"><span>合计持仓</span><span>${(d.w * 100).toFixed(1)}%</span></div>`; } },
      xAxis: { type: 'category', data: dates, boundaryGap: false, axisLine: { lineStyle: { color: '#2d394b' } }, axisTick: { show: false }, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace', hideOverlap: true } },
      yAxis: { type: 'value', min: 0, max: 100, position: 'right', splitNumber: 2, axisLine: { show: false }, axisTick: { show: false }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } }, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace', formatter: '{value}%' } },
      series,
    };
  }, [p.daily, p.view, p.selectedIdx, p.groupOf, p.barsGroups, dates.length]);
  // R6：与上方收益图共享悬停（可选 hoverIdx）
  const inChartRef = useRef(false); const syncedHoverRef = useRef<number | null>(null);
  useEffect(() => {
    const c = chartRef.current; if (!c) return;
    const hv = p.hoverIdx;
    if (hv === null || hv === undefined) { if (syncedHoverRef.current !== null) { try { c.dispatchAction({ type: 'hideTip' }); } catch { /* ignore */ } syncedHoverRef.current = null; } return; }
    if (inChartRef.current || syncedHoverRef.current === hv) return;
    syncedHoverRef.current = hv;
    try { c.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: hv }); } catch { /* ignore */ }
  }, [p.hoverIdx]);
  const idxFrom = (e: any) => { const c = chartRef.current; const box = (e.currentTarget as HTMLElement).getBoundingClientRect(); const pt = c?.convertFromPixel({ gridIndex: 0 }, [e.clientX - box.left, e.clientY - box.top]); if (!pt || pt[0] < 0 || pt[0] > dates.length - 1) return null; return Math.round(pt[0]); };
  const legendAttr = ((option as any)?.legend?.data || []).join('|');
  return <div className="chart-box" style={{ height: p.height }} onMouseMove={(e) => { inChartRef.current = true; p.onHover(idxFrom(e)); }} onMouseEnter={() => { inChartRef.current = true; }} onMouseLeave={() => { inChartRef.current = false; p.onHover(null); }} onClick={(e) => { const i = idxFrom(e); if (i !== null) p.onPick(i); }} data-testid="pos-chart" data-legend={legendAttr}><EChart option={option} height={p.height} onReady={(c) => { chartRef.current = c; }} /></div>;
};
