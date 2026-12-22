// 回测总览：双图联动布局（左 真实 ETF K 线，右 账户三联图）+ 指标条 + 底部当日账户/持仓/订单/回合 + 收益分析/热力图/回撤排名。
// 全局时间轴：单一选中日期状态（store），K 线与账户图双向联动、订单点击定位、最大回撤定位、月度热力图进入该月、回放/盲盘。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp, useTradeModel } from '../state/store';
import { KLineChart, tfLabel, type SubIndicator } from '../components/KLineChart';
import { PerfChart, DrawdownChart, createZoomController, zoomCommand } from '../components/AccountCharts';
import { buildKline, accountDateToBarIndex, nearestBar, type KLineModel, type Marker } from '../lib/kline';
import { computeCore } from '../lib/blind';
import { classOf, classValues, ASSET_CLASSES } from '../components/AccountCharts';
import { INDICATOR_DEFS, MA_COLORS } from '../lib/indicators';
import { addDays } from '../lib/date';
import { cls, fmtInt, fmtMoney, fmtNum, fmtPct, fmtVal, heatBg, pnlClass, escapeHtml } from '../lib/format';
import type { Episode, OrderRow, Round, ClosedTrade, DailyRow } from '../types';
import { EChart } from '../components/EChart';
import { go } from '../components/Shell';
import { getProvider, getRunPanel } from '../providers/registry';
import { normalizeBarsFile } from '../lib/normalize';
import { StrategyDocModal } from '../components/StrategyDocModal';
import { resolveDocTabId, resolveStrategyDoc } from '../lib/strategyDocs';

const SUBS: SubIndicator[] = ['VOL', 'MACD', 'RSI', 'KDJ', 'BOLL', 'ATR', 'ST', 'MOM', 'HV', 'RS', 'DDHIGH'];
const TF_OPTIONS: [any, string][] = [['day', '日K'], ['week', '周K'], ['month', '月K'], ['30m', '30分'], ['5m', '5分']];
const ADJ_OPTIONS: [any, string][] = [['raw', '不复权'], ['split', '仅调拆分'], ['qfq', '完整复权']];

