// 策略对比与交易诊断归因：多策略净值叠加（严格分口径）、ETF 贡献分析（累计贡献/排序/胜率/次数/持有/回撤贡献/黄金与QDII依赖/行业集中度）、相关性、仅汇总口径单列、可复现口径与待接入说明。
import React, { useEffect, useMemo, useState } from 'react';
import { useApp } from '../state/store';
import { EChart } from '../components/EChart';
import { cls, fmtInt, fmtMoney, fmtNum, fmtPct, pnlClass } from '../lib/format';
import { StrategyDocModal } from '../components/StrategyDocModal';
import { resolveStrategyDoc, type BenchmarkDoc, type DocEntry } from '../lib/strategyDocs';
import { compareNoteNonDesktop, compareSummaryOnlyNote, compareSingleCorrNote, seriesLineStyle } from '../lib/legacyNotes';

export const Compare: React.FC = () => {
  const { s, loadComparison, mode } = useApp();
  const blindView = s.blind ? (s.blindMaxDate || s.date) : null;
  const [sel, setSel] = useState<Record<string, boolean>>({});
  const [log, setLog] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // R9：策略说明书弹窗（策略/基准均可查看；关闭时清空基准文档）
  const [docModal, setDocModal] = useState<{ open: boolean; docId?: string; benchmark?: BenchmarkDoc | null }>({ open: false });
  useEffect(() => { loadComparison(); }, [loadComparison]);
  const cmp = s.dataset?.comparison;
  const bundle = s.bundle; const summary = bundle?.summary;
  useEffect(() => {
    if (!cmp) return;
    const ids = (cmp.series || []).map((x: any) => x.id);
    setSel((o) => { const keys = Object.keys(o); if (keys.some((k) => ids.includes(k))) return o; const next: Record<string, boolean> = {}; for (const id of ids) next[id] = true; return next; });
  }, [cmp]);
  if (!bundle || !summary) return <div className="page"><div className="empty-state">加载中…</div></div>;
  const run = summary.run;
  const series = cmp?.series || [];
  const active = series.filter((x) => sel[x.id]);
  // R9：对比系列 → 结构化说明书（先按 id，再按 series 分组，最后按名称/短标签兜底；基准也能解析，不报错）
  const docFor = (x: any): DocEntry | null => resolveStrategyDoc(x?.id) || resolveStrategyDoc(x?.series) || resolveStrategyDoc(x?.name) || resolveStrategyDoc(x?.short);
  const openDocFor = (doc: DocEntry | null) => {
    if (!doc) return;
    if (doc.kind === 'benchmark') setDocModal({ open: true, docId: doc.id, benchmark: doc });
    else setDocModal({ open: true, docId: doc.id, benchmark: null });
  };
  const dates = series[0]?.daily.map((d) => d.d) || [];
  const opt = {
    animation: false, grid: { left: 56, right: 20, top: 34, bottom: 44 },
    legend: { top: 0, left: 56, textStyle: { color: '#b9c6d6', fontSize: 11 }, itemWidth: 14, itemHeight: 2, type: 'scroll' },
    tooltip: { trigger: 'axis', confine: true, backgroundColor: 'rgba(15,21,31,.96)', borderColor: '#2d394b', textStyle: { color: '#e6edf6', fontSize: 11, fontFamily: 'JetBrains Mono, monospace' } },
    xAxis: { type: 'category', data: dates, axisLabel: { color: '#7d8ca0', fontSize: 10, hideOverlap: true }, axisLine: { lineStyle: { color: '#2d394b' } } },
    yAxis: { type: log ? 'log' : 'value', logBase: 10, scale: true, axisLabel: { color: '#7d8ca0', fontSize: 10, formatter: (v: number) => v.toFixed(3) }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } },
    dataZoom: [{ type: 'inside', filterMode: 'none', zoomOnMouseWheel: true, moveOnMouseMove: true }],
    series: active.map((x) => ({ name: x.short, type: 'line', data: x.daily.map((d) => +d.nav.toFixed(5)), showSymbol: false, lineStyle: { color: x.color, ...seriesLineStyle(x) }, itemStyle: { color: x.color }, emphasis: { disabled: true } })),
  };
  // ETF 贡献
  const attr = summary.attribution; const secs = attr.by_security;
  const totalNet = secs.reduce((a, x) => a + x.net, 0) || 1;
  const groups = attr.by_group.map((g) => ({ ...g, share: g.net / totalNet })).sort((a, b) => b.net - a.net);
  const qdiiNet = groups.filter((g) => g.group.startsWith('QDII')).reduce((a, g) => a + g.net, 0);
  const goldNet = groups.find((g) => g.group === '黄金有色')?.net || 0;
  const top2 = secs.slice(0, 2).reduce((a, x) => a + Math.abs(x.net), 0) / Math.max(1e-9, secs.reduce((a, x) => a + Math.abs(x.net), 0));
  const hhi = (() => { const w = secs.filter((x) => x.net > 0).map((x) => x.net / Math.max(1e-9, secs.filter((y) => y.net > 0).reduce((a, y) => a + Math.max(0, y.net), 0))); return w.reduce((a, x) => a + x * x, 0); })();
  const totalHedge = summary.metrics.find((m) => m.key === 'avg_hold_td')?.value ?? null;
  const maxAbsNet = Math.max(...secs.map((x) => Math.abs(x.net)), 1);
  const contribOpt = {
    animation: false, grid: { left: 120, right: 70, top: 8, bottom: 20 }, tooltip: { show: false },
    xAxis: { type: 'value', axisLabel: { color: '#7d8ca0', fontSize: 10, formatter: (v: number) => (v / 10000).toFixed(0) + '万' }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } },
    yAxis: { type: 'category', inverse: true, data: secs.map((x) => `${x.code} ${x.name}`), axisLabel: { color: '#b9c6d6', fontSize: 11 } },
    series: [{ type: 'bar', barMaxWidth: 14, data: secs.map((x) => ({ value: Math.round(x.net), itemStyle: { color: x.net >= 0 ? '#ff5d5d' : '#2dd4a7', borderRadius: [0, 2, 2, 0] }, label: { show: true, position: x.net >= 0 ? 'right' : 'left', color: '#b9c6d6', fontSize: 10, formatter: (p: any) => (p.value / 10000).toFixed(2) + '万' } })) }],
  };
  // 逐券回撤贡献（单只 ETF 对组合最大回撤区间的净贡献）
  const ddEp = summary.drawdowns[0]; const ddAttr = ddEp?.attribution;
  const ddSecs = ddAttr ? [...ddAttr.by_security].sort((a, b) => a.net - b.net) : [];
  const ddTotalLoss = ddAttr ? ddAttr.attributed : 0;
  return (
    <div className="page" data-testid="page-compare">
      {blindView && <div className="alert-strip warn" data-testid="blind-guard">盲盘模式开启中（截止 {blindView}）：策略对比与完整历史收益归因可能包含未来信息，已暂停展示。</div>}
      {!blindView && (<>
      <div className="page-head"><h1>策略对比与收益归因</h1><span className="tag gold">当前运行：{run.engine_label} · {run.window_label}</span><span className="sp" /><span className="tiny">{mode === 'desktop' ? '所有曲线来自本机桌面独立引擎运行结果（每套策略/脚本取最新一次完成运行），未按比例缩放' : '所有曲线来自冻结文件，未重跑策略，未按比例缩放'}</span></div>
      <div className="panel pad" data-testid="compare-panel">
        <div className="row wrap" style={{ marginBottom: 6 }}>
          <h2>多策略净值叠加（本金 {Math.round((cmp?.window?.capital ?? run.capital) / 10000)} 万，{cmp?.window?.start ?? run.start} → {cmp?.window?.end ?? run.end}）</h2>
          <button className={cls(log && 'on')} onClick={() => setLog((v) => !v)}>对数坐标</button>
          <span className="sp" /><span className="tiny">{mode === 'desktop' ? '口径：桌面统一口径（同区间同本金可直接比较）；用户脚本未独立验证；不同区间/本金不直接比较' : compareNoteNonDesktop()}</span>
        </div>
        <div className="row wrap" style={{ marginBottom: 6 }}>
          {series.map((x) => {
            const doc = docFor(x); const tag = doc ? doc.shortTag : '';
            return (
              <span key={x.id} className="cmp-toggle-wrap">
                <button className={sel[x.id] ? 'on' : ''} onClick={() => setSel((o) => ({ ...o, [x.id]: !o[x.id] }))} data-testid={`cmp-toggle-${x.id}`} title={doc ? `${doc.title}：${doc.oneLiner}` : x.name} style={{ borderColor: sel[x.id] ? x.color : undefined, color: sel[x.id] ? x.color : undefined }}>
                  {x.short}{tag ? <span className="cmp-shorttag" title={`${doc!.roleBadge} · ${doc!.oneLiner}`}>{tag}</span> : null}
                </button>
                {doc && <button className="ghost doc-icon-btn" onClick={() => openDocFor(doc)} data-testid={`compare-doc-btn-${x.id}`} title={`查看「${doc.title}」说明书（${doc.shortTag}）`} aria-label={`查看${x.short}说明书`}>ⓘ</button>}
              </span>
            );
          })}
        </div>
        {series.length ? <EChart option={opt} height={320} /> : <div className="muted-box">策略对比数据加载中或当前模式（演示/导入）未提供…</div>}
        <div className="scroll thin" style={{ maxHeight: 330 }}>
          <table className="data" data-testid="compare-table"><thead><tr><th>系列</th><th>版本</th><th>口径 / 数据快照</th><th>期末权益</th><th>累计收益</th><th>年化</th><th>最大回撤</th><th>夏普</th><th>索提诺</th><th>卡玛</th><th>波动</th><th>胜率</th><th>平均仓位</th><th>成交笔数</th><th>状态</th></tr></thead>
            <tbody>{series.map((x) => { const doc = docFor(x); const tag = doc ? doc.shortTag : ''; return <tr key={x.id}><td className="txt"><span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 2, background: x.color, marginRight: 6 }} /><span title={doc ? `${doc.title}：${doc.oneLiner}` : x.name}>{x.name}</span>{tag && <span className="cmp-shorttag" title={`${doc!.roleBadge} · ${doc!.oneLiner}`}>{tag}</span>}{doc && <button className="ghost doc-icon-btn" onClick={() => openDocFor(doc)} data-testid={`compare-doc-btn-row-${x.id}`} title={`查看「${doc.title}」说明书`} aria-label={`查看${x.name}说明书`}>ⓘ</button>}</td><td>{x.version}</td><td className="txt mut" style={{ whiteSpace: 'normal', maxWidth: 280 }}>{x.caliber}<br />{x.cost} · {x.data}</td><td>{fmtMoney(x.metrics.final_equity)}</td><td className={pnlClass(x.metrics.total_return)}>{fmtPct(x.metrics.total_return)}</td><td className={pnlClass(x.metrics.cagr)}>{fmtPct(x.metrics.cagr)}</td><td className="down">{fmtPct(x.metrics.mdd, 2, false)}</td><td>{fmtNum(x.metrics.sharpe, 2)}</td><td>{fmtNum(x.metrics.sortino, 2)}</td><td>{fmtNum(x.metrics.calmar, 2)}</td><td>{fmtPct(x.metrics.vol, 2, false)}</td><td>{fmtPct(x.metrics.win_rate, 1, false)}</td><td>{fmtPct(x.metrics.avg_position, 1, false)}</td><td>{x.metrics.n_filled ?? '—'}</td><td className="txt"><span className="tag dim">{x.status}</span></td></tr>; })}</tbody></table>
        </div>
        <details style={{ marginTop: 6 }}><summary className="tiny" style={{ cursor: 'pointer', color: 'var(--gold)' }}>数据来源与口径说明（SHA-256 与注意事项）</summary><div className="tiny" style={{ marginTop: 4 }}>{(cmp?.notes || []).map((n, i) => <div key={i}>· {n}</div>)}{series.map((x) => <div key={x.id}>· {x.id}: {x.source_file} · SHA-256 {x.sha256.slice(0, 16)}…</div>)}</div></details>
        {cmp?.summary_only?.length ? (
          <div style={{ marginTop: 8 }}>
            <h2 style={{ marginBottom: 4 }}>仅汇总口径（无逐日净值文件接入；不同本金/成本/数据快照分列，不绘制曲线）</h2>
            <div className="scroll thin" style={{ maxHeight: 260 }}><table className="data"><thead><tr><th>策略</th><th>成本口径</th><th>累计收益</th><th>年化</th><th>最大回撤</th><th>夏普</th><th>索提诺</th><th>卡玛</th><th>波动</th><th>说明</th></tr></thead><tbody>{cmp.summary_only.map((r, i) => <tr key={i}><td className="txt">{r.strategy}</td><td className="txt mut">{r.cost_basis}</td><td className={pnlClass(r.total_ret)}>{fmtPct(r.total_ret)}</td><td>{fmtPct(r.cagr)}</td><td className="down">{fmtPct(r.mdd, 2, false)}</td><td>{fmtNum(r.sharpe, 2)}</td><td>{fmtNum(r.sortino, 2)}</td><td>{fmtNum(r.calmar, 2)}</td><td>{fmtPct(r.vol, 2, false)}</td><td className="txt mut" style={{ whiteSpace: 'normal', maxWidth: 240 }}>{r.note}（{r.source_file.split('/').pop()}）</td></tr>)}</tbody></table></div>
            <div className="tiny" style={{ marginTop: 4 }}>{compareSummaryOnlyNote()}</div>
          </div>
        ) : null}
        {cmp?.correlation && series.length >= 2 && <div style={{ marginTop: 8 }}>
          <h2 style={{ marginBottom: 4 }}>策略日收益相关性矩阵（{cmp.correlation.n_days} 个交易日）</h2>
          <div className="scroll thin"><table className="data"><thead><tr><th>—</th>{cmp.correlation.ids.map((id) => <th key={id}>{cmp.correlation!.names[id]}</th>)}</tr></thead><tbody>{cmp.correlation.ids.map((a, i) => <tr key={a}><td>{cmp.correlation!.names[a]}</td>{cmp.correlation!.ids.map((b, j) => { const v = cmp.correlation!.matrix[i][j]; return <td key={b} style={{ background: v === null ? undefined : `rgba(${v >= 0 ? '255,93,93' : '45,212,167'},${0.05 + Math.abs(v) * 0.45})` }}>{v === null ? '缺数据' : v.toFixed(2)}</td>; })}</tr>)}</tbody></table></div>
          <div className="tiny">相关性为样本相关系数，仅描述同区间历史表现；E1/E2 高度相关属同一策略两种口径。</div>
        </div>}
        {cmp && series.length === 1 && <div className="tiny" style={{ marginTop: 6 }} data-testid="corr-single-note">{compareSingleCorrNote()}</div>}
      </div>

      <div className="two" style={{ marginTop: 8 }}>
        <div className="panel pad" data-testid="contrib-panel">
          <div className="row" style={{ marginBottom: 6 }}><h2>ETF 收益贡献（当前运行 {run.engine_label}）</h2><span className="tiny sp">净贡献 = 价格毛损益 + 分红 − 佣金 − 滑点（独立账本重建）</span></div>
          <EChart option={contribOpt} height={Math.max(180, secs.length * 24 + 20)} />
          <div className="row wrap" style={{ gap: '4px 16px', fontSize: 12, margin: '4px 0 8px' }}>
            <span>黄金类依赖：<b className={pnlClass(goldNet)}>{fmtPct(goldNet / totalNet, 1)}</b> 的净贡献</span>
            <span>QDII 类依赖：<b className={pnlClass(qdiiNet)}>{fmtPct(qdiiNet / totalNet, 1)}</b></span>
            <span>前 2 大标的绝对贡献占比：<b>{fmtPct(top2, 1, false)}</b></span>
            <span>正贡献集中度 HHI：<b>{fmtNum(hhi, 2)}</b>（1 = 单一标的全占）</span>
          </div>
          <div className="scroll thin" style={{ maxHeight: 360 }}>
            <table className="data" data-testid="contrib-table"><thead><tr><th>代码</th><th>名称</th><th>分组</th><th>价格毛损益</th><th>分红</th><th>佣金</th><th>滑点</th><th>净贡献</th><th>净贡献占比</th><th>成交</th><th>平仓</th><th>胜率</th><th>回撤区间贡献</th></tr></thead>
              <tbody>{secs.map((x) => { const inDd = ddSecs.find((d) => d.code === x.code); return <tr key={x.code}><td>{x.code}</td><td className="txt">{x.name}</td><td className="txt">{x.group}</td><td className={pnlClass(x.gross_pnl)}>{fmtMoney(x.gross_pnl, 0)}</td><td>{fmtMoney(x.div, 0)}</td><td>{fmtMoney(x.commission, 0)}</td><td>{fmtMoney(x.slippage, 0)}</td><td className={pnlClass(x.net)}><b>{fmtMoney(x.net, 0)}</b></td><td>{fmtPct(x.net / totalNet, 1)}</td><td>{x.n_fills}</td><td>{x.n_closed}</td><td>{x.n_closed ? fmtPct(x.wins / x.n_closed, 1, false) : '—'}</td><td className={inDd ? pnlClass(inDd.net) : ''}>{inDd ? fmtMoney(inDd.net, 0) : '—'}</td></tr>; })}</tbody>
              <tfoot><tr><td colSpan={7}><b>合计（{fmtInt(secs.length)} 只）</b></td><td className={pnlClass(totalNet)}><b>{fmtMoney(totalNet, 2)}</b></td><td>100%</td><td colSpan={4}>未解释差额 {fmtMoney(attr.residual, 4)} · 权益变动 {fmtMoney(attr.equity_change, 2)}</td></tr></tfoot></table>
          </div>
          <div className="tiny" style={{ marginTop: 4 }}>「回撤区间贡献」= 最大回撤区间（{ddEp?.peak_date || '期初'} → {ddEp?.trough_date}，净 {fmtPct(ddEp?.depth, 2, false)}）内该 ETF 的净贡献；区间合计 {fmtMoney(ddTotalLoss, 0)}。平均持仓时间见交易诊断（组合口径 {fmtNum(totalHedge, 1)} 交易日；逐券按闭包 hold_tdays 可在交易流水筛选查看）。</div>
        </div>
        <div className="panel pad">
          <h2 style={{ marginBottom: 6 }}>行业 / 资产分组集中度（全段）</h2>
          <table className="data"><thead><tr><th>分组</th><th>只数</th><th>净贡献</th><th>占比</th><th>隔夜缺口</th><th>佣金+滑点</th></tr></thead><tbody>{groups.map((g) => <tr key={g.group}><td className="txt">{g.group}</td><td>{g.n_codes}</td><td className={pnlClass(g.net)}>{fmtMoney(g.net, 0)}</td><td>{fmtPct(g.share, 1)}</td><td className={pnlClass(g.overnight_gap)}>{fmtMoney(g.overnight_gap, 0)}</td><td>{fmtMoney(g.commission + g.slippage, 0)}</td></tr>)}</tbody></table>
          <h2 style={{ margin: '12px 0 6px' }}>最大回撤区间逐券贡献（亏损来源）</h2>
          <table className="data"><thead><tr><th>代码</th><th>名称</th><th>分组</th><th>净贡献</th><th>占回撤</th><th>隔夜缺口</th></tr></thead><tbody>{ddSecs.map((x) => <tr key={x.code}><td>{x.code}</td><td className="txt">{x.name}</td><td className="txt">{x.group}</td><td className={pnlClass(x.net)}>{fmtMoney(x.net, 0)}</td><td>{ddTotalLoss !== 0 ? fmtPct(x.net / ddTotalLoss, 1, false) : '缺数据'}</td><td className={pnlClass(x.overnight_gap)}>{fmtMoney(x.overnight_gap, 0)}</td></tr>)}</tbody></table>
          <div className="tiny" style={{ marginTop: 4 }}>反事实（剔除重跑、参数扰动）未在本平台运行，列为待接入研究；不显示假设收益。</div>
        </div>
      </div>
      </>)}
      <StrategyDocModal open={docModal.open} onClose={() => setDocModal({ open: false })} initialDocId={docModal.docId} benchmarkDoc={docModal.benchmark || null} />
    </div>
  );
};
