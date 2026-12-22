// 专业 K 线主图：真实 K 线 + 成交量 + 可选副图（MACD/RSI/KDJ/BOLL/ATR/SuperTrend/动量/历史波动率/相对强弱/距高点回撤）
// 交互：十字光标、滚轮缩放、拖动、方向键逐根、日期定位、默认视图、全屏、交易标记悬停/点击。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { EChart, echarts } from './EChart';
import type { KLineModel, Marker } from '../lib/kline';
import { accountDateToBarIndex, MA_LIST, nearestBar } from '../lib/kline';
import { MA_COLORS, INDICATOR_DEFS, atr, boll, kdj, macd, rsi, momentum, hv, ddFromHigh, supertrend, ema } from '../lib/indicators';
import type { BarFile, OrderRow, Round } from '../types';
import { escapeHtml, fmtNum, fmtPct, cls } from '../lib/format';

export type SubIndicator = 'VOL' | 'MACD' | 'RSI' | 'KDJ' | 'BOLL' | 'ATR' | 'ST' | 'MOM' | 'HV' | 'RS' | 'DDHIGH';

interface Props {
  model: KLineModel; bf: BarFile; height: number;
  borderColor: 'up' | 'down' | 'flat';
  showMa: Record<number, boolean>; onToggleMa: (n: number) => void;
  sub: SubIndicator | null; onSub: (s: SubIndicator | null) => void;
  showMarkers: Record<string, boolean>;
  selectedDate: string; tf: string; locked: boolean;
  tradeSeq: number | null; roundId: number | null; rounds: Round[];
  onHoverBar: (d: string | null) => void;
  onPickBar: (d: string, idx: number) => void;
  onSelectTrade: (o: OrderRow | null) => void;
  onPickRound: (r: Round | null) => void;
  focusSeq: number; resetSeq: number; zoomSeq: number; initialBars: number;
  benchBars?: { d: string; c: number }[];
  blind: boolean; blindDate: string | null;
  isFullscreen: boolean; onToggleFullscreen: () => void;
  hoverDate?: string | null;
  adjust: 'raw' | 'split' | 'qfq' | 'hfq'; isAdjusted?: boolean;
  strategyLabel?: string;
}

const UP = '#ff5d5d', DOWN = '#2dd4a7', GOLD = '#f2c14e';
const AXIS = { axisLine: { lineStyle: { color: '#2d394b' } }, axisTick: { show: false }, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, Menlo, monospace' }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.45)' } } };
const TIP = { backgroundColor: 'rgba(15,21,31,.96)', borderColor: '#2d394b', borderWidth: 1, textStyle: { color: '#e6edf6', fontSize: 11, fontFamily: 'JetBrains Mono, Menlo, monospace' }, confine: true, trigger: 'axis', axisPointer: { type: 'cross', lineStyle: { color: '#8a9ab0', type: 'dashed' }, crossStyle: { color: '#8a9ab0' } } };