export const Overview: React.FC = () => {
  const { s, dispatch, loadRun, loadBars, loadIntraday, mode } = useApp();
  const RunPanelComp = getRunPanel();
  const model = useTradeModel();
  const blindDate = s.blind ? (s.blindMaxDate || s.date) : null;
  const ds = s.dataset; const bundle = s.bundle;
  const [sub, setSub] = useState<SubIndicator>('VOL');
  const [showMa, setShowMa] = useState<Record<number, boolean>>({ 5: true, 10: false, 20: true, 60: true, 120: false, 250: false });
  const [showMarkers, setShowMarkers] = useState<Record<string, boolean>>({ buy: true, add: true, sell: true, reduce: true, blocked: true, signal: true });
  const [perfMode, setPerfMode] = useState<'nav' | 'equity' | 'cumret'>('nav');
  const [logScale, setLogScale] = useState(false);
  // R12：收益/回撤联动缩放（共享控制器）、回撤框显隐、收益主卡片全屏
  const [showMddBox, setShowMddBox] = useState(true);
  const [perfFull, setPerfFull] = useState(false);
  const [zoomInfo, setZoomInfo] = useState<{ s: number; e: number; n: number } | null>(null);
  const [winH, setWinH] = useState<number>(() => (typeof window !== 'undefined' ? window.innerHeight : 900));
  const perfZoomRef = useRef<ReturnType<typeof createZoomController> | null>(null);
  if (!perfZoomRef.current) perfZoomRef.current = createZoomController();
  const perfZoom = perfZoomRef.current;
  const [overlay, setOverlay] = useState<Record<string, boolean>>({ e1e2: true, cross: false, bench: true });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [pauseMode, setPauseMode] = useState<'none' | 'trade' | 'loss'>('none');
  const [kHeight, setKHeight] = useState(470);
  const [fullscreen, setFullscreen] = useState(false);
  const [ratio, setRatio] = useState(62);
  const [selPop, setSelPop] = useState(false);
  const [search, setSearch] = useState('');
  const [resetSeq, setResetSeq] = useState(0); const [zoomSeq, setZoomSeq] = useState(0);
  const [viewRange, setViewRange] = useState<string>('60');
  const [jumpDate, setJumpDate] = useState('');
  const [epSel, setEpSel] = useState<number | null>(null);
  const [bottomTab, setBottomTab] = useState<'today' | 'rounds' | 'heat' | 'year'>('today');
  const [todayDate, setTodayDate] = useState<string | null>(null);
  const [tradeDetailOpen, setTradeDetailOpen] = useState(true);
  const [docOpen, setDocOpen] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const playTimer = useRef<any>(null);
  const selectedRef = useRef<{ date: string; locked: boolean; dateIdx: number }>({ date: '', locked: false, dateIdx: 0 });
  selectedRef.current = { date: s.date, locked: s.locked, dateIdx: s.dateIdx };

  const blindMaxDate = s.blind ? (s.blindMaxDate || s.date) : null;
  const blindView = !!blindMaxDate;
  const dailyAll = bundle?.daily || [];
  // R6：以下派生序列做记忆化，避免悬停/选中重渲染时图表 option 重建导致 tooltip/缩放被重置
  const daily = useMemo(() => (blindView ? dailyAll.filter((d) => d.d <= blindMaxDate!) : dailyAll), [dailyAll, blindView, blindMaxDate]);
  const dates = useMemo(() => daily.map((d) => d.d), [daily]);
  const summary = bundle?.summary;
  const blindCore = useMemo(() => (blindView && dailyAll.length ? computeCore(dailyAll, bundle?.summary.run.capital || 200000, blindMaxDate) : null), [blindView, dailyAll, bundle?.summary.run.capital, blindMaxDate]);
  const ordersAll = model?.orders || [];
  const orders = useMemo(() => (blindView ? ordersAll.filter((o) => o.exec_date <= blindMaxDate!) : ordersAll), [ordersAll, blindView, blindMaxDate]);
  const roundsAll = model?.rounds || [];
  const rounds = useMemo(() => (blindView ? roundsAll.filter((r) => r.start_date <= blindMaxDate!) : roundsAll), [roundsAll, blindView, blindMaxDate]);
  void dailyAll;

  // 默认选择：最后一个有持仓之前的峰日已在 store 初始化；进入页面确保加载模型与当前 bars
  useEffect(() => { if (ds && s.code && !ds.bars[s.code]) loadBars(s.code); }, [ds, s.code, loadBars]);
  // 预加载 15 只 ETF 日线（归一同一个入口，限制并发 6；失败计次、不无限重试），完成后初始化默认标的（用户已主动选择则不覆盖）
  const preloadedForRef = useRef<any>(null);
  const userPickedRef = useRef(false);
  useEffect(() => {
    if (!ds || preloadedForRef.current === ds) return; preloadedForRef.current = ds;
    if (ds.mode !== 'local' && ds.mode !== 'desktop') return;
    const provider = getProvider();
    const rid = ds.mode === 'desktop' ? (s.runId || undefined) : undefined;
    const codes: string[] = Array.from(new Set([...(ds.meta.etf_codes || []), ...Object.keys(ds.bars)]));
    (async () => {
      const todo = codes.filter((c) => !ds.bars[c]);
      let i = 0; const worker = async () => { while (i < todo.length) { const c = todo[i++]; try { ds.bars[c] = normalizeBarsFile(await provider.loadBars(c, rid)) as any; } catch { /* 记录失败，由 loadBars 有限重试处理 */ } } };
      await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
      // 若当前 bundle 的回合 MFE/MAE 尚未计算，重建一次
      if (s.runId && ds.bundles[s.runId] && !userPickedRef.current) { dispatch({ type: 'bump' }); }
    })();
  }, [ds, dispatch, s.runId]);
  // 默认标的补全（R8：仅在初次进入页面、尚未完成初始默认标的确定时执行一次）：
  // 优先当前复盘日期实际持仓（按市值）→ 当日成交 → 历史交易且有行情 → 基准 510300 → 任意可用行情；
  // 用户主动选择（codeUserTag）后不再覆盖。一旦初始标的就绪（codeInitDoneRef=true），
  // 在 K 线图上点击/缩放/拖拽改变日期时绝不再静默强制切换 s.code（仍保留用户点击当日持仓列表/交易流水/订单时的主动切标的）。
  const codeInitDoneRef = useRef(false);
  useEffect(() => {
    if (!ds || !s.bundle || s.codeUserTag) return;
    if (codeInitDoneRef.current) return;
    const hasBars = (c: string) => !!c && (!!ds.bars[c] || ds.mode !== 'local');
    const dayKey = s.date;
    const day = s.bundle.daily.find((d) => d.d === dayKey);
    const ordersF = s.bundle.orders.filter((o) => o.filled);
    let pick = '';
    if (day && day.pos.length > 0) {
      const sorted = [...day.pos].sort((x, y2) => (y2.mv ?? (y2.px ?? 0) * y2.q) - (x.mv ?? (x.px ?? 0) * x.q));
      // 并发预加载：等当前复盘日全部持仓 ETF 的行情就绪后，再按市值最大选默认标的（避免先到先得）
      const allReady = sorted.every((p) => hasBars(p.c));
      if (allReady) pick = sorted[0].c;
      if (!pick) return; // 等待行情就绪（尚未完成初始标的确定，下次依赖变化时再评估）
    } else {
      pick = ordersF.filter((o) => o.exec_date === dayKey).map((o) => o.code).find(hasBars) || '';
      if (!pick) pick = [...ordersF].reverse().map((o) => o.code).find(hasBars) || '';
      if (!pick) pick = hasBars('510300') ? '510300' : '';
      if (!pick) pick = Object.keys(ds.bars).find((c) => ds.bars[c]) || '';
    }
    if (!pick) return; // 仍无可用标的：等待行情加载完成
    if (pick !== s.code) dispatch({ type: 'init_code', code: pick, mode: 'force' });
    codeInitDoneRef.current = true;
  }, [ds, s.bundle, s.code, s.codeUserTag, s.date, s.selectionVersion, dispatch]);
  // 预加载全部 K 线（local 模式 15 个文件，体积小；用于所有标的的回合 MAE/MFE 与日线映射）
  // 预加载同窗口另一引擎 E1/E2 对比数据
  useEffect(() => {
    if (!ds || !bundle || s.runId === null) return;
    const rs = bundle.summary.run as any;
    const other = ds.meta.runs.find((r: any) => r.window === rs.window && r.engine_code !== rs.engine_code && (!r.strategy_id || !rs.strategy_id || r.strategy_id === rs.strategy_id));
    if (other && !ds.bundles[other.run_id]) loadRun(other.run_id);
  }, [ds, bundle, s.runId, loadRun]);

  const runIds = ds?.meta.runs || [];
  const run = bundle?.summary.run;
  // 对比运行（E1/E2 同窗口另一引擎；多策略仅口径一致时叠加）— 记忆化，盲盘下恒为空数组
  const compareRuns = useMemo(() => {
    const arr: { id: string; name: string; daily: DailyRow[]; color: string; capital: number }[] = [];
    if (!ds || !run || blindView) return arr;
    const rs = run as any;
    const other = runIds.find((r: any) => r.window === run.window && r.engine_code !== run.engine_code && (!r.strategy_id || !rs.strategy_id || r.strategy_id === rs.strategy_id));
    if (other && ds.bundles[other.run_id] && overlay.e1e2) {
      const ob = ds.bundles[other.run_id];
      const isE1 = other.engine_code === 'E1_59_4a' || other.engine_code === 'E1_demo';
      arr.push({ id: other.run_id, name: `${isE1 ? 'E1 对照' : 'E2 洁净'}（同区间）`, daily: ob.daily, color: isE1 ? '#6f9cf5' : '#f2c14e', capital: other.capital });
    }
    if (overlay.cross && ds.comparison) arr.push({ id: 'CROSS', name: '多策略', daily: [], color: '#fff', capital: run.capital });
    return arr;
  }, [ds, run, runIds, overlay.e1e2, overlay.cross, blindView]);

  // 成交量副图高度
  useEffect(() => { const f = () => { const h = window.innerHeight; setWinH(h); setKHeight(Math.max(420, Math.min(560, h - 230))); }; f(); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f); }, []);
  // R12：收益/回撤全屏时 Esc 退出
  useEffect(() => {
    if (!perfFull) return;
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setPerfFull(false); };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [perfFull]);

  // 盲盘：统一数据可见截止日（所有账户指标、图表、订单、回合、前瞻收益均从截断后的序列计算）
  const effectiveDate = blindMaxDate && s.date > blindMaxDate ? blindMaxDate : s.date;
  const dateIdx = Math.max(0, dates.indexOf(effectiveDate));
  const blindMaxIdx = blindMaxDate ? dates.indexOf(blindMaxDate) : null;
  const blindOrders = orders;
  const blindRounds = rounds;

  const bf = ds?.bars?.[s.code] || null;
  const intraday = s.tf === '30m' || s.tf === '5m' ? ds?.intraday[`${s.code}|${s.tf}`] || null : null;
  const intradayState = s.tf === '30m' || s.tf === '5m' ? (intraday ? null : (ds?.intradayMissing[`${s.code}|${s.tf}`] ?? 'loading')) : null;
  useEffect(() => { if (ds && (s.tf === '30m' || s.tf === '5m')) loadIntraday(s.code, s.tf); }, [ds, s.code, s.tf, loadIntraday]);

  const kModel: KLineModel | null = useMemo(() => {
    if (!bf) return null;
    const base = buildKline(bf, s.tf, s.adjust, blindOrders, dates, intraday, blindMaxDate, blindRounds);
    // 回合归属与高亮（日/周/月 & 分钟同一执行日）
    const roundBySeq = new Map<number, Round>();
    for (const r of blindRounds) for (const seq of r.orders) roundBySeq.set(seq, r);
    for (const m of base.markers) if (m.order) { const r = roundBySeq.get(m.order.seq) || null; m.round = r; }
    return base;
  }, [bf, s.tf, s.adjust, blindOrders, blindRounds, intraday, blindMaxDate, dates]);
  useEffect(() => { if (kModel) { setSelPop(false); setResetSeq(0); } }, [s.code, s.tf, s.adjust]);

  // 当前 ETF 当日涨跌（边框颜色）
  const borderColor: 'up' | 'down' | 'flat' = useMemo(() => {
    if (!kModel || !kModel.bars.length) return 'flat';
    const bi = accountDateToBarIndex(kModel.bars, effectiveDate, s.tf);
    const b = bi !== null ? kModel.bars[bi] : null; if (!b) return 'flat';
    const pi = bi! > 0 ? kModel.bars[bi! - 1] : null; const prev = pi ? pi.c : b.o;
    return b.c > prev ? 'up' : b.c < prev ? 'down' : 'flat';
  }, [kModel, effectiveDate, s.tf]);

  const codeList = useMemo(() => {
    const map = new Map<string, { code: string; name: string; group: string }>();
    for (const [c, b] of Object.entries(ds?.bars || {})) map.set(c, { code: c, name: b.name, group: b.group });
    return [...map.values()];
  }, [ds, ds ? Object.keys(ds.bars).length : 0]);
  useEffect(() => { for (const [c, b] of Object.entries(ds?.bars || {})) { (window as any).__etfNames = (window as any).__etfNames || {}; (window as any).__etfNames[c] = b.name; } }, [ds, ds ? Object.keys(ds.bars).length : 0]);

  const curDay: DailyRow | undefined = daily[dateIdx];
  const curOrdersAll = useMemo(() => orders.filter((o) => o.exec_date === effectiveDate), [orders, effectiveDate]);
  const curOrders = useMemo(() => (blindOrders === orders ? curOrdersAll : curOrdersAll), [curOrdersAll, blindOrders]);
  const selOrder: OrderRow | null = s.tradeSeq !== null ? orders.find((o) => o.seq === s.tradeSeq) || null : null;
  const selRound: Round | null = s.roundId !== null ? rounds.find((r) => r.id === s.roundId) || null : null;

  // ===== 全局选择动作 =====
  const stop = () => { setPlaying(false); if (playTimer.current) { clearInterval(playTimer.current); playTimer.current = null; } };
  const pickDate = useCallback((d: string, opts: { lock?: boolean; code?: string; tradeSeq?: number | null; roundId?: number | null } = {}) => {
    if (blindMaxRef.current && d > blindMaxRef.current) d = blindMaxRef.current;
    dispatch({ type: 'select_date', date: d, locked: opts.lock ?? true, tradeSeq: opts.tradeSeq ?? null });
    if (opts.code) dispatch({ type: 'set_code', code: opts.code, tradeSeq: opts.tradeSeq ?? null, roundId: opts.roundId ?? null });
    else if (opts.tradeSeq !== undefined) dispatch({ type: 'set_trade', seq: opts.tradeSeq, roundId: opts.roundId ?? null });
    else dispatch({ type: 'clear_trade' });
  }, [dispatch]);
  const blindMaxRef = useRef<string | null>(null); blindMaxRef.current = blindMaxDate;
  const codeRef = useRef(s.code); codeRef.current = s.code;
  const tfRef = useRef(s.tf); tfRef.current = s.tf;

  // 悬停（K → 账户；账户 → K）
  const onHoverBar = useCallback((d: string | null) => {
    if (d === null) { if (!selectedRef.current.locked) { /* 未锁定则回到选中 */ } dispatch({ type: 'hover', date: null }); return; }
    if (d > (blindMaxRef.current || '9999')) return;
    dispatch({ type: 'hover', date: d });
  }, [dispatch]);
  const hoverDate = s.hoverDate;
  // 账户图悬停 → K 线定位：换算为全局日期（若 K 线周期不含该日期，则定位最近 ≤ 该日的 bar，通过 hoverDate 驱动）
  const onHoverIdx = useCallback((i: number | null) => { setHoverIdx(i); dispatch({ type: 'hover', date: i === null ? null : dates[i] || null }); }, [dates, dispatch]);
  const onPickIdx = useCallback((i: number) => { stop(); pickDate(dates[i]); dispatch({ type: 'nav_to_kline' }); }, [dates, pickDate]);

  // 将账户 hover 日期同步为 K 线十字光标（定位到对应 bar）
  useEffect(() => {
    const c = (window as any).__klineChart;
    void c;
  }, [hoverDate]);

  // 放回 K 线：账户 hover 时驱动 K 线 focus（内部通过 chart action）
  const kFocusOnHover = hoverIdx;
  void kFocusOnHover;

  // K 线点击 → 锁定 / 再次点击解锁
  const onPickBar = useCallback((d: string, idx: number) => {
    stop();
    if (idx === idxRef.current && selectedRef.current.locked && tfRef.current !== '30m' && tfRef.current !== '5m' && selectedRef.current.date === d) {
      dispatch({ type: 'select_date', date: d, locked: false });
    } else { pickDate(d, { lock: true }); }
  }, [dispatch, pickDate]);
  const idxRef = useRef(-1); idxRef.current = kModel ? (accountDateToBarIndex(kModel.bars, effectiveDate, s.tf) ?? -1) : -1;

  // 交易点击 → 切换 ETF、执行日期并定位 K 线
  const selectTrade = useCallback((o: OrderRow | null, goKline = false) => {
    if (!o) { dispatch({ type: 'clear_trade' }); return; }
    stop(); setTradeDetailOpen(true);
    const targetDate = o.exec_date <= (blindMaxRef.current || '9999') ? o.exec_date : (blindMaxRef.current || o.exec_date);
    dispatch({ type: 'select_date', date: targetDate, locked: true, tradeSeq: o.seq });
    dispatch({ type: 'set_code', code: o.code, tradeSeq: o.seq, roundId: o.round_id ?? null });
    dispatch({ type: 'set_trade', seq: o.seq, roundId: o.round_id ?? null });
    if (goKline) setBottomTab('today');
  }, [dispatch]);

  // 交易日导航 & 交易导航
  const stepDay = (delta: number) => { stop(); const ni = Math.max(0, Math.min(dates.length - 1, dateIdx + delta)); pickDate(dates[ni]); dispatch({ type: 'nav_to_kline' }); };
  const stepTrade = (delta: number) => {
    const list = blindOrders.filter((o) => o.filled);
    if (!list.length) return;
    let i = selOrder ? list.findIndex((o) => o.seq === selOrder.seq) : -1;
    i = Math.max(0, Math.min(list.length - 1, i + delta));
    selectTrade(list[i], true);
  };

  // 键盘：←→ 逐日（非输入框焦点）；空格播放/暂停；[ ] 上一笔/下一笔
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement; if (t && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
      if (e.key === ' ') { e.preventDefault(); togglePlay(); }
      else if (e.key === '[') { stepTrade(-1); } else if (e.key === ']') { stepTrade(1); }
    };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey);
  });

  // 回放
  const togglePlay = () => {
    if (playing) { stop(); return; }
    if (dateIdx >= dates.length - 1) { dispatch({ type: 'select_date', date: dates[0], locked: true }); }
    setPlaying(true);
    const iv = Math.max(30, Math.round(220 / speed));
    playTimer.current = setInterval(() => {
      const cur = selectedRef.current.dateIdx;
      if (cur >= dates.length - 1) { stop(); return; }
      const nextIdx = cur + 1; const d = daily[nextIdx]; const dPrev = daily[cur];
      if (pauseMode === 'trade') {
        const has = blindOrders.some((o) => o.exec_date === d.d && o.filled);
        if (!has) { dispatch({ type: 'select_date', date: d.d, locked: true }); return; }
        stop(); dispatch({ type: 'select_date', date: d.d, locked: true }); return;
      }
      if (pauseMode === 'loss') {
        const big = d.pnl < -0.015 * dPrev.eq || d.dd < -0.05 || (d.dd < dPrev.dd - 0.015);
        if (!big) { dispatch({ type: 'select_date', date: d.d, locked: true }); return; }
        stop(); dispatch({ type: 'select_date', date: d.d, locked: true }); return;
      }
      dispatch({ type: 'select_date', date: d.d, locked: true });
    }, iv);
  };
  useEffect(() => () => { if (playTimer.current) clearInterval(playTimer.current); }, []);
  useEffect(() => { if (playing) { stop(); togglePlay(); } }, [speed]); // eslint-disable-line

  // 标的切换（保留当前复盘日期；不替换日期或标的）
  const pickCode = (code: string) => { userPickedRef.current = true; if (ds && !ds.bars[code]) loadBars(code); dispatch({ type: 'set_code', code, userPicked: true, tradeSeq: null, roundId: null }); setSelPop(false); setSearch(''); };
  const searchList = useMemo(() => {
    const curPos = curDay?.pos.map((p) => p.c) || [];
    const todayCodes = Array.from(new Set(curOrdersAll.filter((o) => o.filled).map((o) => o.code)));
    const traded = new Set(orders.map((o) => o.code));
    const q = search.trim().toLowerCase();
    const match = (x: { code: string; name: string }) => !q || x.code.includes(q) || x.name.toLowerCase().includes(q);
    return {
      curPos: codeList.filter((x) => curPos.includes(x.code)).filter(match),
      today: codeList.filter((x) => todayCodes.includes(x.code) && !curPos.includes(x.code)).filter(match),
      traded: codeList.filter((x) => traded.has(x.code) && !curPos.includes(x.code) && !todayCodes.includes(x.code)).filter(match),
      all: codeList.filter(match),
    };
  }, [codeList, curDay, curOrdersAll, orders, search]);

  // 最大回撤定位
  const episodesVisible = blindCore ? blindCore.drawdowns : (summary?.drawdowns || []);
  const episodes = episodesVisible;
  const maxEp = episodes[0];
  const highlightEp: Episode | null = epSel !== null ? episodes.find((e) => e.rank === epSel) || maxEp : maxEp;
  const locateMdd = (ep: Episode) => {
    stop(); setEpSel(ep.rank); setBottomTab('today');
    let target = ep.trough_date; if (blindMaxDate && target > blindMaxDate) target = blindMaxDate;
    dispatch({ type: 'select_date', date: target, locked: true });
    dispatch({ type: 'nav_to_kline' });
  };
  useEffect(() => {
    // URL ?mdd=1：定位最大回撤谷底（来自其它页面的“定位最大回撤”）
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    if (q.get('mdd') === '1' && maxEp && dates.length) { locateMdd(maxEp); go('overview'); }
  }, [maxEp?.rank, dates.length]);

  // 月度热力图点击 → 进入该月复盘（月末交易日）
  const enterMonth = (endDate: string, ym?: string) => {
    stop(); setBottomTab('heat');
    const d = endDate > (blindMaxDate || '9999') ? (blindMaxDate || endDate) : endDate;
    pickDate(d); dispatch({ type: 'nav_to_kline' });
    if (ym) {
      // 月份 → 行情区间：在默认视窗基础上向前追溯到该月首个交易日（K 线显示区间独立于回测起算口径）
      const mm = dates.filter((x) => x.startsWith(ym)); const last = mm.length ? mm[mm.length - 1] : d;
      const li = dates.indexOf(last); const cnt = Math.max(20, Math.min(250, li + 1));
      setViewRange(cnt <= 30 ? '30' : cnt <= 60 ? '60' : cnt <= 120 ? '120' : '250'); setResetSeq((x) => x + 1);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // 默认 K 线初始根数
  const initialBars = useMemo(() => (s.tf === '5m' ? 96 : s.tf === '30m' ? 80 : s.tf === 'month' ? 36 : s.tf === 'week' ? 80 : viewRange === '30' ? 30 : viewRange === '60' ? 60 : viewRange === '120' ? 120 : 250), [s.tf, viewRange]);

  // 拖拽调整左右比例
  const onSplitDown = (e: React.MouseEvent) => {
    e.preventDefault(); const box = (e.currentTarget as HTMLElement).parentElement!; const rect = box.getBoundingClientRect();
    const mv = (ev: MouseEvent) => { const r = ((ev.clientX - rect.left) / rect.width) * 100; setRatio(Math.max(48, Math.min(75, r))); };
    const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
  };

  // 加载错误 / 空
  if (s.error) return <div className="page"><div className="panel pad"><h2>加载失败</h2><p className="note">{s.error}</p></div></div>;
  if (!ds || !bundle || !summary || !run || !model || (s.pendingRun && s.pendingRun === s.runId)) {
    if (RunPanelComp && ds) {
      return (
        <div className="page" data-testid="page-overview">
          <RunPanelComp />
          <div className="panel pad"><div className="empty-state" data-testid="overview-empty">{s.loading || (ds.meta.runs.length ? '正在加载运行快照…' : '尚无运行记录：请在上方「新建回测 / 策略运行台」选择内置预设点击「运行回测」，或拖入受信任的 .py 策略。')}</div></div>
        </div>
      );
    }
    return <div className="page"><div className="panel pad"><div className="empty-state">{s.loading || '正在加载运行快照…'}</div></div></div>;
  }
  const docTabId = resolveDocTabId((run as any).strategy_id || run.strategy_name);
  // R10：演示版新增 S1/S3A/S3D 合成运行后，engine 分段按钮对非 E1/E2 演示运行显示策略名（本地 E1/E2 文案不变）
  const engineBtnLabel = (r: typeof runIds[number]) => {
    if (r.engine_code === 'E2_clean') return 'E2 洁净重建';
    if (r.engine_code === 'E1_59_4a' || r.engine_code === 'E1_demo') return 'E1 原数据 4a';
    const d = resolveStrategyDoc((r as any).strategy_id || r.strategy_name);
    return d && d.kind === 'strategy' ? d.title.replace(' · ', ' ') : (r.strategy_name || r.engine_code);
  };

  const baseH = summary.headline;
  const bm = blindCore ? blindCore.metrics : null;
  const h = bm ? { ...baseH, final_equity: bm.final_equity, total_return: bm.total_return, cagr: bm.cagr, mdd: bm.mdd, sharpe: bm.sharpe, mdd_trough_date: bm.mdd_trough_date, mdd_peak_date: bm.mdd_peak_date, mdd_recovered: bm.mdd_recovered, mdd_recovery_date: bm.mdd_recovery_date, mdd_amount: bm.mdd_amount, vol: bm.vol, calmar: bm.calmar } : baseH;
  const tg = { ...summary.target };
  if (bm) { tg.cagr_gap_pp = (bm.cagr - summary.target.cagr_target) * 100; tg.mdd_excess_pp = (Math.abs(bm.mdd) - summary.target.mdd_target) * 100; tg.calmar_gap = bm.calmar !== null ? bm.calmar - summary.target.calmar_target : null; tg.joint_met = bm.cagr >= summary.target.cagr_target && Math.abs(bm.mdd) <= summary.target.mdd_target; }
  const monthlyVisible = blindCore ? blindCore.monthly : summary.monthly;
  const yearlyVisible = blindCore ? blindCore.yearly : summary.yearly;
  const yearsVisible = Array.from(new Set(monthlyVisible.map((m) => m.year))).sort();
  const f11 = nextFiling(orders, selOrder);
  const groupOf = (c: string) => (ds.meta.etf_groups || {})[c] || ds.bars[c]?.group || '';
  const posNames: Record<string, string> = {}; for (const [c, b] of Object.entries(ds.bars)) posNames[c] = b.name;
  // 基准（仅口径匹配时显示在账户图）
  const benchSeries = summary.benchmark?.matched && summary.benchmark.benchmark_series ? summary.benchmark.benchmark_series : null;
  // 月度热力图
  const monthly = monthlyVisible; const years = yearsVisible;
  const selMonth = effectiveDate.slice(0, 7);
  const selEquity = curDay?.eq ?? 0; const curView = h; // 全段统计始终为全段
  const dayPnlPct = curDay && dateIdx > 0 ? curDay.eq / daily[dateIdx - 1].eq - 1 : curDay ? curDay.eq / run.capital - 1 : 0;
  const selMonthRet = monthly.find((m) => m.year === +selMonth.slice(0, 4) && m.month === +selMonth.slice(5, 7))?.ret;
  const yearEnd = dates.length ? dates[dates.length - 1].slice(0, 4) : '';
  const blindHasFuture = blindMaxDate && blindMaxDate < (dates[dates.length - 1] || '');
  // R12：缩放联动 key（同一运行/同一日期序列同一视窗；切换运行或盲盘截断后重置为完整区间）+ 全屏高度
  const perfZoomKey = `${run.run_id}|${dates.length}|${blindView ? blindMaxDate : ''}`;
  const zin = zoomInfo && zoomInfo.n === dates.length ? zoomInfo : { s: 0, e: Math.max(0, dates.length - 1), n: dates.length };
  const perfHFs = Math.max(320, Math.round((winH - 190) * 0.66));
  const ddHFs = Math.max(150, Math.round((winH - 190) * 0.34));

  return (
    <div className="page" data-testid="page-overview">
      {RunPanelComp && <RunPanelComp />}
      {mode === 'demo' && <div className="alert-strip demo">合成演示数据：本页面所有行情、交易与账户结果均为程序生成的示例，不是真实回测业绩。</div>}
      {mode === 'import' && <div className="alert-strip info">本地导入模式：数据仅在浏览器内存中解析，不上传；刷新页面后需重新导入。</div>}
      {/* 策略选择 / 版本 / 区间 / 核验状态 */}
      <div className="configbar" data-testid="configbar">
        <div className="row" style={{ gap: 8 }}>
          <h1 style={{ fontSize: 17, fontWeight: 650 }}>{run.strategy_name}</h1>
          <span className="tag gold">{run.strategy_version}</span>
          <span className="tag">{run.execution.split('（')[0]}</span>
          <span className="tag warn" title={run.audit_status}>{run.audit_status}</span>
          <button className="ghost tiny doc-btn" onClick={() => setDocOpen(true)} data-testid="strategy-doc-btn" title="查看项目与策略结构化说明书（自动定位当前策略）">ⓘ 策略说明</button>
        </div>
        {mode !== 'desktop' && (<>
        <span className="lbl hide-sm">执行口径</span>
        <div className="seg" data-testid="engine-seg">
          {runIds.filter((r) => r.window === run.window).map((r) => (
            <button key={r.run_id} className={r.run_id === s.runId ? 'on' : ''} data-testid={`engine-${r.engine_code}`} onClick={() => { stop(); const bk = ds!.bundles[r.run_id]; if (bk) dispatch({ type: 'set_run', runId: r.run_id, keepDate: true, bundle: bk }); else { loadRun(r.run_id); dispatch({ type: 'select_run', runId: r.run_id }); } }} title={r.engine_label + ' · ' + r.engine_status}>{engineBtnLabel(r)}</button>
          ))}
        </div>
        <span className="lbl hide-sm">起算</span>
        <div className="seg" data-testid="window-seg">
          {runIds.filter((r) => r.engine_code === run.engine_code).map((r) => (
            <button key={r.run_id} className={r.run_id === s.runId ? 'on' : ''} data-testid={`window-${r.window}`} onClick={() => { stop(); const bk = ds!.bundles[r.run_id]; if (bk) dispatch({ type: 'set_run', runId: r.run_id, keepDate: true, bundle: bk }); else { loadRun(r.run_id); dispatch({ type: 'select_run', runId: r.run_id }); } }}>{r.start} 起 · {r.window === 'primary_2022_2026' ? '主段' : '长周期'}</button>
          ))}
        </div>
        </>)}
        <span className="tag">{run.start} → {blindView ? blindMaxDate : run.end}</span>
        <span className="tag dim">{run.run_mode_label}</span>
        <span className="tag dim hide-sm">佣金 ¥{(run.cost_model?.commission_per_fill ?? 0.3).toFixed(2)}/笔 · 单边滑点 {((run.cost_model?.slippage_one_way ?? 0.001) * 100).toFixed(2)}%</span>
        <span className="sp" />
        {mode === 'desktop' ? (
          <span className={cls('tag', run.ledger_passed ? 'ok' : 'warn')} style={{ cursor: 'pointer' }} onClick={() => go('audit')} data-testid="verification-badge" title="点击查看数据核验与独立账本详情">桌面数据：{run.data_quality === 'synthetic' ? '内置合成示例' : run.data_quality === 'csv_imported' ? '离线导入' : run.data_quality === 'public_dual_verified' ? '公开双源一致' : run.data_quality === 'public_conflict_isolated' ? '公开源 · 冲突日隔离' : '公开源 · 单源待验'} · 独立账本{run.ledger_passed ? '通过' : '待核'}</span>
        ) : (
          <span className={cls('tag', ds.meta.audit?.market?.dual_source_passed ? 'ok' : 'warn')} style={{ cursor: 'pointer' }} onClick={() => go('audit')} data-testid="verification-badge" title="点击查看数据核验详情">{ds.meta.audit?.market?.dual_source_passed ? '行情双源通过' : `行情局部核验：重叠 ${ds.meta.audit?.market?.overlap_security_days ?? '—'} / 补齐 ${ds.meta.audit?.market?.patched_security_days ?? '—'} 待核`}</span>
        )}
      </div>

      {/* 指标条 */}
      <div className="metric-strip" data-testid="metric-strip">
        <div className="metric-cell span2" data-testid="m-final"><div className="k">账户权益（期末）· 本金 ¥{fmtInt(run.capital)}</div><div className="v" data-testid="v-final">{fmtMoney(h.final_equity)}</div><div className="s">累计收益 <span className={pnlClass(h.total_return)}>{fmtPct(h.total_return)}</span></div></div>
        <div className="metric-cell" data-testid="m-cagr"><div className="k">费后复合年化</div><div className="v gold" data-testid="v-cagr">{fmtPct(h.cagr)}</div><div className="s">目标 30% · <span className={tg.cagr_gap_pp >= 0 ? 'up' : 'down'}>{tg.cagr_gap_pp >= 0 ? '达成 ' : '缺 '}{Math.abs(tg.cagr_gap_pp).toFixed(2)} pp</span></div></div>
        <div className="metric-cell click" data-testid="m-mdd" onClick={() => { if (maxEp) locateMdd(maxEp); }} title="点击定位最大回撤谷底，并标出峰、谷与修复位置"><div className="k">最大回撤 <span className="mut">↘定位</span></div><div className="v down" data-testid="v-mdd">{fmtPct(h.mdd, 2, false)}</div><div className="s">参考线 20% · <span className={tg.mdd_excess_pp > 0 ? 'up' : 'down'}>超 {tg.mdd_excess_pp.toFixed(2)} pp</span> · 谷 {h.mdd_trough_date}</div></div>
        <div className="metric-cell"><div className="k">夏普比率</div><div className="v" data-testid="v-sharpe">{fmtNum(h.sharpe, 2)}</div><div className="s">年化波动 {fmtPct(h.vol, 2, false)}</div></div>
        <div className="metric-cell"><div className="k">卡玛比率</div><div className="v">{fmtNum(h.calmar, 2)}</div><div className="s">目标 1.50 · 差额 {tg.calmar_gap !== null ? (tg.calmar_gap >= 0 ? '+' : '') + tg.calmar_gap.toFixed(2) : '缺数据'}</div></div>
        <div className="metric-cell"><div className="k">已平仓胜率</div><div className="v" data-testid="v-winrate">{fmtPct(h.win_rate, 1, false)}</div><div className="s">{h.n_closed} 笔平仓 · {h.n_filled} 笔成交</div></div>
        <div className="metric-cell"><div className="k">平均仓位</div><div className="v">{fmtPct(h.avg_position, 1, false)}</div><div className="s">最高 {fmtPct(h.max_position, 1, false)} · 空仓 {h.flat_days} 日</div></div>
        <div className="metric-cell" data-testid="m-seldate"><div className="k">所选日期 · {s.locked ? '已锁定' : '悬停预览'} {effectiveDate}</div><div className="v" data-testid="v-seldate">{fmtMoney(selEquity, 0)}</div><div className="s">当日 <span className={pnlClass(curDay?.pnl)}>{fmtPct(dayPnlPct)}</span> · 回撤 <span className="down">{fmtPct(curDay?.dd, 2, false)}</span> · 仓位 {fmtPct(curDay?.w, 1, false)}</div></div>
        <div className="metric-cell"><div className="k">全段统计</div><div className="v" style={{ fontSize: 15 }}>{(bm ? bm.n_days : run.n_days)} 日 · {(bm ? bm.start : run.start).slice(0, 4)}–{(bm ? bm.end : run.end).slice(0, 4)}</div><div className="s">交易日 {bm ? bm.n_days : run.n_days} · 自然日 {bm ? bm.span_days : (summary.metrics.find((m) => m.key === 'n_days')?.note?.match(/自然日 (\d+)/)?.[1] ?? '—')} · 未成交 {bm ? orders.filter((o) => !o.filled && (!blindView || o.exec_date <= blindMaxDate!)).length : run.n_unfilled}</div></div>
        <div className="metric-cell"><div className="k">当前视窗（月）</div><div className="v" style={{ fontSize: 15 }}>{selMonth} · <span className={pnlClass(selMonthRet)}>{fmtPct(selMonthRet)}</span></div><div className="s">年度 {effectiveDate.slice(0, 4)}：<span className={pnlClass(yearlyVisible.find((y) => String(y.year) === effectiveDate.slice(0, 4))?.ret)}>{fmtPct(yearlyVisible.find((y) => String(y.year) === effectiveDate.slice(0, 4))?.ret)}</span></div></div>
      </div>
      {blindView && <div className="alert-strip warn" data-testid="blind-banner">盲盘回放模式：所有 K 线、指标、账户净值/回撤/仓位、月度年度收益、订单、回合与前瞻表现均基于 ≤ {blindMaxDate} 的数据重新计算；该日之后的行情、成交与结果未被读取或显示。</div>}

      {/* 双图联动布局：左主区（策略收益表现 & 关联回撤合并主卡片 + 回放控制条） / 右辅区（辅助 K 线 + 交易步进 + 所选交易详情） */}
      <div className="split-main" data-testid="split-main" data-ratio={ratio}>
        {!fullscreen && (
          <section className="pane pane-left" style={{ flex: perfFull ? '1 1 100%' : `0 0 ${ratio}%` }} data-testid="left-pane" data-perf-fullscreen={perfFull ? '1' : '0'}>
            <div className={cls('panel', perfFull && 'fullscreen-panel', 'perf-dd-panel')} data-testid="perf-dd-panel" data-perf-fullscreen={perfFull ? '1' : '0'}>
              <div className="mini-head" data-testid="perf-head">
                <h2>策略收益表现 &amp; 关联回撤分析</h2>
                <div className="seg">{([['nav', '单位净值'], ['equity', '账户权益'], ['cumret', '累计收益']] as const).map(([m, l]) => <button key={m} className={perfMode === m ? 'on' : ''} data-testid={`perf-${m}`} onClick={() => setPerfMode(m)}>{l}</button>)}</div>
                <button className={cls(logScale && 'on')} onClick={() => setLogScale((v) => !v)} title="普通坐标 / 对数坐标（累计收益不适用对数）" disabled={perfMode === 'cumret'} data-testid="perf-log">对数</button>
                <span className="zoom-tools" data-testid="perf-zoom-tools" role="group" aria-label="收益与回撤图表缩放">
                  <button className="ghost" onClick={() => zoomCommand(perfZoom, 'in')} title="放大（在图表上滚轮向上也可放大）" data-testid="perf-zoom-in">＋</button>
                  <button className="ghost" onClick={() => zoomCommand(perfZoom, 'out')} title="缩小（在图表上滚轮向下也可缩小）" data-testid="perf-zoom-out">－</button>
                  <button className="ghost" onClick={() => zoomCommand(perfZoom, 'reset')} title="重置缩放：显示完整回测区间" data-testid="perf-zoom-reset">⟲ 重置</button>
                  <button className={cls('ghost', perfFull && 'on')} onClick={() => setPerfFull((v) => !v)} title="全屏查看收益与回撤（Esc 退出）" data-testid="perf-zoom-fullscreen">{perfFull ? '✕ 退出' : '⛶ 全屏'}</button>
                  <button className={cls('ghost', showMddBox && 'on')} onClick={() => setShowMddBox((v) => !v)} title="显示/隐藏最大回撤区间红框" data-testid="perf-mdd-toggle" aria-pressed={showMddBox}>回撤框</button>
                </span>
                <span className="sp" />
                <button className={cls('ghost', overlay.e1e2 && 'on')} onClick={() => setOverlay((o) => ({ ...o, e1e2: !o.e1e2 }))} title="同区间 E1/E2 对比曲线" data-testid="perf-e1e2">E1/E2</button>
                {ds.comparison && <button className={cls('ghost', overlay.cross && 'on')} onClick={() => setOverlay((o) => ({ ...o, cross: !o.cross }))} title="多策略叠加对比（口径一致才同图）" data-testid="perf-cross">多策略</button>}
                <button className={cls('ghost', overlay.bench && 'on')} onClick={() => setOverlay((o) => ({ ...o, bench: !o.bench }))} disabled={!benchSeries} title={benchSeries ? '显示 510300 基准（口径匹配）' : (summary.benchmark?.label || '基准口径未匹配，不显示')} data-testid="perf-bench">基准</button>
              </div>
              <PerfChart bundle={bundle} daily={daily} meta={bm ? { ...run, capital: run.capital } : run} mode={perfMode} compareRuns={compareRuns} benchmark={overlay.bench && !blindView ? benchSeries : null} benchmarkName={summary.benchmark?.matched && !blindView ? '基准 510300 持有' : null} crossSeries={blindView ? null : (ds.comparison?.series || null)} logScale={logScale && perfMode !== 'cumret'} height={perfFull ? perfHFs : (perfMode === 'cumret' ? 316 : 300)} selectedIdx={dateIdx} hoverIdx={hoverIdx} episodes={episodes} highlightEp={highlightEp} onHover={onHoverIdx} onPick={onPickIdx} orders={orders} round={selRound} showTrades={overlay.e1e2} blindMaxIdx={blindMaxIdx} zoom={perfZoom} zoomKey={perfZoomKey} showMddBox={showMddBox} onView={setZoomInfo} />
              {!blindView && !summary.benchmark?.matched && <div className="tiny" style={{ padding: '0 10px 6px' }} title={(summary.benchmark?.checks || []).map((c) => c.name + ': ' + (c.ok ? '✓' : '✗') + ' ' + c.detail).join(' | ')}>基准口径未完全匹配：不显示 510300 基准与超额（{(summary.benchmark?.checks || []).filter((c) => !c.ok).map((c) => c.name).join('、') || '缺数据'}）</div>}
              <div style={{ borderTop: '1px solid var(--border)' }} data-testid="dd-stack">
                <div className="mini-head" data-testid="dd-head"><h2>关联回撤分析</h2><span className="tiny">水下曲线 · 参考线 −10/−15/−20/−25% · 前十大回撤区间底色 · 红框 = 最大回撤区间（可用「回撤框」开关显隐）</span><span className="sp" /><span className="tiny mono" data-testid="perf-zoom-info" data-win-start={zin.s} data-win-end={zin.e} data-win-count={zin.e - zin.s + 1} data-win-total={dates.length} title="当前收益/回撤联动可视区间（两图 1:1 同步）">视图 {dates[zin.s] || '—'} ~ {dates[zin.e] || '—'} · {zin.e - zin.s + 1}/{dates.length} 日</span><span className="tiny">最大回撤 <b className="down mono">{fmtPct(h.mdd, 2, false)}</b> · 峰 {h.mdd_peak_date || '期初'} → 谷 {h.mdd_trough_date}{h.mdd_recovered ? ` → 修复 ${h.mdd_recovery_date}` : ' · 期末未修复'}</span></div>
                <DrawdownChart daily={daily} episodes={episodes} selectedIdx={dateIdx} highlightEp={highlightEp} height={perfFull ? ddHFs : 142} onHover={onHoverIdx} onPick={onPickIdx} blindMaxIdx={blindMaxIdx} hoverIdx={hoverIdx} zoom={perfZoom} zoomKey={perfZoomKey} showMddBox={showMddBox} />
              </div>
            </div>
            <div data-testid="playback-panel">
            {/* 回放控制 */}
            <div className="panel">
              <div className="playbar">
                <button className="primary" onClick={togglePlay} data-testid="play-btn">{playing ? '⏸ 暂停' : '▶ 回放'}</button>
                <button onClick={() => { stop(); pickDate(dates[0]); dispatch({ type: 'nav_to_kline' }); }} title="回到起点">⏮</button>
                <div className="seg" data-testid="speed-seg">{[1, 2, 5, 10].map((v) => <button key={v} className={speed === v ? 'on' : ''} onClick={() => setSpeed(v)}>{v}×</button>)}</div>
                <select value={pauseMode} onChange={(e) => setPauseMode(e.target.value as any)} data-testid="pause-mode" title="自动回放时遇到条件暂停">
                  <option value="none">连续播放</option><option value="trade">有交易时暂停</option><option value="loss">大额亏损/明显回撤时暂停</option>
                </select>
                <select value={selMonth && false ? '' : ''} onChange={(e) => { if (e.target.value) { stop(); pickDate(e.target.value); dispatch({ type: 'nav_to_kline' }); } }} aria-label="从历史日期开始回放" data-testid="play-start-select" title="从任意历史日期开始回放">
                  <option value="">从…开始</option>
                  {Array.from({ length: Math.ceil(dates.length / 60) }, (_, k) => dates[Math.min(dates.length - 1, k * 60)]).filter((d) => !blindMaxDate || d <= blindMaxDate).map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>
              <div className="playbar">
                <button onClick={() => { stop(); dispatch({ type: 'select_date', date: dates[0], locked: true }); }} title="重新开始">↺ 重新开始</button>
                <input type="range" min={0} max={Math.max(0, dates.length - 1)} value={dateIdx} onChange={(e) => { stop(); pickDate(dates[+e.target.value]); }} data-testid="timeline" aria-label="时间轴" />
                <span className="mono" data-testid="date-readout" style={{ minWidth: 128, textAlign: 'right' }}>{effectiveDate} · {dateIdx + 1}/{dates.length}</span>
              </div>
              <div className="playbar" style={{ borderTop: 0 }}>
                <button className={cls(s.blind && 'active')} onClick={() => { stop(); dispatch({ type: 'set_blind', on: !s.blind }); }} data-testid="blind-toggle" title="盲盘回放：严格隐藏选中日期之后的行情、指标、成交及账户结果">{s.blind ? '● 盲盘回放中（点此退出）' : '◐ 盲盘回放模式'}</button>
                {s.blind && <span className="tiny">上限 {blindMaxDate} · 退出前无法查看未来</span>}
                {s.blind && <button onClick={() => { dispatch({ type: 'set_blind_date', date: effectiveDate }); }} title="把当前锁定日期设为止步上限">设当前日期为盲盘终点</button>}
                <span className="sp" />
                <button className="ghost" onClick={() => setBottomTab('rounds')}>回合列表</button>
              </div>
            </div>
            </div>
          </section>
        )}
        {!fullscreen && !perfFull && <div className="split-handle" onMouseDown={onSplitDown} title="拖动调整左右比例" data-testid="split-handle" />}
        {!perfFull && (<section className="pane pane-right" style={{ flex: fullscreen ? '1 1 100%' : '1 1 0' }} data-testid="right-pane">
          <div className="panel kline-panel" style={{ position: 'relative' }}>
            <div className="kline-toolbar" data-testid="kline-toolbar">
              <div className="search-wrap">
                <button className="search-cur" onClick={() => setSelPop((v) => !v)} data-testid="code-selector"><span><b style={{ fontFamily: 'var(--mono)' }}>{bf?.code || s.code}</b> {bf?.name || '加载中…'}</span><span className="mut">▾</span></button>
                {selPop && (
                  <div className="search-pop" data-testid="code-pop">
                    <input type="search" placeholder="搜索 ETF 代码或中文名称…" value={search} onChange={(e) => setSearch(e.target.value)} autoFocus style={{ width: '100%', marginBottom: 4 }} data-testid="code-search" />
                    {searchList.curPos.length > 0 && <><div className="grp">当日持仓</div>{searchList.curPos.map((x) => <button key={x.code} className={x.code === s.code ? 'on' : ''} onClick={() => pickCode(x.code)}><span>{x.code} {x.name}</span><span className="mut tiny">{x.group}</span></button>)}</>}
                    {searchList.today.length > 0 && <><div className="grp">当日成交</div>{searchList.today.map((x) => <button key={x.code} className={x.code === s.code ? 'on' : ''} onClick={() => pickCode(x.code)}><span>{x.code} {x.name}</span><span className="mut tiny">{x.group}</span></button>)}</>}
                    {searchList.traded.length > 0 && <><div className="grp">策略历史交易过的 ETF</div>{searchList.traded.map((x) => <button key={x.code} className={x.code === s.code ? 'on' : ''} onClick={() => pickCode(x.code)}><span>{x.code} {x.name}</span><span className="mut tiny">{x.group}</span></button>)}</>}
                    {searchList.all.length > 0 && <><div className="grp">全部行情（含基准 510300 沪深300）</div>{searchList.all.map((x) => <button key={x.code} className={x.code === s.code ? 'on' : ''} onClick={() => pickCode(x.code)}><span>{x.code} {x.name}</span><span className="mut tiny">{x.group}</span></button>)}</>}
                    {codeList.length === 0 && <div className="grp">本地模式：行情按需加载；输入代码搜索。</div>}
                  </div>
                )}
              </div>
              <div className="seg" data-testid="tf-seg">
                {TF_OPTIONS.map(([tf, label]) => <button key={tf} className={cls('tfbtn', s.tf === tf && 'on')} data-testid={`tf-${tf}`} onClick={() => dispatch({ type: 'set_tf', tf })}>{label}</button>)}
              </div>
              <div className="seg" data-testid="adjust-seg" title="复权模式：原始价格 / 仅调整拆分 / 完整复权（61_ 重建总回报信号价）">
                {ADJ_OPTIONS.map(([a, label]) => <button key={a} className={s.adjust === a ? 'on' : ''} data-testid={`adj-${a}`} onClick={() => dispatch({ type: 'set_adjust', adjust: a })}>{label}</button>)}
              </div>
              <select value={sub || ''} onChange={(e) => setSub((e.target.value || null) as SubIndicator)} aria-label="副图指标" data-testid="sub-select" title="技术指标仅用于可视化研究，不能改变原策略交易逻辑">
                {SUBS.map((x) => <option key={x} value={x}>{INDICATOR_DEFS.find((d) => d.id === x)!.name}</option>)}
                <option value="">无副图</option>
              </select>
              <span className="sp" />
              <select value={viewRange} onChange={(e) => { setViewRange(e.target.value); dispatch({ type: 'set_view', viewDays: +e.target.value }); setResetSeq((x) => x + 1); }} aria-label="默认视图根数" title="仅调整 K 线显示区间，不改变账户回测起算日期" data-testid="view-range">
                <option value="30">30 根</option><option value="60">60 根</option><option value="120">120 根</option><option value="250">250 根</option>
              </select>
              <div className="row" style={{ gap: 2 }}>
                <input type="text" placeholder="日期定位 YYYY-MM-DD" value={jumpDate} onChange={(e) => setJumpDate(e.target.value)} style={{ width: 118 }} onKeyDown={(e) => { if (e.key === 'Enter' && /^\d{4}-\d{2}-\d{2}$/.test(jumpDate)) { const nb = kModel ? nearestBar(kModel.bars, jumpDate) : null; if (nb) { pickDate(nb.date); dispatch({ type: 'nav_to_kline' }); setJumpDate(''); } } }} data-testid="date-jump" title="输入日期回车：定位到该日期或之前最近的 K 线" />
                <button className="ghost" onClick={() => setResetSeq((x) => x + 1)} title="恢复默认视图" data-testid="reset-view">⟲</button>
                <button className="ghost" onClick={() => setZoomSeq((x) => x + 1)} title="显示全部历史 K 线" data-testid="zoom-all">⤢</button>
                <button className={cls('ghost', fullscreen && 'on')} onClick={() => setFullscreen((v) => !v)} title="放大 / 全屏" data-testid="kline-fullscreen">{fullscreen ? '✕ 退出' : '⛶ 全屏'}</button>
              </div>
            </div>
            <div className="kline-toolbar" style={{ paddingTop: 2, paddingBottom: 4 }}>
              <span className="tiny">交易标记</span>
              {[['buy', 'B买 首建'], ['add', 'A加 金'], ['sell', 'S卖 绿'], ['reduce', 'R减 蓝'], ['blocked', 'X拒 空心'], ['signal', '信号 紫虚线']].map(([k, l]) => <button key={k} className={cls(showMarkers[k] !== false && 'on')} style={{ padding: '1px 7px', fontSize: 11 }} onClick={() => setShowMarkers((m) => ({ ...m, [k]: !(m[k] !== false) }))}>{l}</button>)}
              <span className="sp" />
              <span className="tiny" data-testid="adjust-note">{kModel?.adjustNote || (bf ? '' : '')}</span>
            </div>
            {!bf && (!ds?.intradayMissing[`__bars__|${s.code}`] || ds.intradayMissing[`__bars__|${s.code}`] === 'loading') && s.tf !== '30m' && s.tf !== '5m' && (() => { if (!ds || ds.bars[s.code]) return null; loadBars(s.code); return null; })()}
            {!bf && ds?.intradayMissing[`__bars__|${s.code}`] && ds.intradayMissing[`__bars__|${s.code}`] !== 'loading' && s.tf !== '30m' && s.tf !== '5m' ? (
              <div className="missing-box" style={{ height: kHeight }} data-testid="bars-error"><div style={{ fontSize: 14, color: 'var(--text2)' }}>⚠️ {s.code} 行情加载失败</div><div className="note">{ds.intradayMissing[`__bars__|${s.code}`]}</div><button onClick={() => loadBars(s.code, true)} data-testid="bars-retry">重试</button></div>
            ) : kModel && !((s.tf === '30m' || s.tf === '5m') && !intraday && intradayState && intradayState !== 'loading') ? <KLineChart model={kModel} bf={bf!} height={fullscreen ? window.innerHeight - 110 : kHeight} borderColor={borderColor} showMa={showMa} onToggleMa={(n) => setShowMa((m) => ({ ...m, [n]: !m[n] }))} sub={sub} onSub={(x) => setSub((x || 'VOL') as SubIndicator)} showMarkers={showMarkers} adjust={s.adjust} selectedDate={effectiveDate} tf={s.tf} locked={s.locked} tradeSeq={s.tradeSeq} roundId={s.roundId} rounds={blindRounds} onHoverBar={onHoverBar} onPickBar={onPickBar} onSelectTrade={(o) => selectTrade(o, true)} onPickRound={() => {}} focusSeq={s.focusSeq} resetSeq={resetSeq} zoomSeq={zoomSeq} initialBars={initialBars} benchBars={s.adjust !== 'raw' && s.adjust !== 'split' ? ds.bars['510300']?.bars.map((b) => ({ d: b.d, c: b.c })) : ds.bars['510300']?.bars.map((b) => ({ d: b.d, c: b.c }))} blind={s.blind} blindDate={blindDate} hoverDate={hoverDate} isFullscreen={fullscreen} onToggleFullscreen={() => setFullscreen((v) => !v)} strategyLabel={`${run.strategy_name} ${run.strategy_version}`.trim()} />
              : intradayState && intradayState !== 'loading' ? (
                <div className="missing-box" style={{ height: kHeight }} data-testid="intraday-missing">
                  <div style={{ fontSize: 14, color: 'var(--text2)' }}>⚠️ 该标的缺少 {tfLabel(s.tf)} 分钟行情</div>
                  <div className="note">{s.code} {bf?.name || ''} · 复盘日期 {effectiveDate}<br />{intradayState}。<br />{ds?.mode === 'desktop' ? '桌面直跑版未接入分钟行情：仅提供日线，不使用日线模拟分钟线，不伪造分钟成交时刻。' : ds?.mode && ds.mode !== 'local' ? `当前为${ds.mode === 'demo' ? '合成演示' : '本地导入'}模式：数据包未包含分钟行情，不请求本地 /api，也不使用日线模拟分钟线。` : '分钟线仅来自 61_ 隔离目录的最近区间（30m 约 2026-01-15 起，5m 约 2026-10 起）；更早日期无分钟数据，不使用日线模拟分钟线。'}</div>
                  <div className="row"><button onClick={() => dispatch({ type: 'set_tf', tf: 'day' })}>返回日K</button><button onClick={() => { const ib = ds.intradayVerification?.items.find((x) => x.code === s.code && x.tf === s.tf); if (ib?.end) { const nd = ib.end.slice(0, 10); pickDate(nd > (blindMaxDate || '9999') ? blindMaxDate! : nd); dispatch({ type: 'nav_to_kline' }); } }} disabled={s.blind}>定位到分钟数据覆盖区间（最新日）</button></div>
                </div>
              ) : <div className="empty-state" style={{ height: kHeight }}>行情加载中…</div>}
            {kModel && (s.tf === '30m' || s.tf === '5m') && <div className="alert-strip info" style={{ margin: '6px 8px 0' }} data-testid="intraday-note">分钟 K 线（{intraday?.source?.split('/').pop()}）· 账户数据为 <b>当日收盘快照</b>（按该分钟 K 线所属交易日联动），不伪造分钟级账户权益。分钟图上的买卖标记为<b>日线执行日汇总，无精确分钟成交时刻</b>。分钟线为同源聚合校验（非独立双源）。</div>}
            {kModel && s.adjust !== 'raw' && <div className="tiny" style={{ padding: '4px 10px 8px' }}>{kModel.adjustNote} · 交易标记按当前复权模式对应显示位置，原始成交价与原始份额见悬停详情；信号价（复权）与原始价分离。</div>}
            {fullscreen && <div style={{ position: 'absolute', top: -34, left: 0 }}><button className="primary" onClick={() => setFullscreen(false)}>退出全屏</button></div>}
          </div>
          {/* 交易日导航 */}
          <div className="panel" style={{ padding: '6px 10px' }}>
            <div className="row wrap" data-testid="tradenav">
              <button onClick={() => stepTrade(-1)} data-testid="prev-trade" title="上一笔成交 [">⇤ 上一笔交易</button>
              <button onClick={() => stepTrade(1)} data-testid="next-trade" title="下一笔成交 ]">下一笔交易 ⇥</button>
              <span className="tiny">{selOrder ? `第 ${orders.filter((o) => o.filled).findIndex((o) => o.seq === selOrder.seq) + 1} / ${orders.filter((o) => o.filled).length} 笔` : '未选中交易'}</span>
              <span className="mut">|</span>
              <button onClick={() => stepDay(-1)} data-testid="prev-day" title="上一交易日（K线获得焦点时 ←）">‹ 上一交易日</button>
              <button onClick={() => stepDay(1)} data-testid="next-day" title="下一交易日（K线获得焦点时 →）">下一交易日 ›</button>
              {selOrder && <button onClick={() => selectTrade(selOrder, true)} className="ghost" data-testid="focus-trade">◎ 定位所选交易 K 线</button>}
              <span className="sp" />
              <span className="tiny hide-sm">快捷键：<span className="kbd">←</span><span className="kbd">→</span> 逐根/逐日 · <span className="kbd">[</span><span className="kbd">]</span> 上/下一笔 · <span className="kbd">空格</span> 播放</span>
            </div>
          </div>
          {/* 所选交易详情（图下） */}
          {selOrder && tradeDetailOpen && <TradeDetailCard o={selOrder} round={selRound} strategyLabel={`${run.strategy_name} ${run.strategy_version}`} onClose={() => { setTradeDetailOpen(false); }} onReopen={() => setTradeDetailOpen(true)} />}
          {!selOrder && <div className="tiny" style={{ padding: '0 4px' }}>提示：右侧为真实 ETF K 线与策略买卖点（B 首买 / A 加仓 / S 卖出 / X 拒单 / 紫色虚线=信号日）；左侧主卡片为策略收益表现与关联回撤（同一面板上下紧贴、共享日期轴，含前十大回撤底色与 −20% 参考线）。两侧双向联动：悬停 K 线联动左侧收益/回撤，悬停或点击左侧图表锁定全局日期，再次点击同一根 K 线解锁。</div>}
          {selRound && selRound.mae !== null && (
            <div className="panel pad" data-testid="round-summary">
              <div className="row wrap"><h3>回合 #{selRound.id + 1} · {selRound.code} {selRound.name}</h3><span className="tag">{selRound.open ? '未平仓' : selRound.win ? '盈利回合' : '亏损回合'}</span><span className="mut tiny">{selRound.start_date} → {selRound.end_date || '持仓中'} · {selRound.orders.length} 笔订单</span></div>
              <div className="row wrap" style={{ marginTop: 6, gap: '4px 16px', fontSize: 12 }}>
                <span>已实现 <b className={cls('mono', pnlClass(selRound.net_pnl))}>{selRound.net_pnl !== null ? fmtMoney(selRound.net_pnl) : '不可用'}</b></span>
                {selRound.ret_pct !== null && <span>收益率 <b className={cls('mono', pnlClass(selRound.ret_pct))}>{fmtPct(selRound.ret_pct / 100)}</b></span>}
                <span>持仓最大浮盈(MFE) <b className="mono up">{selRound.max_float_gain !== null ? fmtMoney(selRound.max_float_gain) : '不可用'}</b></span>
                <span>最大浮亏(MAE) <b className="mono down">{selRound.max_float_loss !== null ? fmtMoney(selRound.max_float_loss) : '不可用'}</b></span>
                <span>入场后最高收盘价 <b className="mono">{selRound.mae_from_close !== null && selRound.mae_from_close !== undefined ? fmtNum(selRound.mae_from_close, 3) : '不可用'}</b></span>
                <span className="mut">MFE/MAE 为入场执行日收盘起、按实际持仓份额计算的浮盈浮亏（退出日用开盘成交价）</span>
              </div>
            </div>
          )}
        </section>)}
      </div>

      {/* 底部：当日账户 / 持仓 / 订单 / 原因 */}
      <div style={{ marginTop: 8 }}>
        <div className="panel">
          <div className="subtabs" data-testid="bottom-tabs">
            <button className={bottomTab === 'today' ? 'on' : ''} onClick={() => setBottomTab('today')} data-testid="tab-today">当日账户 · 持仓 · 订单</button>
            <button className={bottomTab === 'rounds' ? 'on' : ''} onClick={() => setBottomTab('rounds')} data-testid="tab-rounds">回合列表（买入→加仓→卖出）</button>
            <button className={bottomTab === 'heat' ? 'on' : ''} onClick={() => setBottomTab('heat')} data-testid="tab-heat">月度收益热力图</button>
            <button className={bottomTab === 'year' ? 'on' : ''} onClick={() => setBottomTab('year')} data-testid="tab-year">年度收益</button>
            <span className="sp" />
            <span className="tiny" style={{ padding: '8px 8px', whiteSpace: 'nowrap' }}>{selOrder ? `已选交易 #${selOrder.seq}` : `复盘日 ${effectiveDate}（${s.locked ? '锁定' : '悬停预览'}）`}</span>
          </div>
          {bottomTab === 'today' && curDay && (
            <TodayPanel curDay={curDay} prevDay={daily[dateIdx - 1]} run={run} curOrders={curOrders} orders={orders} rounds={blindRounds} s={s} effectiveDate={effectiveDate} onPickCode={(c) => pickCode(c)} onSelectTrade={(o, goK) => selectTrade(o, goK)} summary={summary} posNames={posNames} groupOf={groupOf} isBlind={blindView} />
          )}
          {bottomTab === 'rounds' && <RoundsPanel rounds={blindRounds} s={s} diagnostics={model?.diagnostics} blind={blindView} blindDate={blindMaxDate} openPositions={summary.open_positions || []} onPick={(r) => { const first = r.orders[0]; const o = orders.find((x) => x.seq === first); if (o) selectTrade(o, true); dispatch({ type: 'set_trade', seq: first, roundId: r.id }); }} />}
          {bottomTab === 'heat' && <div className="pad scroll thin"><Heatmap monthly={monthly} years={years} selMonth={selMonth} onPick={enterMonth} /><div className="tiny" style={{ marginTop: 6 }}>单位 %，红涨绿跌；首月以期初本金为基准，末月截至 {run.end}。点击月份进入该月行情与账户复盘。</div></div>}
          {bottomTab === 'year' && <div className="pad scroll thin"><table className="data"><thead><tr><th>年份</th><th>起始</th><th>结束</th><th>年度收益</th><th>年内最大回撤</th><th>交易日</th><th>成交笔数</th><th>期末权益</th></tr></thead><tbody>{yearlyVisible.map((y) => <tr key={y.year} className="click" onClick={() => { stop(); const d = dates[Math.min(dates.length - 1, (y.start > (blindMaxDate || '9999') ? dates.length - 1 : dates.indexOf(y.end)))]; pickDate(d); dispatch({ type: 'nav_to_kline' }); }}><td>{y.year}</td><td>{y.start}</td><td>{y.end}</td><td className={pnlClass(y.ret)}>{fmtPct(y.ret)}</td><td className="down">{fmtPct(y.mdd, 2, false)}</td><td>{y.n_days}</td><td>{y.trades ?? '—'}</td><td>{fmtMoney(y.end_equity, 0)}</td></tr>)}</tbody></table></div>}
        </div>
      </div>
      <div className="tiny" style={{ marginTop: 8, textAlign: 'center' }}>{blindView ? `盲盘模式（截止 ${blindMaxDate}）：全段统计为截止日前的区间，未来数据未读取` : '全段统计始终为所选运行的完整区间'}；所选日期与当前视窗口径分别标注，不混用。图表数据来源：{(run.source_files || []).map((f) => f.path.split('/').pop()).join(' / ')}</div>
      <StrategyDocModal open={docOpen} onClose={() => setDocOpen(false)} initialDocId={docTabId} />
    </div>
  );
};

function nextFiling(a: OrderRow[], b: OrderRow | null): number { return a.length && b ? 1 : 0; }

const TradeDetailCard: React.FC<{ o: OrderRow; round: Round | null; strategyLabel: string; onClose: () => void; onReopen: () => void }> = ({ o, round, strategyLabel, onClose }) => {
  const c = o.closed;
  const rows: [string, React.ReactNode][] = [
    ['策略', strategyLabel], ['ETF', `${o.code} ${o.name}`], ['信号日', o.sig_date], ['执行日', o.exec_date],
    ['方向', `${o.side} / ${o.action}${o.filled ? '' : '（未成交/拒单）'}`],
    o.filled ? ['成交价（原始）', fmtNum((o as any).exec_px_raw ?? o.exec_px, 4)] : ['成交价', '不可用'],
    o.filled ? ['成交数量', fmtInt(o.shares) + ' 份'] : ['成交数量', '不可用'],
    o.filled ? ['成交金额', fmtMoney(o.notional)] : ['成交金额', '不可用'],
    ...((o as any).px_factor && (o as any).px_factor !== 1 ? [['显示价（复权后）', fmtNum(o.exec_px, 4) + ' ×' + (o as any).px_factor.toFixed(4)] as [string, React.ReactNode]] : []),
    ['佣金', fmtMoney(o.comm)], ['滑点成本', fmtMoney(o.slip_cost)],
    [o.side === 'SELL' ? '卖出原因' : '买入原因', o.reason_label], ['当时排名', o.rank_sig !== null ? `第 ${o.rank_sig} 名` : '不可用'],
    ['信号 RSI(2)', o.rsi_sig !== null ? o.rsi_sig.toFixed(1) : '不可用'],
    ['仓位 前→后', `${fmtPct(o.pre_w, 1, false)} → ${fmtPct(o.post_w, 1, false)}`],
    ['份额 前→后', `${fmtInt(o.pre_shares)} → ${fmtInt(o.post_shares)}`],
    ['持有天数', c ? `${c.hold_tdays} 交易日` : o.side === 'SELL' ? '不可用' : round ? (round.open ? '持仓中' : `${round.hold_days ?? '—'} 交易日`) : '不可用'],
    ['已实现收益', c ? `${fmtMoney(c.net_pnl)}（${fmtPct(c.ret_pct / 100)}）` : '不可用'],
    ['持仓最大浮盈 MFE', round?.max_float_gain !== null && round?.max_float_gain !== undefined ? fmtMoney(round.max_float_gain) : '不可用'],
    ['持仓最大浮亏 MAE', round?.max_float_loss !== null && round?.max_float_loss !== undefined ? fmtMoney(round.max_float_loss) : '不可用'],
  ];
  return (
    <div className="panel pad" data-testid="trade-detail">
      <div className="row"><h3>所选交易 #{o.seq} · {o.exec_date} · 回合 #{round ? round.id + 1 : '—'}</h3><span className="tag">{o.action}</span><span className="sp" /><button className="ghost" onClick={onClose} title="收起详情">收起</button></div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: '3px 16px', marginTop: 6, fontSize: 12 }}>
        {rows.map(([k, v]) => <div key={k} className="row" style={{ justifyContent: 'space-between', gap: 8, borderBottom: '1px solid var(--border)', padding: '2px 0' }}><span className="mut" style={{ fontSize: 11 }}>{k}</span><span className="mono" style={{ textAlign: 'right' }}>{v}</span></div>)}
      </div>
      <div className="tiny" style={{ marginTop: 5 }}>原始证据字段才显示；缺失标“不可用”。日线回测仅次日开盘成交依据，不虚构分钟成交时间。滑点已含在成交价中，不重复扣除。</div>
    </div>
  );
};

const TodayPanel: React.FC<{ curDay: DailyRow; prevDay?: DailyRow; run: any; curOrders: OrderRow[]; orders: OrderRow[]; rounds: Round[]; s: any; effectiveDate: string; onPickCode: (c: string) => void; onSelectTrade: (o: OrderRow, goK: boolean) => void; summary: any; posNames?: Record<string, string>; groupOf?: (c: string) => string; isBlind?: boolean }> = ({ curDay, prevDay, curOrders, orders, rounds, s, effectiveDate, onPickCode, onSelectTrade, summary, posNames, groupOf, isBlind }) => {
  const pctDay = prevDay ? curDay.eq / prevDay.eq - 1 : curDay.eq / 200000 - 1;
  const classes = groupOf ? classValues(curDay, groupOf) : null;
  const selRound = s.roundId !== null ? rounds.find((r) => r.id === s.roundId) : null;
  const roundOrders = selRound ? selRound.orders.map((seq) => orders.find((o) => o.seq === seq)).filter(Boolean) as OrderRow[] : curOrders;
  return (
    <div className="pad" data-testid="today-panel">
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(220px, 1fr) minmax(240px, 1.2fr) minmax(300px, 1.8fr)', gap: 14 }} data-testid="today-grid">
        <div>
          <h3 style={{ marginBottom: 6 }}>当日账户资产 · {effectiveDate}</h3>
          <div className="kv">
            <div>账户权益</div><div data-testid="today-eq">{fmtMoney(curDay.eq)}</div>
            <div>当日盈亏</div><div className={pnlClass(curDay.pnl)} data-testid="today-pnl">{fmtMoney(curDay.pnl)}（{fmtPct(pctDay)}）</div>
            <div>现金</div><div>{fmtMoney(curDay.cash)}</div>
            <div>应收分红</div><div>{fmtMoney(curDay.rec)}</div>
            <div>持仓市值</div><div>{fmtMoney(curDay.mv)}</div>
            <div>实际仓位</div><div>{fmtPct(curDay.w, 2, false)}</div>
            <div>单位净值</div><div>{fmtNum(curDay.eq / 200000, 4)}</div>
            <div>回撤（含期初本金）</div><div className="down">{fmtPct(curDay.dd, 2, false)}</div>
          </div>
          <div className="tiny" style={{ marginTop: 6 }}>归因：毛损益 {fmtMoney(curDay.gross, 0)} · 隔夜缺口 {fmtMoney(curDay.gap, 2)} · 佣金 {fmtMoney(curDay.comm)} · 滑点 {fmtMoney(curDay.slip, 2)} · 未解释 {fmtMoney(curDay.resid, 2)}</div>
          {classes && <div className="tiny" style={{ marginTop: 4 }} data-testid="asset-classes">资产分类：{ASSET_CLASSES.map((k) => `${k} ${classes[k] === null ? '缺数据' : fmtMoney(classes[k] as number, 0) + '（' + fmtPct((classes[k] as number) / curDay.eq, 1, false) + '）'}`).join(' · ')}</div>}
          {isBlind && <div className="tiny" style={{ marginTop: 4, color: 'var(--gold)' }}>盲盘模式：仅显示截至 {effectiveDate} 的账户数据；之后的价格/成交/结果未读取。</div>}
        </div>
        <div>
          <h3 style={{ marginBottom: 6 }}>当日收盘持仓（{curDay.pos.length} 只）</h3>
          {curDay.pos.length === 0 ? <div className="muted-box">空仓 · 现金 {fmtMoney(curDay.cash)}</div> : (
            <div className="panel" style={{ background: 'var(--panel2)' }}>
              {curDay.pos.map((p) => (
                <div key={p.c} className={cls('pos-item', s.code === p.c && 'on')} onClick={() => onPickCode(p.c)} data-testid={`pos-${p.c}`} title="点击切换左侧 K 线，保留当前复盘日期">
                  <span><span className="c">{p.c}</span><span className="nm">{(posNames || {})[p.c] || (window as any).__etfNames?.[p.c] || ''}{groupOf ? ' · ' + classOf(p.c, groupOf) : ''}</span></span>
                  <span className="mono">{fmtInt(p.q)} 份</span>
                  <span className="mono" style={{ minWidth: 92, textAlign: 'right' }}>{p.mv !== null ? fmtMoney(p.mv, 0) : '缺数据'} <span className="mut tiny">{p.mv !== null ? fmtPct(p.mv / curDay.eq, 1, false) : '—'}</span></span>
                </div>
              ))}
            </div>
          )}
          <div className="tiny" style={{ marginTop: 4 }}>点击持仓 ETF 切换左侧 K 线（保留复盘日期）。份额为原始份额，不因复权模式改变。</div>
        </div>
        <div>
          <h3 style={{ marginBottom: 6 }}>{selRound ? `所选回合 #${selRound.id + 1} 订单链（${selRound.code}）` : `当日订单 / 信号原因（${curOrders.length} 笔）`}</h3>
          {roundOrders.length === 0 ? <div className="muted-box">当日无委托。信号产生于前一交易日收盘，次日开盘执行。</div> : (
            <div className="panel scroll thin" style={{ background: 'var(--panel2)', maxHeight: 260 }} data-testid="today-orders">
              {roundOrders.map((o) => (
                <div key={o.seq} className={cls('order-chip', s.tradeSeq === o.seq && 'active')} onClick={() => onSelectTrade(o, true)} data-testid={`today-order-${o.seq}`}>
                  <span className={`act ${o.kind}`}>{({ buy: 'B买', add: 'A加', sell: 'S卖', reduce: 'R减', blocked: 'X拒' } as any)[o.kind]}</span>
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}><b className="mono">{o.code}</b> {o.filled ? `${fmtInt(o.shares)} 份 @ ${fmtNum(o.exec_px, 4)}` : '未成交'} · <span className="mut">{o.reason_label}</span> <span className="mut tiny">信号日 {o.sig_date}</span></span>
                  <span className="mono tiny" style={{ textAlign: 'right' }}>{o.filled ? `¥${fmtNum(o.notional, 0)} · 佣金 ${o.comm.toFixed(2)}` : '佣金 0'}</span>
                </div>
              ))}
            </div>
          )}
          <div className="tiny" style={{ marginTop: 4 }}>点击订单在 K 线定位并锁定该笔交易；标记为 B 首买 / A 加仓 / S 卖出 / X 拒单。</div>
        </div>
      </div>
    </div>
  );
};

export function Heatmap({ monthly, years, selMonth, onPick }: { monthly: { year: number; month: number; ret: number; end_date: string }[]; years: number[]; selMonth?: string; onPick: (endDate: string, ym: string) => void }) {
  const m = new Map(monthly.map((x) => [`${x.year}-${String(x.month).padStart(2, '0')}`, x]));
  return (
    <table className="heat" data-testid="heatmap">
      <thead><tr><th>年份</th>{Array.from({ length: 12 }, (_, i) => <th key={i}>{i + 1}月</th>)}<th>年度</th></tr></thead>
      <tbody>
        {years.map((y) => {
          let prod = 1; for (let mo = 1; mo <= 12; mo++) { const x = m.get(`${y}-${String(mo).padStart(2, '0')}`); if (x) prod *= 1 + x.ret; }
          return (
            <tr key={y}><td className="y">{y}</td>
              {Array.from({ length: 12 }, (_, i) => { const k = `${y}-${String(i + 1).padStart(2, '0')}`; const x = m.get(k); if (!x) return <td key={i} className="empty">·</td>; return <td key={i} className={cls(selMonth === k && 'sel')} data-i={k} style={{ background: heatBg(x.ret) }} onClick={() => onPick(x.end_date, k)} title={`${k} 收益 ${(x.ret * 100).toFixed(2)}%，点击进入该月复盘`}>{(x.ret * 100).toFixed(1)}</td>; })}
              <td className="y" style={{ color: prod - 1 >= 0 ? 'var(--up)' : 'var(--down)' }}>{((prod - 1) * 100).toFixed(1)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

const RoundsPanel: React.FC<{ rounds: Round[]; s: any; onPick: (r: Round) => void; diagnostics?: any; blind?: boolean; blindDate?: string | null; openPositions?: any[] }> = ({ rounds, s, onPick, diagnostics, blind, blindDate, openPositions }) => {
  const sorted = [...rounds].sort((a, b) => (a.start_date < b.start_date ? 1 : -1));
  const [page, setPage] = useState(0); const ps = 15;
  const list = sorted.slice(page * ps, page * ps + ps);
  return (
    <div className="pad" data-testid="rounds-panel">
      <div className="row" style={{ marginBottom: 6 }}><span className="tiny" data-testid="rounds-diag">{diagnostics ? `回合 ${diagnostics.totalRounds}：已平仓 ${diagnostics.closedRounds}、未平仓 ${diagnostics.openRounds}${diagnostics.unmatchedClosed ? '、未匹配 ' + diagnostics.unmatchedClosed : ''}（已平仓账本 ${diagnostics.closedRounds + diagnostics.unmatchedClosed} 笔与订单按代码/买入日/卖出日/卖出份额交叉匹配）` : ''}{blind ? ` · 盲盘 ≤ ${blindDate}：截止日后才卖出的视为未平仓，当前未平仓回合 ${diagnostics?.openRounds ?? '—'} 个` : (openPositions && openPositions.length ? ` · 期末未平仓持仓 ${openPositions.length} 只：${openPositions.map((x: any) => x.code + ' ' + x.shares + ' 份').join('，')}` : '')}。点击回合定位该 ETF 与首笔执行日。</span><span className="sp" /><button disabled={page === 0} onClick={() => setPage((p) => p - 1)}>上一页</button><span className="mono tiny">{page + 1}/{Math.max(1, Math.ceil(sorted.length / ps))}</span><button disabled={(page + 1) * ps >= sorted.length} onClick={() => setPage((p) => p + 1)}>下一页</button></div>
      <div className="scroll thin" style={{ maxHeight: 300 }}>
        <table className="data"><thead><tr><th>#</th><th>股票</th><th>开始</th><th>结束</th><th>状态</th><th>订单数</th><th>买入阶段</th><th>最大份额</th><th>已实现收益</th><th>收益率</th><th>持有(交易日)</th><th>MFE</th><th>MAE</th></tr></thead>
          <tbody>{list.map((r) => (
            <tr key={r.id} className={cls('click', s.roundId === r.id && 'active')} onClick={() => onPick(r)} data-testid={`round-${r.id}`}>
              <td>{r.id + 1}</td><td>{r.code} {r.name}</td><td>{r.start_date}</td><td>{r.end_date || '—'}</td><td>{r.unmatched ? <span className="tag bad">未匹配</span> : r.open ? <span className="tag warn">未平仓</span> : r.win ? <span className="tag ok">盈利</span> : <span className="tag bad">亏损</span>}</td>
              <td>{r.orders.length}</td><td className="txt">{Array.from(new Set(r.orders.map((q) => ordersStage(q, r)))).join(' + ') || '—'}</td><td>{fmtInt(r.max_shares)}</td>
              <td className={pnlClass(r.net_pnl)}>{r.net_pnl !== null ? fmtMoney(r.net_pnl) : '—'}</td><td className={pnlClass(r.ret_pct)}>{r.ret_pct !== null ? fmtPct(r.ret_pct / 100) : '—'}</td><td>{r.hold_days ?? '—'}</td>
              <td className="up">{r.max_float_gain !== null ? fmtMoney(r.max_float_gain, 0) : '—'}</td><td className="down">{r.max_float_loss !== null ? fmtMoney(r.max_float_loss, 0) : '—'}</td>
            </tr>))}</tbody></table>
      </div>
    </div>
  );
};
function ordersStage(_q: number, r: Round): string { return r.closed[0]?.add_label || ''; }
