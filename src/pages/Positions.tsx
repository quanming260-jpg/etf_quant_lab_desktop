// 仓位分析（独立页面 #/positions）：上下宽幅联动双图（策略收益曲线 + 仓位变化，共享日期轴、悬停/点击联动），
// 下方为所选日期的仓位结构摘要（总仓位、现金含应收、各大类占比与当日持仓列表，点击单只 ETF 跳回 #/overview 定位 K 线）。
// 盲盘模式：仅使用 ≤ blindMaxDate 的截断日序列与截断订单/回合，并显示盲盘提示条，不读取未来数据。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp, useTradeModel } from '../state/store';
import { PerfChart, PositionChart, classOf, classValues, ASSET_CLASSES, ASSET_CLASS_COLORS, createZoomController, zoomCommand } from '../components/AccountCharts';
import { computeCore } from '../lib/blind';
import { cls, fmtInt, fmtMoney, fmtNum, fmtPct, pnlClass } from '../lib/format';
import { go } from '../components/Shell';
import { resolveStrategyDoc } from '../lib/strategyDocs';
import type { Episode } from '../types';

export const Positions: React.FC = () => {
  const { s, dispatch, loadBars, loadRun } = useApp();
  const model = useTradeModel();
  const [perfMode, setPerfMode] = useState<'nav' | 'equity' | 'cumret'>('nav');
  const [logScale, setLogScale] = useState(false);
  const [posView, setPosView] = useState<'class' | 'stock'>('class');
  const [overlay, setOverlay] = useState({ e1e2: true, cross: false, bench: true });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  // R12：收益曲线缩放（工具条/滚轮/拖拽）、回撤框显隐、全屏
  const [showMddBox, setShowMddBox] = useState(true);
  const [perfFull, setPerfFull] = useState(false);
  const [zoomInfo, setZoomInfo] = useState<{ s: number; e: number; n: number } | null>(null);
  const [winH, setWinH] = useState<number>(() => (typeof window !== 'undefined' ? window.innerHeight : 900));
  const perfZoomRef = useRef<ReturnType<typeof createZoomController> | null>(null);
  if (!perfZoomRef.current) perfZoomRef.current = createZoomController();
  const perfZoom = perfZoomRef.current;
  useEffect(() => { const onR = () => setWinH(window.innerHeight); window.addEventListener('resize', onR); return () => window.removeEventListener('resize', onR); }, []);
  useEffect(() => {
    if (!perfFull) return;
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setPerfFull(false); };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [perfFull]);

  const ds = s.dataset; const bundle = s.bundle; const summary = bundle?.summary; const run = summary?.run;
  const blindMaxDate = s.blind ? (s.blindMaxDate || s.date) : null;
  const blindView = !!blindMaxDate;
  const dailyAll = bundle?.daily || [];
  // 盲盘：只保留 ≤ blindMaxDate 的日序列（所有图与摘要都基于它，严格不泄露未来）
  const daily = useMemo(() => (blindView ? dailyAll.filter((d) => d.d <= blindMaxDate!) : dailyAll), [dailyAll, blindView, blindMaxDate]);
  const dates = useMemo(() => daily.map((d) => d.d), [daily]);
  const blindCore = useMemo(() => (blindView && dailyAll.length && run ? computeCore(dailyAll, run.capital, blindMaxDate) : null), [blindView, dailyAll, run?.capital, blindMaxDate]);
  // R6：传递给图表的回调/对象做记忆化（避免悬停重渲染导致 option 重建、悬停十字光标 tooltip 被重置）
  const groupOf = useCallback((c: string) => (ds?.meta.etf_groups || {})[c] || ds?.bars[c]?.group || '', [ds]);
  const barsGroups = useMemo(() => {
    const out: Record<string, string> = {};
    if (!ds) return out;
    for (const c of new Set([...Object.keys(ds.meta.etf_names || {}), ...Object.keys(ds.bars), ...dailyAll.flatMap((d) => d.pos.map((p) => p.c))])) out[c] = ds.bars[c]?.name || (ds.meta.etf_names || {})[c] || c;
    return out;
  }, [ds, dailyAll]);
  const compareRuns = useMemo(() => {
    const arr: { id: string; name: string; daily: any[]; color: string; capital: number }[] = [];
    if (!ds || !run || blindView) return arr;
    const runIds = ds.meta.runs || [];
    const rs = run as any;
    const other = runIds.find((r: any) => r.window === run.window && r.engine_code !== run.engine_code && (!r.strategy_id || !rs.strategy_id || r.strategy_id === rs.strategy_id));
    if (other && ds.bundles[other.run_id] && overlay.e1e2) {
      const ob = ds.bundles[other.run_id];
      const isE1 = other.engine_code === 'E1_59_4a' || other.engine_code === 'E1_demo';
      arr.push({ id: other.run_id, name: `${isE1 ? 'E1 对照' : 'E2 洁净'}（同区间）`, daily: ob.daily, color: isE1 ? '#6f9cf5' : '#f2c14e', capital: other.capital });
    }
    if (overlay.cross && ds.comparison) arr.push({ id: 'CROSS', name: '多策略', daily: [], color: '#fff', capital: run.capital });
    return arr;
  }, [ds, run, overlay.e1e2, overlay.cross, blindView]);
  // R10：演示模式多策略切换（每个策略取一条代表运行；S2 取 E2 演示运行）
  const demoStrategyRuns = useMemo(() => {
    const out: any[] = []; const seen = new Set<string>();
    for (const r of ((ds?.meta.runs || []) as any[])) { if (r.strategy_id && !seen.has(r.strategy_id)) { seen.add(r.strategy_id); out.push(r); } }
    return out;
  }, [ds]);

  if (s.error) return <div className="page"><div className="panel pad"><h2>加载失败</h2><p className="note">{s.error}</p></div></div>;
  if (!ds || !bundle || !summary || !run || !model) return <div className="page"><div className="panel pad"><div className="empty-state">{s.loading || '正在加载运行快照…'}</div></div></div>;

  const switchDemoRun = (runId: string) => {
    const bk = ds.bundles?.[runId];
    if (bk) dispatch({ type: 'set_run', runId, keepDate: true, bundle: bk });
    else { loadRun(runId); dispatch({ type: 'select_run', runId }); }
  };
  const runDoc = resolveStrategyDoc((run as any).strategy_id || run.strategy_name);
  const effectiveDate = blindMaxDate && s.date > blindMaxDate ? blindMaxDate : s.date;
  const dateIdx = Math.max(0, dates.indexOf(effectiveDate));
  const curDay = daily[dateIdx];
  const blindMaxIdx = blindView ? daily.length - 1 : null;
  const bm = blindCore ? blindCore.metrics : null;
  const episodes: Episode[] = blindCore ? (blindCore.drawdowns as unknown as Episode[]) : (summary.drawdowns || []);
  const highlightEp: Episode | null = episodes[0] || null;
  const orders = model.orders;
  const nameOf = (c: string) => ds.bars[c]?.name || (ds.meta.etf_names || {})[c] || c;
  // 基准（仅口径匹配且非盲盘时显示）
  const benchSeries = summary.benchmark?.matched && summary.benchmark.benchmark_series ? summary.benchmark.benchmark_series : null;
  const classes = curDay ? classValues(curDay, groupOf) : null;

  // 悬停 / 点击：两图共享同一悬停索引与全局日期（点击锁定全局日期，两图与所选日期摘要同步）
  const onHoverIdx = (i: number | null) => { setHoverIdx(i); dispatch({ type: 'hover', date: i === null ? null : dates[i] || null }); };
  const onPickIdx = (i: number) => { const d = dates[i]; if (!d) return; dispatch({ type: 'select_date', date: d, locked: true }); };
  const openInOverview = (code: string) => {
    if (ds && !ds.bars[code]) loadBars(code);
    dispatch({ type: 'select_date', date: effectiveDate, locked: true });
    dispatch({ type: 'set_code', code, userPicked: true, tradeSeq: null, roundId: null });
    dispatch({ type: 'nav_to_kline' });
    go('overview');
  };
  const dayPnlPct = curDay && dateIdx > 0 ? curDay.eq / daily[dateIdx - 1].eq - 1 : curDay ? curDay.eq / run.capital - 1 : 0;
  const lastDate = dates.length ? dates[dates.length - 1] : '';
  const lastIdx = dates.length - 1;
  // R12：缩放 key（同一运行/同一日期序列共享视窗；切换运行/盲盘后重置）
  const perfZoomKey = `${run.run_id}|${dates.length}|${blindView ? blindMaxDate : ''}`;
  const zin = zoomInfo && zoomInfo.n === dates.length ? zoomInfo : { s: 0, e: Math.max(0, dates.length - 1), n: dates.length };

  return (
    <div className="page" data-testid="page-positions">
      {s.dataset?.mode === 'demo' && <div className="alert-strip demo">合成演示数据：本页全部行情、仓位与账户结果均为程序生成的示例，不是真实回测业绩。</div>}
      {s.dataset?.mode === 'import' && <div className="alert-strip info">本地导入模式：数据仅在浏览器内存中解析，不上传；刷新页面后需重新导入。</div>}
      <div className="page-head">
        <h1>仓位分析</h1>
        {s.dataset?.mode === 'demo' && demoStrategyRuns.length > 1 && (
          <div className="seg" data-testid="positions-strategy-seg" title="切换合成演示策略运行（全部为程序生成示例）">
            {demoStrategyRuns.map((r) => {
              const d = resolveStrategyDoc(r.strategy_id || r.strategy_name);
              const label = d && d.kind === 'strategy' ? d.title.replace(' · ', ' ') : r.strategy_name;
              return <button key={r.run_id} className={s.runId === r.run_id ? 'on' : ''} data-testid={`positions-strategy-${r.strategy_id}`} onClick={() => switchDemoRun(r.run_id)} title={`${r.strategy_name} · ${r.engine_status}`}>{label}</button>;
            })}
          </div>
        )}
        <span className="tag gold">{s.dataset?.mode === 'desktop' ? `${run.strategy_name} ${run.strategy_version}` : (s.dataset?.mode === 'demo' && runDoc && runDoc.kind === 'strategy' ? runDoc.title : (run.engine_code === 'E2_clean' ? 'E2 策略' : 'E1 策略'))}</span>
        <span className="tag">{run.window_label}</span>
        <span className="tag dim">{run.start} → {blindView ? blindMaxDate : run.end} · {daily.length} 交易日</span>
        <span className="sp" />
        <span className="tag dim" data-testid="positions-seldate">所选日期 {effectiveDate} · {s.locked ? '已锁定' : '悬停预览'}</span>
      </div>
      {blindView && <div className="alert-strip warn" data-testid="positions-blind-banner">盲盘回放模式（截止 {blindMaxDate}）：本页收益曲线、回撤底色、仓位变化与所选日期仓位结构均基于 ≤ {blindMaxDate} 的截断数据重新计算；该日之后的行情、成交与结果未被读取或显示。</div>}

      {/* 1) 上方：策略收益曲线（宽幅） */}
      <div className={cls('panel', perfFull && 'fullscreen-panel')} data-testid="positions-perf-panel" data-perf-fullscreen={perfFull ? '1' : '0'}>
        <div className="mini-head">
          <h2>策略收益曲线 · 宽幅联动</h2>
          <div className="seg">{([['nav', '单位净值'], ['equity', '账户权益'], ['cumret', '累计收益']] as const).map(([m, l]) => <button key={m} className={perfMode === m ? 'on' : ''} data-testid={`perf-${m}`} onClick={() => setPerfMode(m)}>{l}</button>)}</div>
          <button className={cls(logScale && 'on')} onClick={() => setLogScale((v) => !v)} title="普通坐标 / 对数坐标（累计收益不适用对数）" disabled={perfMode === 'cumret'} data-testid="perf-log">对数</button>
          <span className="zoom-tools" data-testid="perf-zoom-tools" role="group" aria-label="收益曲线缩放">
            <button className="ghost" onClick={() => zoomCommand(perfZoom, 'in')} title="放大（在图表上滚轮向上也可放大）" data-testid="perf-zoom-in">＋</button>
            <button className="ghost" onClick={() => zoomCommand(perfZoom, 'out')} title="缩小（在图表上滚轮向下也可缩小）" data-testid="perf-zoom-out">－</button>
            <button className="ghost" onClick={() => zoomCommand(perfZoom, 'reset')} title="重置缩放：显示完整回测区间" data-testid="perf-zoom-reset">⟲ 重置</button>
            <button className={cls('ghost', perfFull && 'on')} onClick={() => setPerfFull((v) => !v)} title="全屏查看收益曲线（Esc 退出）" data-testid="perf-zoom-fullscreen">{perfFull ? '✕ 退出' : '⛶ 全屏'}</button>
            <button className={cls('ghost', showMddBox && 'on')} onClick={() => setShowMddBox((v) => !v)} title="显示/隐藏最大回撤区间红框" data-testid="perf-mdd-toggle" aria-pressed={showMddBox}>回撤框</button>
          </span>
          <span className="sp" />
          <span className="tiny mono" data-testid="perf-zoom-info" data-win-start={zin.s} data-win-end={zin.e} data-win-count={zin.e - zin.s + 1} data-win-total={dates.length} title="当前收益曲线可视区间">视图 {dates[zin.s] || '—'} ~ {dates[zin.e] || '—'} · {zin.e - zin.s + 1}/{dates.length} 日</span>
          <button className={cls('ghost', overlay.e1e2 && 'on')} onClick={() => setOverlay((o) => ({ ...o, e1e2: !o.e1e2 }))} disabled={blindView} title={blindView ? '盲盘模式下不显示 E1/E2 对比' : '同区间 E1/E2 对比曲线'} data-testid="perf-e1e2">E1/E2</button>
          {ds.comparison && <button className={cls('ghost', overlay.cross && 'on')} onClick={() => setOverlay((o) => ({ ...o, cross: !o.cross }))} disabled={blindView} title="多策略叠加对比（口径一致才同图）" data-testid="perf-cross">多策略</button>}
          <button className={cls('ghost', overlay.bench && 'on')} onClick={() => setOverlay((o) => ({ ...o, bench: !o.bench }))} disabled={!benchSeries || blindView} title={benchSeries ? '显示 510300 基准（口径匹配）' : (summary.benchmark?.label || '基准口径未匹配，不显示')} data-testid="perf-bench">基准</button>
        </div>
        <PerfChart bundle={bundle} daily={daily} meta={bm ? { ...run, capital: run.capital } : run} mode={perfMode} compareRuns={compareRuns} benchmark={overlay.bench && !blindView ? benchSeries : null} benchmarkName={summary.benchmark?.matched && !blindView ? '基准 510300 持有' : null} crossSeries={blindView ? null : (ds.comparison?.series || null)} logScale={logScale && perfMode !== 'cumret'} height={perfFull ? Math.max(360, winH - 170) : (perfMode === 'cumret' ? 300 : 288)} selectedIdx={dateIdx} hoverIdx={hoverIdx} episodes={episodes} highlightEp={highlightEp} onHover={onHoverIdx} onPick={onPickIdx} orders={orders} round={null} showTrades={overlay.e1e2 && !blindView} blindMaxIdx={blindMaxIdx} zoom={perfZoom} zoomKey={perfZoomKey} showMddBox={showMddBox} onView={setZoomInfo} />
        {!blindView && !summary.benchmark?.matched && <div className="tiny" style={{ padding: '0 10px 6px' }}>基准口径未完全匹配：不显示 510300 基准与超额（{(summary.benchmark?.checks || []).filter((c) => !c.ok).map((c) => c.name).join('、') || '缺数据'}）</div>}
        <div className="tiny" style={{ padding: '0 10px 6px' }}>图例仅显示可见曲线（内部辅助系列如选中日期线、回撤底色不进入图例）。点击图表任意位置锁定全局日期，下方仓位图与摘要同步。</div>
      </div>

      {/* 2) 中间：宽幅仓位变化（与上方收益曲线共享日期轴与悬停/点击） */}
      <div className="panel" style={{ marginTop: 8 }} data-testid="positions-pos-panel">
        <div className="mini-head">
          <h2>仓位变化 · 宽幅联动</h2>
          <div className="seg">
            <button className={posView === 'class' ? 'on' : ''} data-testid="posview-class" onClick={() => setPosView('class')}>类别堆叠（互斥）</button>
            <button className={posView === 'stock' ? 'on' : ''} data-testid="posview-stock" onClick={() => setPosView('stock')}>单只 ETF 堆叠</button>
          </div>
          <span className="sp" />
          <span className="tiny">占权益 % · 当日 <b className="mono" data-testid="positions-today-w">{fmtPct(curDay?.w, 1, false)}</b></span>
        </div>
        <PositionChart daily={daily} height={292} view={posView} groupOf={groupOf} selectedIdx={dateIdx} hoverIdx={hoverIdx} onHover={onHoverIdx} onPick={onPickIdx} barsGroups={barsGroups} />
        <div className="tiny" style={{ padding: '0 10px 6px' }}>分类互斥：A股股票ETF / 黄金 / 有色商品 / QDII / 其他 / 现金（含应收）。单只 ETF 堆叠只显示有持仓的标的（未持仓日为空白，不补 0 伪造）。</div>
      </div>

      {/* 3) 下方：所选日期的仓位结构摘要 */}
      <div className="panel pad" style={{ marginTop: 8 }} data-testid="positions-summary">
        <div className="row wrap" style={{ marginBottom: 8 }}>
          <h2>所选日期仓位结构摘要</h2>
          <span className="tag gold" data-testid="positions-summary-date">{effectiveDate}</span>
          <span className="tiny">（{(s.blind ? '盲盘：仅截断数据' : '完整区间')} · 悬停预览或点击上方任一图表锁定日期 · 共同日期轴 {dates[0] || '—'} → {lastDate || '—'}）</span>
        </div>
        <div className="four" data-testid="positions-summary-cards">
          <div className="panel pad" style={{ background: 'var(--panel2)' }}><div className="tiny">总仓位（仓位变化图当日）</div><div className="mono" style={{ fontSize: 22, fontWeight: 600 }} data-testid="pos-total-w">{fmtPct(curDay?.w, 2, false)}</div><div className="tiny">按日频 = 持仓证券市值合计 ÷ 账户权益</div></div>
          <div className="panel pad" style={{ background: 'var(--panel2)' }}><div className="tiny">现金（含应收）</div><div className="mono" style={{ fontSize: 22, fontWeight: 600 }} data-testid="pos-cash">{curDay && classes ? fmtMoney(classes['现金'] as number, 2) : '缺数据'}</div><div className="tiny">现金 {fmtMoney(curDay?.cash, 2)} · 应收股利 {fmtMoney(curDay?.rec, 2)}</div></div>
          <div className="panel pad" style={{ background: 'var(--panel2)' }}><div className="tiny">持仓市值</div><div className="mono" style={{ fontSize: 22, fontWeight: 600 }} data-testid="pos-mv">{fmtMoney(curDay?.mv, 2)}</div><div className="tiny">持仓 {curDay?.pos.length ?? 0} 只 · 单位净值 {fmtNum(curDay ? curDay.eq / run.capital : null, 4)}</div></div>
          <div className="panel pad" style={{ background: 'var(--panel2)' }}><div className="tiny">账户权益 · 当日盈亏</div><div className="mono" style={{ fontSize: 22, fontWeight: 600 }} data-testid="pos-eq">{fmtMoney(curDay?.eq, 2)}</div><div className="tiny">当日 <span className={pnlClass(curDay?.pnl)}>{fmtMoney(curDay?.pnl, 2)}（{fmtPct(dayPnlPct)}）</span> · 回撤 <span className="down">{fmtPct(curDay?.dd, 2, false)}</span></div></div>
        </div>
        <div className="two" style={{ marginTop: 8 }}>
          <div>
            <h3 style={{ marginBottom: 6 }}>各大类占比（互斥，占账户权益）</h3>
            <table className="data" data-testid="positions-class-table">
              <thead><tr><th>大类</th><th>市值</th><th>占权益</th><th style={{ width: '32%' }}>占比</th></tr></thead>
              <tbody>
                {ASSET_CLASSES.map((k) => {
                  const v = curDay && classes ? classes[k] : null;
                  const pct = curDay && v !== null && v !== undefined && curDay.eq ? (v as number) / curDay.eq : null;
                  return (
                    <tr key={k} data-testid={`pos-class-${k}`}>
                      <td className="txt"><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: ASSET_CLASS_COLORS[k], marginRight: 6 }} />{k === '现金' ? '现金（含应收）' : k}</td>
                      <td>{v === null || v === undefined ? '缺数据' : fmtMoney(v as number, 0)}</td>
                      <td className="mono">{pct === null ? '缺数据' : fmtPct(pct, 1, false)}</td>
                      <td><div className="bar"><i style={{ width: `${Math.max(0, Math.min(100, (pct ?? 0) * 100)).toFixed(1)}%`, background: ASSET_CLASS_COLORS[k] }} /></div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!curDay && <div className="muted-box">所选日期不在当前数据范围内（缺数据）。</div>}
          </div>
          <div>
            <h3 style={{ marginBottom: 6 }}>当日持仓列表（{curDay?.pos.length ?? 0} 只）· 点击单只 ETF 跳回总览查看对应 K 线</h3>
            {curDay && curDay.pos.length === 0 && <div className="muted-box">当日空仓 · 现金 {fmtMoney(curDay.cash)} · 应收 {fmtMoney(curDay.rec)}</div>}
            {curDay && curDay.pos.length > 0 && (
              <div className="panel" style={{ background: 'var(--panel2)' }} data-testid="positions-holdings">
                {curDay.pos.map((p) => {
                  const mv = p.mv !== null && p.mv !== undefined ? p.mv : (p.px !== null && p.px !== undefined ? p.px * p.q : null);
                  return (
                    <div key={p.c} className={cls('pos-item', s.code === p.c && 'on')} data-testid={`positions-row-${p.c}`} data-code={p.c} onClick={() => openInOverview(p.c)} title="点击切换标的并回到回测总览查看对应 K 线（保留当前复盘日期）">
                      <span><span className="c">{p.c}</span><span className="nm">{nameOf(p.c)} · {classOf(p.c, groupOf)} · {groupOf(p.c) || '未分组'}</span></span>
                      <span className="mono">{fmtInt(p.q)} 份{p.px !== null && p.px !== undefined ? ` @ ${fmtNum(p.px, 3)}` : ''}</span>
                      <span className="mono" style={{ minWidth: 104, textAlign: 'right' }}>{mv === null ? '缺数据' : fmtMoney(mv, 0)} <span className="mut tiny">{mv !== null && curDay.eq ? fmtPct(mv / curDay.eq, 1, false) : '—'}</span></span>
                    </div>
                  );
                })}
              </div>
            )}
            {curDay && curDay.pos.length > 0 && <div className="tiny" style={{ marginTop: 4 }}>份额为原始份额，不因复权模式改变；点击任一持仓行将切换总览页 K 线标的并保留当前所选日期（{effectiveDate}）。</div>}
          </div>
        </div>
      </div>
      <div className="tiny" style={{ marginTop: 8, textAlign: 'center' }}>{blindView ? `盲盘模式（截止 ${blindMaxDate}）：仅使用 ≤ ${blindMaxDate} 的截断数据，未来数据未读取` : '完整区间统计'}；上方收益曲线与仓位变化共享同一日期轴、悬停与点击锁定全局日期。图表数据来源：{(run.source_files || []).map((f) => f.path.split('/').pop()).join(' / ')}</div>
    </div>
  );
};