export const KLineChart: React.FC<Props> = (p) => {
  const { model, bf, height, selectedDate, tf, locked, tradeSeq, roundId, rounds, focusSeq, resetSeq, zoomSeq, initialBars, hoverDate } = p;
  const bars = model.bars; const n = bars.length;
  // R7：持久化用户当前缩放视窗（key = 标的|周期|复权|数据长度）。主 option 因任何原因重建（选中日期、MA/标记/副图开关等）时，
  // 只要 key 未变就必须沿用该视窗，绝不回退到默认最近 N 根；只有切标的/周期/复权/长度/默认根数或点击 ⟲ 重置才重置。
  const zoomKey = `${bf.code}|${tf}|${p.adjust}|${n}`;
  const zoomWindowRef = useRef<{ key: string; startValue: number; endValue: number } | null>(null);
  const inKlineRef = useRef(false);
  // R8：拖拽/单击隔离 + 最近一次 datazoom 时间戳（防止拖拽松手或刚缩放后误触发选日/切标的）
  const dragRef = useRef({ down: false, startX: 0, startY: 0, moved: false });
  const lastZoomTsRef = useRef(0);
  const viewInfoRafRef = useRef(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  // R6：当前可视区间与主图 Y 轴范围（由 ECharts 实例同步，用于状态栏显示与自动化验证；不改变任何数据口径）
  const [viewInfo, setViewInfo] = useState<{ s: number; e: number; yMin: number | null; yMax: number | null; xs: number | null; xe: number | null } | null>(null);
  const nRef = useRef(0); nRef.current = n;
  const viewSyncRef = useRef<() => void>(() => {});
  const viewSync = () => {
    const c = chartRef.current; const nn = nRef.current;
    if (!c || !nn) return;
    try {
      const opt = c.getOption() as any; const dz = opt?.dataZoom?.[0];
      let s = 0, e = nn - 1;
      if (dz) {
        if (typeof dz.startValue === 'number' && typeof dz.endValue === 'number') { s = dz.startValue; e = dz.endValue; }
        else if (typeof dz.start === 'number' && typeof dz.end === 'number') { s = Math.round((dz.start / 100) * (nn - 1)); e = Math.round((dz.end / 100) * (nn - 1)); }
      }
      s = Math.max(0, Math.min(nn - 1, Math.round(s))); e = Math.max(s, Math.min(nn - 1, Math.round(e)));
      // R8：可视区间发生变化（滚轮/拖拽/重置/全览，含 ECharts 未派发 datazoom 事件、仅由 finished 驱动的场景）时刷新最近缩放时间
      const prevZw = zoomWindowRef.current;
      const winChanged = !prevZw || prevZw.key !== zoomKey || prevZw.startValue !== s || prevZw.endValue !== e;
      // R7：datazoom 回调（用户滚轮/拖拽缩放平移等）同步写入持久化视窗（不节流，保证同一事件循环内下一次 option 构建拿到最新区间）
      if (zoomWindowRef.current && zoomWindowRef.current.key === zoomKey) { zoomWindowRef.current.startValue = s; zoomWindowRef.current.endValue = e; }
      else { zoomWindowRef.current = { key: zoomKey, startValue: s, endValue: e }; }
      if (winChanged) lastZoomTsRef.current = Date.now();
    } catch { return; }
    // R8：React 状态写入（data-win-* 等）用 requestAnimationFrame 合并，每帧最多一次，避免拖拽/滚轮缩放时高频重渲染
    if (viewInfoRafRef.current) return;
    const flush = () => {
      viewInfoRafRef.current = 0;
      const cc = chartRef.current; const n2 = nRef.current;
      if (!cc || !n2) return;
      try {
        const opt = cc.getOption() as any; const dz = opt?.dataZoom?.[0];
        let s = 0, e = n2 - 1;
        if (dz) {
          if (typeof dz.startValue === 'number' && typeof dz.endValue === 'number') { s = dz.startValue; e = dz.endValue; }
          else if (typeof dz.start === 'number' && typeof dz.end === 'number') { s = Math.round((dz.start / 100) * (n2 - 1)); e = Math.round((dz.end / 100) * (n2 - 1)); }
        }
        s = Math.max(0, Math.min(n2 - 1, Math.round(s))); e = Math.max(s, Math.min(n2 - 1, Math.round(e)));
        let yMin: number | null = null, yMax: number | null = null;
        try { const ext = (cc as any).getModel().getComponent('yAxis', 0).axis.scale.getExtent(); if (ext && ext.length === 2 && Number.isFinite(ext[0]) && Number.isFinite(ext[1])) { yMin = Number(ext[0]); yMax = Number(ext[1]); } } catch { /* ignore */ }
        let xs: number | null = null, xe: number | null = null;
        try { const ext1 = (cc as any).getModel().getComponent('xAxis', 1).axis.scale.getExtent(); if (ext1 && ext1.length === 2 && Number.isFinite(ext1[0]) && Number.isFinite(ext1[1])) { xs = Math.round(ext1[0]); xe = Math.round(ext1[1]); } } catch { /* ignore */ }
        setViewInfo((prev) => (prev && prev.s === s && prev.e === e && prev.yMin === yMin && prev.yMax === yMax && prev.xs === xs && prev.xe === xe ? prev : { s, e, yMin, yMax, xs, xe }));
      } catch { /* ignore */ }
    };
    if (typeof requestAnimationFrame !== 'undefined') viewInfoRafRef.current = requestAnimationFrame(flush);
    else flush();
  };
  viewSyncRef.current = viewSync;
  const afterZoom = () => { viewSyncRef.current(); };
  const chartRef = useRef<echarts.ECharts | null>(null);
  const hoverMarker = useRef<{ x: number; y: number; m: Marker; idx: number } | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; m: Marker; idx: number } | null>(null);
  const tipTimer = useRef<any>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const selectedIdx = useMemo(() => accountDateToBarIndex(bars, p.blind && p.blindDate ? (selectedDate > p.blindDate ? p.blindDate : selectedDate) : selectedDate, tf), [bars, selectedDate, tf, p.blind, p.blindDate]);
  // 账户图悬停 → K 线十字光标定位到对应日期 bar（无该日则最近 ≤ 该日）；离开时清除
  const hoverBarIdx = useMemo(() => { if (!hoverDate) return null; const b = nearestBar(bars, hoverDate); return b && b.date >= bars[0].d ? b.idx : null; }, [hoverDate, bars]);
  // R7：「账户悬停」虚线不再进入主 option 依赖；只在外部账户图悬停导致 hoverBarIdx 变化时，通过 series id='hov' 轻量增量 setOption（notMerge:false，不触碰 dataZoom）。
  // 鼠标在 K 线图内部时（inKlineRef=true）由本图原生 tooltip/十字光标处理，不因 hoverDate 反向重绘。
  useEffect(() => {
    const c = chartRef.current; if (!c || !n) return;
    const applyHov = (idx: number | null) => {
      try {
        c.setOption({ series: [{ id: 'hov', name: 'hov', type: 'line', data: [], silent: true, z: 4, tooltip: { show: false }, markLine: { symbol: ['none', 'none'], silent: true, animation: false, lineStyle: { color: '#6f9cf5', type: 'dashed', width: 1, opacity: 0.8 }, label: { show: idx !== null, position: 'insideEndTop', formatter: '账户悬停 ' + (idx !== null ? (bars[idx]?.t || '') : ''), color: '#a9c2f7', fontSize: 10 }, data: idx === null ? [] : [{ xAxis: idx }] } }] }, { notMerge: false });
      } catch { /* ignore */ }
    };
    if (hoverBarIdx === null) {
      applyHov(null);
      if (!inKlineRef.current) { c.dispatchAction({ type: 'hideTip' }); c.dispatchAction({ type: 'downplay', seriesIndex: 0 }); }
      return;
    }
    if (inKlineRef.current) return; // 鼠标在图内：不反向重绘
    applyHov(hoverBarIdx !== selectedIdx ? hoverBarIdx : null);
    c.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: hoverBarIdx });
    const b = bars[hoverBarIdx]; if (b) setHoverIdx(hoverBarIdx);
  }, [hoverBarIdx, selectedIdx, n]);
  const selMarker = useMemo(() => (tradeSeq !== null ? model.markers.find((m) => m.order?.seq === tradeSeq && m.kind !== 'signal') : null), [model.markers, tradeSeq]);
  const roundMarkers = useMemo(() => {
    if (roundId === null) return [];
    return model.markers.filter((m) => m.order && m.round?.id === roundId);
  }, [model.markers, roundId, rounds]);

  // 指标序列（基于当前显示价的 K 线：研究指标，不改变策略）
  const ind = useMemo(() => {
    const c = bars.map((b) => b.c), h = bars.map((b) => b.h), l = bars.map((b) => b.l), v = bars.map((b) => b.v ?? 0);
    return { c, h, l, v, macd: macd(c), rsi6: rsi(c, 6), rsi12: rsi(c, 12), kdj: kdj(h, l, c), boll: boll(c, 20, 2), atr: atr(h, l, c, 14), st: supertrend(h, l, c, 10, 3), mom20: momentum(c, 20), mom60: momentum(c, 60), hv20: hv(c, 20), dd: ddFromHigh(c) };
  }, [bars]);
  const benchRel = useMemo(() => {
    if (!p.benchBars || !bars.length) return null;
    const map = new Map(p.benchBars.map((b) => [b.d, b.c]));
    const r = (arr: number[] | (number | null)[], n2: number, i: number) => { const a = arr[i - n2], b = arr[i]; return a && b ? b / a - 1 : null; };
    const bc = bars.map((b) => map.get(b.d) ?? null);
    const out: (number | null)[] = [];
    for (let i = 0; i < bars.length; i++) { const a = r(inj(bars.map((b) => b.c)), 20, i); const b0 = bc[i]; const b1 = bc[i - 20]; if (a !== null && b0 && b1) out.push(a - (b0 / b1 - 1)); else out.push(null); }
    return out;
  }, [bars, p.benchBars]);

  const subDef = p.sub ? INDICATOR_DEFS.find((d) => d.id === p.sub) : null;

  // 选中的交易 / 回合 高亮区间
  const highlightRange = useMemo(() => {
    if (selMarker) return { from: selMarker.barIndex, to: selMarker.barIndex };
    if (roundMarkers.length) return { from: Math.min(...roundMarkers.map((m) => m.barIndex)), to: Math.max(...roundMarkers.map((m) => m.barIndex)) };
    return null;
  }, [selMarker, roundMarkers]);

  const option = useMemo(() => {
    if (!n) return {};
    const showVol = p.sub === 'VOL' || p.sub === null ? (p.sub === 'VOL') : false;
    const hasSub = p.sub !== null;
    const mainH = hasSub ? '52%' : '72%';
    const gridTop = 22;
    const mainBottom = hasSub ? '34%' : '24%';
    const maOn = MA_LIST.filter((k) => p.showMa[k]);
    const maSeries: any[] = [];
    const maCompute: Record<number, (number | null)[]> = {};
    for (const nn of maOn) {
      const arr = new Array<number | null>(n).fill(null); let s = 0;
      for (let i = 0; i < n; i++) { s += bars[i].c; if (i >= nn) s -= bars[i - nn].c; if (i >= nn - 1) arr[i] = s / nn; }
      maCompute[nn] = arr;
      maSeries.push({ name: `MA${nn}`, type: 'line', data: arr, showSymbol: false, lineStyle: { width: 1, color: MA_COLORS[nn] }, itemStyle: { color: MA_COLORS[nn] }, smooth: false, z: 3, connectNulls: false, emphasis: { disabled: true } });
    }
    // 交易标记 series：按类型分散到 scatter，保证形状/颜色不同
    const markerSeries: any[] = [];
    const showSig = p.showMarkers.signal !== false;
    const visible = model.markers.filter((m) => (m.kind === 'signal' ? showSig : p.showMarkers[m.kind] !== false));
    const byKind: Record<string, Marker[]> = {};
    for (const m of visible) { if (m.kind === 'signal') continue; (byKind[m.kind] = byKind[m.kind] || []).push(m); }
    const symbolFor: Record<string, string> = { buy: 'triangle', add: 'diamond', sell: 'triangle', reduce: 'diamond', blocked: 'circle' };
    for (const kind of Object.keys(byKind)) {
      const mk = byKind[kind];
      const data = mk.map((m) => {
        const b = bars[m.barIndex]; if (!b) return null;
        const y = kind === 'sell' || kind === 'reduce' || kind === 'blocked' ? b.h * 1.012 : b.l * 0.988;
        const sel = m.order?.seq === tradeSeq;
        const inRound = roundId !== null && m.round?.id === roundId;
        return { value: [m.barIndex, y], m, itemStyle: { color: m.hollow ? 'transparent' : m.color, borderColor: m.color, borderWidth: m.hollow ? 1.6 : 1, opacity: 1, shadowBlur: sel ? 12 : 0, shadowColor: '#fff' }, symbolRotate: kind === 'sell' || kind === 'reduce' ? 180 : 0, symbolSize: sel ? 16 : inRound ? 14 : 11, label: { show: true, position: kind === 'sell' || kind === 'reduce' || kind === 'blocked' ? 'bottom' : 'top', distance: 3, formatter: m.label, color: sel ? '#fff' : m.color, fontSize: 9, fontWeight: 700, fontFamily: 'JetBrains Mono, monospace', backgroundColor: sel ? 'rgba(242,193,78,.85)' : 'rgba(11,15,21,.65)', padding: [1, 3], borderRadius: 2 } };
      }).filter(Boolean);
      markerSeries.push({ name: kind, type: 'scatter', data, symbol: symbolFor[kind], symbolSize: 11, clip: false, z: 12, emphasis: { scale: 1.5 }, tooltip: { show: false } });
    }
    // 信号产生虚线（紫色，信号日）
    if (showSig) {
      const sigMk = model.markers.filter((m) => m.kind === 'signal' && bars[m.barIndex]);
      // R6：信号竖虚线不再使用 y=0（y=0 会把主图 Y 轴强行拉到 0，K 线被压扁成直线）；
      // 改为以对应 bar 的收盘价作为 Y 值（位于可视价格区间内），仅用于定位竖向虚线。
      if (sigMk.length) markerSeries.push({
        name: 'signal', type: 'custom', z: 2, silent: true,
        data: sigMk.map((m) => [m.barIndex, bars[m.barIndex].c]),
        renderItem: (params: any, api: any) => {
          const x = api.coord([api.value(0), api.value(1)])[0];
          const cs: any = params.coordSys || {};
          if (x === undefined || x === null || !Number.isFinite(x)) return null;
          const top = (Number.isFinite(cs.y) ? cs.y : 0) + 4;
          const bottom = (Number.isFinite(cs.y) && Number.isFinite(cs.height) ? cs.y + cs.height : top + 100) - 4;
          return { type: 'line', shape: { x1: x, y1: top, x2: x, y2: Math.max(top + 4, bottom) }, style: { stroke: '#a78bfa', lineWidth: 1, lineDash: [3, 4], opacity: 0.55 } };
        },
      });
    }
    // 公司行为标记（拆分/分红）
    const evMarks = model.events.map((e: any) => {
      const idx = e._idx ?? bars.findIndex((b) => b.d === e.date); if (idx < 0) return null;
      return { coord: [idx, bars[idx].h], value: e.type === 'dividend' ? 'D' : e.type === 'split' ? 'S' : 'C', label: { color: e.type === 'dividend' ? '#8ec5ff' : '#ffb86b', fontSize: 10, fontWeight: 700 }, itemStyle: { color: e.type === 'dividend' ? '#8ec5ff' : '#ffb86b' } };
    }).filter(Boolean);
    // 当前锁定/选中参考线与最大回撤区间（账户日期映射）
    const refLines: any[] = [];
    if (p.blind && p.blindDate) { const bi = accountDateToBarIndex(bars, p.blindDate, tf); if (bi !== null) refLines.push({ xAxis: bi }); }
    // 主轴
    const series: any[] = [{
      name: 'K', type: 'candlestick', data: bars.map((b) => [b.o, b.c, b.l, b.h]),
      itemStyle: { color: UP, color0: DOWN, borderColor: UP, borderColor0: DOWN, borderWidth: 1 }, barMaxWidth: 12, z: 5,
      markLine: refLines.length ? { symbol: ['none', 'none'], silent: true, lineStyle: { color: GOLD, type: 'dashed', width: 1 }, label: { formatter: '盲盘上限', color: GOLD, fontSize: 10 }, data: refLines } : undefined,
      markArea: highlightRange && highlightRange.from !== highlightRange.to ? { silent: true, itemStyle: { color: 'rgba(242,193,78,.07)' }, label: { show: false }, data: [[{ xAxis: highlightRange.from }, { xAxis: highlightRange.to }]] } : undefined,
    }, ...maSeries, ...markerSeries];
    // R7：外部悬停虚线占位（固定 id='hov'，由独立 effect 增量更新 markLine，主 option 不依赖 hoverBarIdx）
    series.push({ id: 'hov', name: 'hov', type: 'line', data: [], silent: true, z: 4, tooltip: { show: false }, markLine: { symbol: ['none', 'none'], silent: true, animation: false, lineStyle: { color: '#6f9cf5', type: 'dashed', width: 1, opacity: 0.8 }, label: { show: false }, data: [] } });
    // R8：选中日期竖线占位（固定 id='sel'，由独立 effect 增量更新 markLine，主 option 不依赖 selectedIdx）
    series.push({ id: 'sel', name: 'sel', type: 'line', data: [], silent: true, z: 4, tooltip: { show: false }, markLine: { symbol: ['none', 'none'], silent: true, animation: false, lineStyle: { color: '#e6edf6', type: 'solid', width: 1, opacity: 0.5 }, label: { show: false }, data: [] } });
    // 副图
    const grids: any[] = [{ left: 58, right: 62, top: gridTop, height: hasSub ? '54%' : '62%' }];
    const xAxes: any[] = [{ type: 'category', data: bars.map((b) => b.t), gridIndex: 0, boundaryGap: true, axisLine: { lineStyle: { color: '#2d394b' } }, axisTick: { show: false }, axisLabel: { show: !hasSub, color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace', hideOverlap: true }, splitLine: { show: false }, axisPointer: { z: 100, label: { show: true, backgroundColor: '#2d394b', color: '#e6edf6', fontSize: 10 } } }];
    const yAxes: any[] = [{ scale: true, gridIndex: 0, position: 'right', ...AXIS, splitNumber: 5, axisPointer: { label: { backgroundColor: '#2d394b', formatter: (v: any) => Number(v.value).toFixed(3) } } }];
    if (p.sub) {
      grids.push({ left: 58, right: 62, top: '72%', height: '18%' });
      xAxes.push({ type: 'category', data: bars.map((b) => b.t), gridIndex: 1, boundaryGap: true, axisLine: { lineStyle: { color: '#2d394b' } }, axisTick: { show: false }, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace', hideOverlap: true }, splitLine: { show: false } });
      yAxes.push({ scale: true, gridIndex: 1, position: 'right', ...AXIS, splitNumber: 2, axisLabel: { ...AXIS.axisLabel, formatter: (v: any) => fmtAxis(v, p.sub!) } });
      const X = (arr: (number | null)[]) => arr.map((v, i) => [i, v === null ? null : +v.toFixed(5)]);
      const line = (name: string, data: any[], color: string, extra: any = {}) => ({ name, type: 'line', xAxisIndex: 1, yAxisIndex: 1, data, showSymbol: false, lineStyle: { width: 1.2, color }, itemStyle: { color }, connectNulls: false, emphasis: { disabled: true }, ...extra });
      if (p.sub === 'VOL') {
        yAxes[1].axisLabel = { ...AXIS.axisLabel, formatter: (v: any) => fmtVol(v) };
        series.push({ name: 'VOL', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: bars.map((b, i) => ({ value: [i, b.v ?? 0], itemStyle: { color: bars[i].c >= bars[i].o ? 'rgba(255,93,93,.55)' : 'rgba(45,212,167,.55)' } })), barMaxWidth: 8 });
        const v5 = new Array<number | null>(n).fill(null), v10 = new Array<number | null>(n).fill(null); let s5 = 0, s10 = 0;
        for (let i = 0; i < n; i++) { s5 += injV(bars[i].v); if (i >= 5) s5 -= injV(bars[i - 5].v); if (i >= 4) v5[i] = s5 / 5; s10 += injV(bars[i].v); if (i >= 10) s10 -= injV(bars[i - 10].v); if (i >= 9) v10[i] = s10 / 10; }
        series.push(line('MAVOL5', v5.map((v, i) => [i, v]), '#f2c14e'), line('MAVOL10', v10.map((v, i) => [i, v]), '#6f9cf5'));
      } else if (p.sub === 'MACD') {
        series.push({ name: 'MACD', type: 'bar', xAxisIndex: 1, yAxisIndex: 1, data: ind.macd.bar.map((v, i) => ({ value: [i, +v.toFixed(5)], itemStyle: { color: v >= 0 ? 'rgba(255,93,93,.75)' : 'rgba(45,212,167,.75)' } })), barMaxWidth: 6 });
        series.push(line('DIF', X(ind.macd.dif), '#f2c14e'), line('DEA', X(ind.macd.dea), '#6f9cf5'));
      } else if (p.sub === 'RSI') {
        series.push(line('RSI6', X(ind.rsi6), '#f2c14e'), line('RSI12', X(ind.rsi12), '#6f9cf5'), line('RSI2(研究)', X(rsi(ind.c, 2)), '#a78bfa', { lineStyle: { width: 1, color: '#a78bfa', type: 'dashed' } }));
      } else if (p.sub === 'KDJ') {
        series.push(line('K', X(ind.kdj.K), '#f2c14e'), line('D', X(ind.kdj.D), '#6f9cf5'), line('J', X(ind.kdj.J), '#ff6fd8'));
      } else if (p.sub === 'BOLL') {
        series.push(line('UP', X(ind.boll.up), '#ff8b8b'), line('MID', X(ind.boll.mid), '#f2c14e'), line('DN', X(ind.boll.dn), '#2dd4a7'));
      } else if (p.sub === 'ATR') {
        series.push(line('ATR14', X(ind.atr), '#f2c14e', { areaStyle: { color: 'rgba(242,193,78,.08)' } }));
      } else if (p.sub === 'ST') {
        series.push(line('SuperTrend', ind.st.line.map((v, i) => [i, v]), '#f2c14e', { areaStyle: { color: 'rgba(242,193,78,.06)' } }));
      } else if (p.sub === 'MOM') {
        series.push(line('MOM20', X(ind.mom20), '#f2c14e'), line('MOM60', X(ind.mom60), '#6f9cf5'));
      } else if (p.sub === 'HV') {
        series.push(line('HV20', X(ind.hv20), '#a78bfa', { areaStyle: { color: 'rgba(167,139,250,.1)' } }));
      } else if (p.sub === 'RS') {
        series.push(line('RS20 vs 510300', X(benchRel || []), '#6f9cf5'));
      } else if (p.sub === 'DDHIGH') {
        series.push(line('距历史高点', X(ind.dd), '#ff8b8b', { areaStyle: { color: 'rgba(255,93,93,.1)' } }));
      }
    }
    // 默认显示区间（仅在无持久化视窗或视窗 key 不一致时使用）
    const initBars = Math.min(initialBars, n);
    const s0 = Math.max(0, n - initBars);
    // R7：若持久化视窗存在且 key 与当前 标的|周期|复权|长度 一致，必须沿用用户当前缩放区间（钳制在 [0, n-1]），绝不重置为 [s0, n-1]
    const zw = zoomWindowRef.current;
    let ws = s0, we = n - 1;
    if (zw && zw.key === zoomKey) {
      ws = Math.max(0, Math.min(n - 1, Math.round(zw.startValue)));
      we = Math.max(0, Math.min(n - 1, Math.round(zw.endValue)));
      if (we < ws) we = ws;
    }
    // R6：主副图共用同一 dataZoom（xAxisIndex 随副图存在与否为 [0,1] 或 [0]）；filterMode='filter' 使主图 Y 轴只按当前可视区间价格自动缩放
    const dz: any[] = [{ type: 'inside', xAxisIndex: hasSub ? [0, 1] : [0], startValue: ws, endValue: we, zoomOnMouseWheel: true, moveOnMouseMove: true, moveOnMouseWheel: false, minValueSpan: 8, filterMode: 'filter' }];
    return {
      animation: false,
      backgroundColor: 'transparent',
      legend: { show: false },
      grid: grids,
      xAxis: xAxes,
      yAxis: yAxes,
      dataZoom: dz,
      series,
      tooltip: {
        ...TIP, trigger: 'axis', formatter: (params: any) => {
          const i = params?.[0]?.dataIndex; if (i === undefined) return '';
          const b = bars[i]; if (!b) return '';
          const prev = i > 0 ? bars[i - 1].c : b.o;
          const chg = b.c - prev; const chgPct = prev ? chg / prev : 0; const amp = prev ? (b.h - b.l) / prev : 0;
          const mas = maOn.map((nn) => `<div class="r"><span>MA${nn}</span><span style="color:${MA_COLORS[nn]}">${maCompute[nn]?.[i] === null || maCompute[nn]?.[i] === undefined ? '—' : fmtNum(maCompute[nn]![i] as number, 3)}</span></div>`).join('');
          const col = (v: number) => (v >= 0 ? UP : DOWN);
          return `<div class="t">${b.t}${b.dir !== 'day' ? ` <span style="color:#7d8ca0">(${b.dir})</span>` : ''}</div>
            <div class="r"><span>开</span><span>${fmtNum(b.o, 3)}</span></div><div class="r"><span>高</span><span>${fmtNum(b.h, 3)}</span></div><div class="r"><span>低</span><span>${fmtNum(b.l, 3)}</span></div><div class="r"><span>收</span><span style="color:${col(chg)}">${fmtNum(b.c, 3)}</span></div>
            <div class="r"><span>涨跌 / 幅</span><span style="color:${col(chg)}">${chg >= 0 ? '+' : ''}${fmtNum(chg, 3)} / ${fmtPct(chgPct)}</span></div>
            <div class="r"><span>振幅</span><span>${fmtPct(amp, 2, false)}</span></div>
            <div class="r"><span>成交量</span><span>${b.v === null ? '缺数据' : fmtVol(b.v)}</span></div><div class="r"><span>成交额</span><span>${b.a === null ? '缺数据' : fmtVol(b.a)}</span></div>${mas}
            <div style="color:#7d8ca0;margin-top:3px">${p.adjust === 'raw' ? '原始价' : p.adjust === 'split' ? '仅调拆分' : '完整复权'} · ${tfLabel(tf)}</div>`;
        },
      },
    };
  }, [bars, ind, p.sub, p.showMa, p.showMarkers, p.adjust, tf, highlightRange, p.blind, p.blindDate, benchers(p.benchBars), initialBars]);

  // R8：选中日期竖线改为轻量增量更新（参照 hov）：点击选日/交易步进/回放推进只通过 id='sel' 的 notMerge:false 增量 setOption，
  // 绝不触发整图 setOption(notMerge:true) 重建，彻底消除重绘跳动；依赖中带 option 以便主 option 因 MA/标记/副图等重建后补画竖线（不触碰 dataZoom）。
  useEffect(() => {
    const c = chartRef.current; if (!c || !n) return;
    try {
      c.setOption({ series: [{ id: 'sel', name: 'sel', type: 'line', data: [], silent: true, z: 4, tooltip: { show: false }, markLine: { symbol: ['none', 'none'], silent: true, animation: false, lineStyle: { color: '#e6edf6', type: 'solid', width: 1, opacity: 0.5 }, label: { show: false }, data: selectedIdx !== null ? [{ xAxis: selectedIdx }] : [] } }] }, { notMerge: false });
    } catch { /* ignore */ }
  }, [selectedIdx, n, option]);

  // 默认视图 / 重置：仅在这些触发条件（切标的/周期/复权/数据长度/默认根数/点击 ⟲ resetSeq）下，才把持久化视窗重置为最近 initialBars 根
  useEffect(() => {
    const c = chartRef.current; if (!c || !n) return;
    const initBars2 = Math.min(initialBars, n);
    const s = Math.max(0, n - initBars2), e = n - 1;
    zoomWindowRef.current = { key: zoomKey, startValue: s, endValue: e };
    c.dispatchAction({ type: 'dataZoom', startValue: s, endValue: e });
    afterZoom();
  }, [n, p.bf.code, p.adjust, tf, resetSeq, initialBars]);

  // R7：selectedIdx / focusSeq 主动变化（点击 K 线/账户图/交易步进/回放）且选中日期跑出当前可视区间时，保持用户当前 span 平移窗口，
  // 不缩回 60 根；初始挂载与 切标的/周期/复权/长度 变化不触发平移（由默认初始化/重置负责）。
  const panRef = useRef<{ idx: number | null; focus: number; key: string }>({ idx: null, focus: -1, key: '' });
  useEffect(() => {
    const c = chartRef.current; if (!c || !n || selectedIdx === null) return;
    const prev = panRef.current;
    const sameCtx = prev.key === zoomKey;
    const changed = prev.idx !== selectedIdx || prev.focus !== focusSeq;
    panRef.current = { idx: selectedIdx, focus: focusSeq, key: zoomKey };
    if (!sameCtx || !changed) return;
    // 当前视窗：优先取持久化视窗（与 chart 同步）；否则回退读取图表 dataZoom
    let sv: number | null = null, ev: number | null = null;
    const zw = zoomWindowRef.current;
    if (zw && zw.key === zoomKey) { sv = zw.startValue; ev = zw.endValue; }
    else {
      const m = c.getOption() as any; const dz = m?.dataZoom?.[0];
      if (dz && typeof dz.startValue === 'number' && typeof dz.endValue === 'number') { sv = dz.startValue; ev = dz.endValue; }
    }
    if (sv === null || ev === null) return;
    sv = Math.max(0, Math.min(n - 1, Math.round(sv))); ev = Math.max(sv, Math.min(n - 1, Math.round(ev)));
    if (selectedIdx >= sv && selectedIdx <= ev) return; // 仍在可视区间内：不动窗口
    const span = Math.max(1, ev - sv); // 保持用户当前缩放跨度（不缩回默认 60 根）
    const maxStart = Math.max(0, n - 1 - span);
    const ns = Math.max(0, Math.min(maxStart, selectedIdx - Math.floor(span / 2)));
    const ne = Math.min(n - 1, ns + span);
    zoomWindowRef.current = { key: zoomKey, startValue: ns, endValue: ne };
    c.dispatchAction({ type: 'dataZoom', startValue: ns, endValue: ne });
    afterZoom();
  }, [selectedIdx, focusSeq, n, zoomKey]);

  // R6/R7：全览（⤢）仅在用户显式触发（zoomSeq > 0）时执行；同步写入持久化视窗
  useEffect(() => {
    if (!zoomSeq || zoomSeq <= 0) return;
    const c = chartRef.current; if (!c || !n) return;
    zoomWindowRef.current = { key: zoomKey, startValue: 0, endValue: n - 1 };
    c.dispatchAction({ type: 'dataZoom', startValue: 0, endValue: n - 1 });
    afterZoom();
  }, [zoomSeq]);

  // 标记悬停/点击检测
  const nearestMarker = (px: number, py: number): { m: Marker; x: number; y: number } | null => {
    const c = chartRef.current; if (!c || !n) return null;
    const abs = c.convertFromPixel({ gridIndex: 0 }, [px, py]);
    if (!abs) return null;
    let best: { m: Marker; dist: number; x: number; y: number } | null = null;
    for (const m of model.markers) {
      if (m.kind === 'signal') continue;
      if (!bars[m.barIndex]) continue;
      if (p.showMarkers[m.kind] === false) continue;
      const pt = c.convertToPixel({ gridIndex: 0 }, [m.barIndex, m.valueY ?? bars[m.barIndex].c]);
      if (!pt) continue;
      // 当日价格纵向附近区域 (向上/下 36px)
      const nearX = Math.abs(pt[0] - px) < 16;
      const nearY = py > pt[1] - 34 && py < pt[1] + 16;
      if (nearX && nearY) { const d = Math.abs(pt[0] - px) + Math.abs(pt[1] - py) * 0.2; if (!best || d < best.dist) best = { m, dist: d, x: pt[0], y: pt[1] }; }
    }
    return best ? { m: best.m, x: best.x, y: best.y } : null;
  };
  // 给标记补充 valueY（不在 useMemo 里修改原对象，按索引计）
  for (const m of model.markers) { if (m.valueY === undefined) { const b = bars[m.barIndex]; m.valueY = b ? (m.kind === 'sell' || m.kind === 'reduce' || m.kind === 'blocked' ? b.h * 1.012 : b.l * 0.988) : 0; } }

  // R8：图表容器 mousedown 记录拖拽起点；window mouseup（卸载时清理）复位 down，保证松手在图表内外都能结束拖拽态
  const handleMouseDown = (e: React.MouseEvent) => {
    const dr = dragRef.current;
    dr.down = true; dr.startX = e.clientX; dr.startY = e.clientY; dr.moved = false;
  };
  useEffect(() => {
    const onUp = () => { dragRef.current.down = false; };
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mouseup', onUp);
      if (viewInfoRafRef.current && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(viewInfoRafRef.current);
    };
  }, []);
  // R8：ECharts 拖拽平移期间会拦截原生 mousemove 冒泡（React 委托的 onMouseMove 收不到移动），
  // 因此在捕获阶段同步记录拖拽位移（> 4px 即 moved=true），保证 handleClick 的拖拽守卫在任何情况下都可靠生效。
  const handleMoveCapture = (e: React.MouseEvent) => {
    const dr = dragRef.current;
    if (dr.down || (e.buttons & 1) === 1) {
      if (Math.hypot(e.clientX - dr.startX, e.clientY - dr.startY) > 4) dr.moved = true;
    }
  };
  const handleMove = (e: React.MouseEvent) => {
    inKlineRef.current = true;
    const dr = dragRef.current;
    if (dr.down || (e.buttons & 1) === 1) {
      // R8：按住左键拖拽期间只记录是否发生位移（> 4px 视为拖拽平移），直接 return，
      // 不再调用 setHoverIdx / p.onHoverBar / nearestMarker，彻底消除拖拽期间全页高频重渲染与抖动
      if (Math.hypot(e.clientX - dr.startX, e.clientY - dr.startY) > 4) dr.moved = true;
      return;
    }
    const c = chartRef.current; const box = containerRef.current; if (!c || !box) return;
    const rect = box.getBoundingClientRect(); const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const pt = c.convertFromPixel({ gridIndex: 0 }, [x, y]);
    if (pt && pt[0] >= 0 && pt[0] < n && pt[1] !== undefined) {
      const idx = Math.floor(pt[0]);
      const b = bars[idx];
      if (b) { setHoverIdx(idx); if (b.dir === 'day' || b.dir === '30m' || b.dir === '5m') { p.onHoverBar(b.d); } }
    }
    const nm = nearestMarker(x, y);
    if (nm) { setTip({ x: x + 14, y: Math.max(4, y - 10), m: nm.m, idx: nm.m.barIndex }); box.style.cursor = 'pointer'; }
    else { if (tip && !tipTimer.current) setTip(null); box.style.cursor = 'crosshair'; }
  };
  const handleLeave = () => { inKlineRef.current = false; setHoverIdx(null); setTip(null); p.onHoverBar(null); };
  const handleClick = (e: React.MouseEvent) => {
    // R8：拖拽松手后（moved=true）或距最近一次 datazoom 不足 250ms，一律不视为单击，绝不触发 p.onPickBar / p.onSelectTrade（不误选日、不切标的）
    if (dragRef.current.moved || Date.now() - lastZoomTsRef.current < 250) {
      dragRef.current.moved = false;
      return;
    }
    const c = chartRef.current; const box = containerRef.current; if (!c || !box) return;
    const rect = box.getBoundingClientRect(); const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const nm = nearestMarker(x, y);
    if (nm && nm.m.order) { p.onSelectTrade(nm.m.order); return; }
    const pt = c.convertFromPixel({ gridIndex: 0 }, [x, y]);
    if (pt && pt[0] >= 0 && pt[0] < n && pt[1] !== undefined) { const b = bars[Math.floor(pt[0])]; if (b) { p.onPickBar(b.d, Math.floor(pt[0])); p.onHoverBar(null); } }
  };
  // 鼠标离开图表后清理
  const onChartReady = (chart: echarts.ECharts) => {
    chartRef.current = chart;
    chart.on('datazoom', () => {
      // R8：记录最近一次缩放/平移时间（250ms 内不响应单击选日）；处于按住拖拽状态时一并标记 moved
      lastZoomTsRef.current = Date.now();
      if (dragRef.current.down) dragRef.current.moved = true;
      viewSyncRef.current();
    });
    chart.on('finished', () => viewSyncRef.current());
    requestAnimationFrame(() => viewSyncRef.current());
  };
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (!n) return;
      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        const base = hoverIdx !== null ? hoverIdx : selectedIdx;
        if (base === null) return;
        const ni = Math.max(0, Math.min(n - 1, base + (ev.key === 'ArrowRight' ? 1 : -1)));
        const b = bars[ni]; if (!b) return;
        const t = ev.target as HTMLElement; if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) return;
        // 分钟周期：移动整根 K 线（不伪造分钟级账户）；账户日期按该分钟 K 线所属交易日收盘快照联动
        if (b.dir === 'day' || b.dir === '30m' || b.dir === '5m') p.onPickBar(b.d, ni);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [n, hoverIdx, selectedIdx, bars, p]);

  const curIdx = hoverIdx !== null ? hoverIdx : selectedIdx;
  const curBar = curIdx !== null && curIdx >= 0 && curIdx < n ? bars[curIdx] : null;
  const prevBar = curIdx !== null && curIdx > 0 ? bars[curIdx - 1] : null;
  const chg = curBar ? curBar.c - (prevBar ? prevBar.c : curBar.o) : 0;
  const chgPct = curBar ? (prevBar ? chg / prevBar.c : chg / curBar.o) : 0;
  const amp = curBar ? (curBar.h - curBar.l) / (prevBar ? prevBar.c : curBar.o) : 0;

  if (model.missingReason) {
    return (
      <div className="panel kline-panel" id="kline-panel" style={{ height }} data-testid="kline-missing">
        <div className="missing-box" style={{ height: '100%' }}>
          <div style={{ fontSize: 14, color: 'var(--text2)' }}>⚠️ {model.missingReason}</div>
          <div className="note">{bf.code} {bf.name} · {tfLabel(tf)}<br />{tf === '30m' || tf === '5m' ? '61_ 分钟线仅覆盖各自最近区间；更早日期无分钟数据，不使用日线模拟。当前复盘日期：' + selectedDate : ''}</div>
          {model.missingReason.includes('分钟') && <div className="note">分钟线可用区间见「数据核验」页（30m 约 2026-01 起 / 5m 约 2026-10 起）</div>}
          <div className="row"><button onClick={() => p.onSub(null)}>返回日K</button></div>
        </div>
      </div>
    );
  }
  if (!n) return <div className="panel kline-panel" style={{ height }}><div className="empty-state">区间内无行情</div></div>;

  const borderColor = p.borderColor === 'up' ? UP : p.borderColor === 'down' ? DOWN : '#2d394b';
  return (
    <div className="panel kline-panel" id="kline-panel" ref={containerRef} style={{ position: 'relative', outline: `1px solid ${borderColor}55`, ...(p.isFullscreen ? { position: 'fixed', inset: 0, zIndex: 200, borderRadius: 0 } : {}) }} data-testid="kline-panel" data-code={bf.code} data-tf={tf} data-adjust={p.adjust}
      data-win-start={viewInfo ? viewInfo.s : ''} data-win-end={viewInfo ? viewInfo.e : ''} data-win-count={viewInfo ? viewInfo.e - viewInfo.s + 1 : ''}
      data-y-min={viewInfo?.yMin ?? ''} data-y-max={viewInfo?.yMax ?? ''} data-sub-win-start={viewInfo?.xs ?? ''} data-sub-win-end={viewInfo?.xe ?? ''} data-bar-count={n}>
      <div className="kline-stats" data-testid="kline-stats">
        <span className="it"><span>开</span><b style={{ color: chg >= 0 ? UP : DOWN }}>{curBar ? fmtNum(curBar.o, 3) : '—'}</b></span>
        <span className="it"><span>高</span><b style={{ color: chg >= 0 ? UP : DOWN }}>{curBar ? fmtNum(curBar.h, 3) : '—'}</b></span>
        <span className="it"><span>低</span><b style={{ color: chg >= 0 ? UP : DOWN }}>{curBar ? fmtNum(curBar.l, 3) : '—'}</b></span>
        <span className="it"><span>收</span><b style={{ color: chg >= 0 ? UP : DOWN }}>{curBar ? fmtNum(curBar.c, 3) : '—'}</b></span>
        <span className="it"><span>涨跌</span><b style={{ color: chg >= 0 ? UP : DOWN }}>{curBar ? (chg >= 0 ? '+' : '') + fmtNum(chg, 3) : '—'}</b></span>
        <span className="it"><span>幅</span><b style={{ color: chg >= 0 ? UP : DOWN }}>{curBar ? fmtPct(chgPct) : '—'}</b></span>
        <span className="it hide-sm"><span>振幅</span><b>{curBar ? fmtPct(amp, 2, false) : '—'}</b></span>
        <span className="it hide-sm"><span>量</span><b>{curBar?.v !== null && curBar?.v !== undefined ? fmtVol(curBar.v) : '缺数据'}</b></span>
        <span className="it hide-sm"><span>额</span><b>{curBar?.a !== null && curBar?.a !== undefined ? fmtVol(curBar.a) : '缺数据'}</b></span>
        <span className="sp" />
        <span className="tiny" data-testid="kline-date">{curBar ? curBar.t : ''} · {p.adjust === 'raw' ? '原始价' : p.adjust === 'split' ? '仅调拆分' : '完整复权'} {p.isAdjusted ? '' : ''}</span>
        {selectedIdx === null && <span className="tag warn">复盘日期 {selectedDate} 不在当前 K 线范围</span>}
      </div>
      <div className="row wrap" style={{ padding: '4px 8px 0', gap: 4 }}>
        {MA_LIST.map((nn) => <button key={nn} className={cls('ghost', 'tiny', p.showMa[nn] ? '' : 'off')} style={{ padding: '1px 6px', color: p.showMa[nn] ? MA_COLORS[nn] : 'var(--mut2)', fontFamily: 'var(--mono)', border: '1px solid transparent', background: 'transparent' }} onClick={() => p.onToggleMa(nn)} title={`切换 MA${nn}`}>MA{nn}</button>)}
        <span className="sp" />
        {subDef && <span className="tiny" title={`${subDef.formula}；参数：${subDef.params}`}>副图 {subDef.name} · {subDef.params}</span>}
        {viewInfo && n > 0 && <span className="tiny mono" data-testid="kline-view-range" title="当前 K 线可视区间（主副图同步）">视图 {bars[viewInfo.s]?.t || ''} ~ {bars[viewInfo.e]?.t || ''} · {viewInfo.e - viewInfo.s + 1}/{n} 根</span>}
      </div>
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }} onMouseEnter={() => { inKlineRef.current = true; }} onMouseDown={handleMouseDown} onMouseMoveCapture={handleMoveCapture} onMouseMove={handleMove} onMouseLeave={handleLeave} onClick={handleClick}>
        <EChart option={option} height={p.isFullscreen ? height : height - 70} onReady={onChartReady} />
        {tip && <MarkerTip tip={tip} tf={tf} bf={bf} adjust={p.adjust} strategyLabel={p.strategyLabel} />}
        {p.blind && <div className="tag warn" style={{ position: 'absolute', top: 6, left: 66 }}>盲盘回放 · 仅显示 ≤ {p.blindDate} 的行情与指标</div>}
      </div>
      {p.sub === 'VOL' && <div className="tiny" style={{ padding: '0 8px 4px' }}>VOL 副图：成交量柱（红涨绿跌）与 5/10 均量。成交量为原始单位（手或份，见行情核验）。</div>}
    </div>
  );
};
function MarkerTip({ tip, tf, bf, adjust, strategyLabel }: { tip: { x: number; y: number; m: Marker; idx: number }; tf: string; bf: BarFile; adjust: string; strategyLabel?: string }) {
  const o = tip.m.order; if (!o) return null;
  const item = (k: string, v: React.ReactNode, c?: string) => <div className="r"><span>{k}</span><span style={c ? { color: c } : undefined}>{v}</span></div>;
  return (
    <div className="overlay-tip" style={{ left: tip.x, top: tip.y }} data-testid="marker-tip">
      <div className="t">{o.name} {o.code} · {o.action}{o.filled ? '' : '（未成交）'}</div>
      {item('策略', strategyLabel || '运行策略')}
      {item('信号日', o.sig_date)}{item('执行日', o.exec_date)}
      {item('方向', o.side + ' / ' + o.action)}
      {o.filled ? <>{item('成交价（原始）', fmtNum((o as any).exec_px_raw ?? o.exec_px, 4))}{(o as any).px_factor && (o as any).px_factor !== 1 ? item('复权显示价', fmtNum(o.exec_px, 4) + ' ×' + (o as any).px_factor.toFixed(4)) : null}{item('数量', fmtNum(o.shares, 0) + ' 份')}{item('金额', '¥' + fmtNum(o.notional, 2))}{item('佣金', '¥' + fmtNum(o.comm, 2))}{item('滑点', '¥' + fmtNum(o.slip_cost, 2))}</> : <>{item('成交价', '不可用（未成交）')}{item('佣金', '¥0.00')}</>}
      {item(o.side === 'SELL' ? '卖出原因' : '买入原因', o.reason_label)}
      {item('当时排名', o.rank_sig !== null ? `#${o.rank_sig}` : '不可用')}
      {o.rsi_sig !== null && item('信号 RSI(2)', o.rsi_sig.toFixed(1))}
      {item('仓位 前→后', `${(o.pre_w * 100).toFixed(1)}% → ${(o.post_w * 100).toFixed(1)}%`)}
      {item('份额 前→后', `${fmtNum(o.pre_shares, 0)} → ${fmtNum(o.post_shares, 0)}`)}
      {o.closed && <>{item('持有天数', o.closed.hold_tdays + ' 交易日')}{item('已实现收益', '¥' + fmtNum(o.closed.net_pnl, 2), o.closed.net_pnl >= 0 ? UP : DOWN)}{item('收益率', fmtPct(o.closed.ret_pct / 100), o.closed.net_pnl >= 0 ? UP : DOWN)}</>}
      {!o.closed && o.side === 'SELL' && item('已实现收益', '不可用')}
      {item('持仓最大浮盈', o.round_id !== null ? '见回合详情' : '不可用')}
      <div style={{ color: '#7d8ca0', marginTop: 3 }}>点击标记锁定该笔交易 · 日线回测仅次日开盘成交依据，不虚构分钟成交时间</div>
    </div>
  );
}
function inj(a: number[]) { return a; }
function injV(v: number | null) { return v ?? 0; }
function benchers(b?: { d: string; c: number }[]) { return b ? b.length : 0; }
export function tfLabel(tf: string) { return ({ day: '日K', week: '周K', month: '月K', '30m': '30分钟K', '5m': '5分钟K' } as any)[tf] || tf; }
export function fmtVol(v: number | null | undefined) {
  if (v === null || v === undefined || Number.isNaN(v)) return '缺数据';
  const a = Math.abs(v);
  if (a >= 1e8) return (v / 1e8).toFixed(2) + '亿';
  if (a >= 1e4) return (v / 1e4).toFixed(1) + '万';
  return String(Math.round(v));
}
function fmtAxis(v: number, sub: SubIndicator) { if (sub === 'HV' || sub === 'MOM' || sub === 'RS' || sub === 'DDHIGH') return (v * 100).toFixed(1) + '%'; return Number(v).toFixed(2); }
