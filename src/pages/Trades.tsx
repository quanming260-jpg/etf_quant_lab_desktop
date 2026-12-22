// 交易流水与诊断：筛选、排序、分页、点击联动（切换 ETF + 执行日 + K 线定位）、CSV 导出；E1/E2 首次分叉、差异订单并排；单笔诊断（MAE/MFE、买入后/卖出后 5/10/20 日表现、连续亏损、持仓时间分布）；策略问题诊断。
import React, { useEffect, useMemo, useState } from 'react';
import { useApp, useTradeModel } from '../state/store';
import { EChart } from '../components/EChart';
import { cls, fmtInt, fmtMoney, fmtNum, fmtPct, pnlClass, downloadText, safeCsvCell } from '../lib/format';
import { go } from '../components/Shell';

const CATS: [string, string][] = [['', '全部记录'], ['buy', '首买成交'], ['add', '加仓成交'], ['sell', '卖出成交'], ['blocked', '未成交 / 预检拦截']];
const SORTS: [string, string][] = [['seq', '序号'], ['exec_date', '执行日'], ['sig_date', '信号日'], ['code', '代码'], ['shares', '份额'], ['exec_px', '成交价'], ['notional', '成交金额'], ['slip_cost', '滑点'], ['closed_pnl', '已实现收益']];

export const Trades: React.FC = () => {
  const { s, dispatch, loadRun, loadDivergence } = useApp();
  const model = useTradeModel();
  const blindView = s.blind ? (s.blindMaxDate || s.date) : null;
  const [cat, setCat] = useState(''); const [code, setCode] = useState(''); const [q, setQ] = useState('');
  const [sort, setSort] = useState('seq'); const [dir, setDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(0); const [ps, setPs] = useState(20);
  useEffect(() => { setPage(0); }, [cat, code, q, sort, dir, s.runId]);
  useEffect(() => { loadDivergence(); }, [loadDivergence]);
  useEffect(() => { const ds = s.dataset; if (!ds || !s.bundle) return; const o = ds.meta.runs.find((r) => r.window === s.bundle!.summary.run.window && r.engine_code !== s.bundle!.summary.run.engine_code); if (o && !ds.bundles[o.run_id]) loadRun(o.run_id); }, [s.dataset, s.bundle, loadRun]);
  // R5：所有 Hook 必须在条件 return 之前调用——深链接 #/trades 刷新时首帧 bundle 尚未就绪，
  // 否则“加载中”分支与数据就绪分支的 Hook 数量不同，会触发 React #310 整页白屏。以下 memo 均对空 model/bundle 安全。
  const filtered = useMemo(() => {
    if (!model) return [];
    let arr = model.orders.filter((o) => (!blindView || (o.exec_date <= blindView && o.sig_date <= blindView)) && (!cat || o.kind === cat) && (!code || o.code === code) && (!q || (o.name.includes(q) || o.reason_label.includes(q) || o.reason.includes(q) || String(o.seq) === q)));
    const val = (o: any) => sort === 'closed_pnl' ? (o.closed?.net_pnl ?? -Infinity) : o[sort] ?? 0;
    arr = [...arr].sort((a, b) => { const va = val(a), vb = val(b); const r = typeof va === 'string' ? (va < vb ? -1 : va > vb ? 1 : 0) : va - vb; return dir === 'asc' ? r : -r; });
    return arr;
  }, [model, cat, code, q, sort, dir, blindView]);
  const holdDist = useMemo(() => { const b = [0, 0, 0, 0, 0, 0]; const cl = model?.closed || []; for (const c of cl) { const h = c.hold_tdays; if (h <= 1) b[0]++; else if (h <= 3) b[1]++; else if (h <= 5) b[2]++; else if (h <= 10) b[3]++; else if (h <= 20) b[4]++; else b[5]++; } return b; }, [model]);
  // 盲盘/全量统一：基于当前（已按 cutDate 截断的）model.closed 与 model.orders 重算，不读取全样本 summary
  const reentries = useMemo(() => {
    if (!s.bundle) return {} as any;
    if (blindView && model) return runReentry(s.bundle.daily.map((d) => d.d), model.orders, model.closed);
    return s.bundle.summary.reentry || {};
  }, [blindView, model, s.bundle]);
  const exits = useMemo<any[]>(() => {
    if (!s.bundle) return [];
    if (blindView && model) return runExitStats(model.closed);
    return s.bundle.summary.exit_reasons || [];
  }, [blindView, model, s.bundle]);
  if (!model || !s.bundle) return <div className="page"><div className="empty-state">加载中…</div></div>;
  const run = s.bundle.summary.run; const summary = s.bundle.summary;
  const datesAll = s.bundle.daily.map((d) => d.d);
  const dirDiv = s.dataset?.divergence?.[run.window];
  const codes = Array.from(new Set(model.orders.filter((o) => !blindView || (o.exec_date <= blindView && o.sig_date <= blindView)).map((o) => o.code)));
  const pages = Math.max(1, Math.ceil(filtered.length / ps));
  const cur = filtered.slice(page * ps, page * ps + ps);
  const toggleSort = (k: string) => { if (sort === k) setDir((d) => (d === 'asc' ? 'desc' : 'asc')); else { setSort(k); setDir(k === 'exec_date' ? 'desc' : 'asc'); } };
  const clickRow = (o: any) => {
    dispatch({ type: 'select_date', date: o.exec_date, locked: true, tradeSeq: o.seq });
    dispatch({ type: 'set_code', code: o.code, tradeSeq: o.seq, roundId: o.round_id ?? null });
    dispatch({ type: 'set_trade', seq: o.seq, roundId: o.round_id ?? null });
    go('overview');
  };
  const exportCsv = () => {
    const head = ['序号', '信号日', '执行日', '代码', '名称', '动作', '方向', '份额', '是否成交', '成交价', '开盘价', '成交金额', '佣金', '滑点成本', '原因/拦截', '排名', '信号RSI'];
    const rows = filtered.map((o) => [o.seq, o.sig_date, o.exec_date, o.code, o.name, o.action, o.side, o.shares, o.filled ? '是' : '否', o.exec_px ?? '', o.open_px ?? '', o.notional, o.comm, o.slip_cost, o.reason_label, o.rank_sig ?? '', o.rsi_sig ?? ''].map(safeCsvCell).join(','));
    downloadText(`orders_${run.run_id}.csv`, [head.join(','), ...rows].join('\n'));
  };
  // 诊断
  const closed = model.closed;
  const sortedClosed = [...closed].sort((a, b) => (a.sell_date < b.sell_date ? -1 : 1));
  let streak = 0, maxStreak = 0; let inStreak = false; let curStreak = 0;
  for (const c of sortedClosed) { if (c.net_pnl < 0) { curStreak++; maxStreak = Math.max(maxStreak, curStreak); if (curStreak > 1) inStreak = true; streak = Math.max(streak, curStreak); } else curStreak = 0; }
  const post = (dir: 'post' | 'entry_post' | 'post_raw', k: 'd5' | 'd10' | 'd20') => { const xs = closed.map((c) => (c as any)[dir]?.[k]).filter((x: any) => x !== null && x !== undefined) as number[]; if (!xs.length) return null; return { n: xs.length, avg: xs.reduce((a, b) => a + b, 0) / xs.length, win: xs.filter((x) => x > 0).length / xs.length }; };
  const pnlByReason: Record<string, { n: number; pnl: number; wins: number }> = {};
  for (const c of closed) { const k = c.exit_category; (pnlByReason[k] = pnlByReason[k] || { n: 0, pnl: 0, wins: 0 }); pnlByReason[k].n++; pnlByReason[k].pnl += c.net_pnl; if (c.win) pnlByReason[k].wins++; }
  const addTag = (t: string) => { const xs = closed.filter((c) => c.add_tag === t); return { n: xs.length, pnl: xs.reduce((a, c) => a + c.net_pnl, 0), win: xs.length ? xs.filter((c) => c.win).length / xs.length : null }; };
  const blocks: Record<string, number> = {}; for (const o of model.orders.filter((x) => !blindView || (x.exec_date <= blindView && x.sig_date <= blindView))) if (!o.filled) { const k = o.reason.startsWith('qdii') ? 'QDII 预检拦截' : o.reason; blocks[k] = (blocks[k] || 0) + 1; }
  const topMfe = [...closed].sort((a, b) => (b.mfe ?? -1e18) - (a.mfe ?? -1e18))[0]; const worstMae = [...closed].sort((a, b) => (a.mae ?? 1e18) - (b.mae ?? 1e18))[0];
  // 盲盘/全量统一：以下诊断统计全部基于当前 model.closed / model.orders（已按 cutDate 截断）现场计算，
  // 不读取全样本指标汇总与 run 级计数，盲盘下不会泄露未来
  const closedPnls = closed.map((c) => c.net_pnl);
  const winPnls = closedPnls.filter((x) => x > 0); const lossPnls = closedPnls.filter((x) => x < 0);
  const avgWin = winPnls.length ? winPnls.reduce((a, b) => a + b, 0) / winPnls.length : null;
  const avgLoss = lossPnls.length ? lossPnls.reduce((a, b) => a + b, 0) / lossPnls.length : null;
  const plr = avgWin !== null && avgLoss !== null && avgLoss !== 0 ? avgWin / Math.abs(avgLoss) : null;
  const bestTrade = closedPnls.length ? Math.max(...closedPnls) : null;
  const worstTrade = closedPnls.length ? Math.min(...closedPnls) : null;
  const holdSorted = closed.map((c) => c.hold_tdays).filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
  const avgHold = holdSorted.length ? holdSorted.reduce((a, b) => a + b, 0) / holdSorted.length : null;
  const medianHold = holdSorted.length ? quantileSorted(holdSorted, 0.5) : null;
  const filledOrders = model.orders.filter((o) => o.filled);
  const commSum = model.orders.reduce((a, o) => a + (o.comm || 0), 0);
  const slipSum = model.orders.reduce((a, o) => a + (o.slip_cost || 0), 0);
  const frictionSum = commSum + slipSum;
  const dailyCut = blindView ? s.bundle.daily.filter((d) => d.d <= blindView) : s.bundle.daily;
  const eqEnd = dailyCut.length ? dailyCut[dailyCut.length - 1].eq : run.capital;
  const blockTotal = Object.values(blocks).reduce((a, b) => a + b, 0);
  const holdOpt = { animation: false, grid: { left: 36, right: 10, top: 14, bottom: 22 }, tooltip: { show: false }, xAxis: { type: 'category', data: ['1日', '2-3日', '4-5日', '6-10日', '11-20日', '>20日'], axisLabel: { color: '#9aaabb', fontSize: 10 } }, yAxis: { type: 'value', axisLabel: { color: '#7d8ca0', fontSize: 10 }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } }, series: [{ type: 'bar', data: holdDist, itemStyle: { color: '#6f9cf5' }, barMaxWidth: 28 }] };
  return (
    <div className="page" data-testid="page-trades">
      {blindView && <div className="alert-strip warn" data-testid="trades-blind-banner">盲盘模式：仅展示执行日与信号日均 ≤ {blindView} 的订单；之后才卖出的记录不计入已平仓与前瞻表现。</div>}
      <div className="page-head"><h1>交易流水</h1><span className="tag gold">{run.engine_label}</span><span className="tag">{run.window_label}</span><span className="tag dim">{run.run_id}</span><span className="sp" /><button onClick={exportCsv} data-testid="export-orders">导出当前筛选 CSV</button></div>
      <div className="panel pad">
        <div className="row wrap" style={{ marginBottom: 8 }}>
          <select value={cat} onChange={(e) => setCat(e.target.value)} data-testid="order-cat"><option value="">全部分类</option>{CATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <select value={code} onChange={(e) => setCode(e.target.value)} data-testid="order-code"><option value="">全部 ETF</option>{codes.map((c) => { const nm = model.orders.find((o) => o.code === c)?.name; return <option key={c} value={c}>{c} {nm}</option>; })}</select>
          <input type="search" placeholder="搜索名称 / 原因 / 序号" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 170 }} data-testid="order-search" />
          <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="排序字段">{SORTS.map(([k, l]) => <option key={k} value={k}>排序：{l}</option>)}</select>
          <button onClick={() => setDir((d) => (d === 'asc' ? 'desc' : 'asc'))}>{dir === 'asc' ? '↑ 升序' : '↓ 降序'}</button>
          <span className="tag dim">{filtered.length} / {model.orders.length} 条</span>
          <span className="sp" />
          <span className="tiny">页大小</span>
          <select value={ps} onChange={(e) => { setPs(+e.target.value); setPage(0); }} data-testid="order-ps">{[10, 20, 50, 100].map((x) => <option key={x} value={x}>{x}</option>)}</select>
        </div>
        <div className="scroll thin" style={{ maxHeight: 520 }}>
          <table className="data" data-testid="orders-table">
            <thead><tr>
              {([['seq', '#'], ['sig_date', '信号日'], ['exec_date', '执行日'], ['code', '标的'], ['', '动作'], ['shares', '份额'], ['', '是否成交'], ['exec_px', '成交价'], ['', '成交金额'], ['', '佣金'], ['slip_cost', '滑点'], ['closed_pnl', '已实现收益 / 收益率'], ['', '原因 / 拦截']] as [string, string][]).map(([k, l], i) => <th key={i} className={k ? 'click' : ''} style={{ cursor: k ? 'pointer' : 'default' }} onClick={() => k && toggleSort(k)} title={k ? '点击排序' : ''}>{l}{sort === k ? (dir === 'asc' ? ' ↑' : ' ↓') : ''}</th>)}
            </tr></thead>
            <tbody>
              {cur.map((o) => (
                <tr key={o.seq} className={cls('click', s.tradeSeq === o.seq && 'active')} onClick={() => clickRow(o)} data-testid={`order-row-${o.seq}`} data-kind={o.kind}>
                  <td>{o.seq}</td><td>{o.sig_date}</td><td>{o.exec_date}</td><td>{o.code} <span className="mut">{o.name}</span></td>
                  <td><span className={`act ${o.kind}`}>{o.action}</span></td><td>{o.filled ? fmtInt(o.shares) : '—'}</td><td>{o.filled ? '是' : '否'}</td><td>{o.filled ? fmtNum(o.exec_px, 5) : '—'}</td><td>{o.filled ? fmtMoney(o.notional) : '—'}</td><td>{fmtMoney(o.comm)}</td><td>{fmtMoney(o.slip_cost)}</td>
                  <td className={o.closed ? pnlClass(o.closed.net_pnl) : ''}>{o.closed ? `${fmtMoney(o.closed.net_pnl)} · ${fmtPct(o.closed.ret_pct / 100)}` : o.filled && o.side === 'SELL' ? '缺数据' : '—'}</td>
                  <td className="txt" style={{ textAlign: 'left', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis' }} title={o.reason_label + ' · 原始：' + o.reason}>{o.reason_label}</td>
                </tr>
              ))}
              {cur.length === 0 && <tr><td colSpan={13} className="txt mut" style={{ textAlign: 'center', padding: 20 }}>没有符合条件的记录</td></tr>}
            </tbody>
          </table>
        </div>
        <div className="row" style={{ marginTop: 8 }}>
          <span className="tiny" data-testid="page-info">共 {filtered.length} 条 · 第 {page + 1} / {pages} 页 · 点击任意行自动切换到对应 ETF、执行日期并定位 K 线</span><span className="sp" />
          <button disabled={page === 0} onClick={() => setPage((p) => p - 1)} data-testid="page-prev">上一页</button>
          <button disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)} data-testid="page-next">下一页</button>
        </div>
      </div>

      {/* E1/E2 并排对比 */}
      {!blindView && dirDiv && s.dataset?.bundles[dirDiv.e2_run_id] && s.dataset?.bundles[dirDiv.e1_run_id] && (
        <div className="panel pad" style={{ marginTop: 8 }} data-testid="e1e2-compare">
          <div className="row wrap" style={{ marginBottom: 6 }}><h2>E1 / E2 并排对比（{dirDiv.window === 'primary_2022_2026' ? '2022 主段' : '2018 长周期'}）</h2><span className="tag dim">同一策略 v2.3.1 · 两种数据/执行口径，不是双引擎</span><span className="sp" /><span className="tiny">首次持仓分叉：{dirDiv.first_hold_diff?.date || '—'} · 差异订单 仅E1 {dirDiv.orders.only_e1} / 仅E2 {dirDiv.orders.only_e2}（列出 {dirDiv.orders.diff_listed}）</span></div>
          <div className="row wrap" style={{ gap: '4px 18px', fontSize: 12, marginBottom: 6 }}>
            {([['final_equity', '期末权益', 'money'], ['cagr', '年化', 'pct'], ['mdd', '最大回撤', 'pct'], ['sharpe', '夏普', 'num2'], ['calmar', '卡玛', 'num2'], ['win_rate', '胜率', 'pct'], ['plr', '盈亏比', 'num2'], ['avg_position', '平均仓位', 'pct'], ['flat_days', '空仓天数', 'int'], ['commission', '佣金', 'money'], ['slippage', '滑点', 'money'], ['n_filled', '成交笔数', 'int']] as const).map(([k, l, f]) => {
              const e1 = dirDiv.side_by_side.e1[k] as number | null; const e2 = dirDiv.side_by_side.e2[k] as number | null;
              const fm = (v: number | null) => (v === null || v === undefined ? '缺数据' : f === 'money' ? fmtMoney(v) : f === 'pct' ? fmtPct(v, 2, false) : f === 'int' ? fmtInt(v) : fmtNum(v, 2));
              return <span key={k}>{l}：<span className="mono blue">{fm(e1)}</span> <span className="mut">vs</span> <span className="mono gold">{fm(e2)}</span></span>;
            })}
          </div>
          <div className="scroll thin" style={{ maxHeight: 220 }}><table className="data"><thead><tr><th>仅</th><th>信号日</th><th>执行日</th><th>标的</th><th>动作</th><th>份额</th><th>成交</th><th>成交价</th><th>原因</th></tr></thead><tbody>{dirDiv.diff_orders.slice(0, 120).map((d, i) => <tr key={i}><td className={d.only === 'E1' ? 'blue' : 'gold'}>{d.only}</td><td>{d.sig_date}</td><td>{d.exec_date}</td><td>{d.code} {d.name}</td><td className="txt">{d.action}</td><td>{fmtInt(d.shares)}</td><td>{d.filled ? '是' : '否'}</td><td>{d.exec_px !== null ? fmtNum(d.exec_px, 4) : '—'}</td><td className="txt" title={d.reason_label} style={{ maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.reason_label}</td></tr>)}</tbody></table></div>
          <div className="tiny" style={{ marginTop: 4 }}>首次分叉日：{dirDiv.first_hold_diff?.date}（E1 持仓 {dirDiv.first_hold_diff?.e1_pos.map((p) => p.c + ':' + p.q).join(' / ')}；E2 持仓 {dirDiv.first_hold_diff?.e2_pos.map((p) => p.c + ':' + p.q).join(' / ')}）。</div>
        </div>
      )}

      {/* 单笔交易诊断 */}
      <div className="two" style={{ marginTop: 8 }}>
        <div className="panel pad" data-testid="trade-diag">
          <h2 style={{ marginBottom: 6 }}>单笔交易诊断（已平仓 {closed.length} 笔）</h2>
          <div className="kv">
            <div>平均盈利 / 平均亏损</div><div data-testid="diag-avg-win-loss"><span className="up">{fmtMoney(avgWin)}</span> / <span className="down">{fmtMoney(avgLoss)}</span></div>
            <div>盈亏比</div><div data-testid="diag-plr">{fmtNum(plr, 2)}</div>
            <div>最大盈利交易 / 最大亏损交易</div><div data-testid="diag-best-worst"><span className="up">{fmtMoney(bestTrade)}</span> / <span className="down">{fmtMoney(worstTrade)}</span></div>
            <div>最长连续亏损</div><div>{maxStreak} 笔</div>
            <div>平均 / 中位持有</div><div data-testid="diag-hold">{fmtNum(avgHold, 1)} / {fmtNum(medianHold, 1)} 交易日</div>
            <div>最大浮盈 MFE（收盘起）/ 最大浮亏 MAE</div><div><span className="up">{topMfe?.mfe !== undefined && topMfe?.mfe !== null ? fmtMoney(topMfe.mfe) : '缺数据'}</span> / <span className="down">{worstMae?.mae !== undefined && worstMae?.mae !== null ? fmtMoney(worstMae.mae) : '缺数据'}</span></div>
            <div>MAE/MFE 口径</div><div className="txt" style={{ textAlign: 'left' }}>按每笔买入投入现金 ×（当日总回报价 / 买入日总回报价 − 1）逐日求和（无量纲净值比，免疫拆分/分红/复权倍数）；买入执行日起计入；非退出日代入当日原始高/低/收，退出日仅用开盘成交价、不读退出日 H/L/C；mae_from_close 为收盘序列最大浮亏。</div>
          </div>
          <table className="data" style={{ marginTop: 8 }} data-testid="post-table"><thead><tr><th>事件后表现（总回报，含拆分分红；{blindView ? `盲盘≤${blindView}` : '完整历史'}）</th><th>样本</th><th>平均收益</th><th>上涨占比</th><th>原始价变化均值（仅参考）</th></tr></thead><tbody>
            {([['d5', '买入后 5 日'], ['d10', '买入后 10 日'], ['d20', '买入后 20 日']] as const).map(([k, l]) => { const x = post('entry_post', k); return <tr key={k}><td className="txt">{l}</td><td>{x?.n ?? 0}</td><td className={pnlClass(x?.avg)}>{x ? fmtPct(x.avg) : '缺数据'}</td><td>{x ? fmtPct(x.win, 1, false) : '缺数据'}</td><td className="mut">—</td></tr>; })}
            {([['d5', '卖出后 5 日'], ['d10', '卖出后 10 日'], ['d20', '卖出后 20 日']] as const).map(([k, l]) => { const x = post('post', k); const xr = post('post_raw', k); return <tr key={k}><td className="txt">{l}</td><td>{x?.n ?? 0}</td><td className={pnlClass(x?.avg)}>{x ? fmtPct(x.avg) : '缺数据'}</td><td>{x ? fmtPct(x.win, 1, false) : '缺数据'}</td><td className="mut">{xr ? fmtPct(xr.avg) + `（n=${xr.n}）` : '缺数据'}</td></tr>; })}
          </tbody></table>
          <div className="tiny" style={{ marginTop: 4 }}>默认口径：总回报信号价（含拆分与分红再投）序列，按该 ETF 自身交易日严格前进 N 根；样本末不足 N 日或盲盘截止后不足的返回 null（不计入、显示缺数据）。「原始价变化」仅列示不做跨拆分比较（拆分会造成虚假暴跌，如 513100 2022-01-07 −80.45% 实际总回报约 −2.27%）。</div>
        </div>
        <div className="panel pad">
          <h2 style={{ marginBottom: 6 }}>持仓时间分布（已平仓笔数）</h2>
          <EChart option={holdOpt} height={170} />
          <h3 style={{ margin: '6px 0 4px' }}>买入阶段与已平仓净损益</h3>
          <table className="data"><thead><tr><th>阶段</th><th>笔数</th><th>净损益</th><th>胜率</th></tr></thead><tbody>
            {([['profit', '浮盈加仓'], ['rsi2', 'RSI(2)<15 加仓'], ['none', '首批建仓']] as const).map(([k, l]) => { const x = addTag(k); return <tr key={k}><td className="txt">{l}</td><td>{x.n}</td><td className={pnlClass(x.pnl)}>{fmtMoney(x.pnl, 0)}</td><td>{x.win === null ? '缺数据' : fmtPct(x.win, 1, false)}</td></tr>; })}
          </tbody></table>
          <h3 style={{ margin: '8px 0 4px' }}>退出类别</h3>
          <table className="data"><thead><tr><th>退出类别</th><th>笔数</th><th>净损益</th><th>胜率</th></tr></thead><tbody>{Object.entries(pnlByReason).map(([k, v]) => <tr key={k}><td className="txt">{k}</td><td>{v.n}</td><td className={pnlClass(v.pnl)}>{fmtMoney(v.pnl, 0)}</td><td>{fmtPct(v.wins / v.n, 1, false)}</td></tr>)}</tbody></table>
        </div>
      </div>

      <div className="panel pad" style={{ marginTop: 8 }}>
        <h2 style={{ marginBottom: 6 }}>策略问题诊断（真实数据可复核项；反事实项目列为待接入研究）{blindView ? ' · 盲盘模式：逐笔统计基于截断后的已平仓与订单' : ''}</h2>
        <div className="three">
          <div>
            <h3>连续止损</h3>
            <p className="note">最长连续亏损 {maxStreak} 笔；移动止损（trail_dd8）平仓 {exits.find((x) => x.category === '移动止损')?.count ?? 0} 笔，净损益 {fmtMoney(exits.find((x) => x.category === '移动止损')?.net_pnl ?? 0, 0)}。连续止损段内再次入场属于规则重启，不做人为剔除。</p>
            <h3 style={{ marginTop: 8 }}>滑点与手续费磨损</h3>
            <p className="note" data-testid="friction-note">佣金 {fmtMoney(commSum)}（{filledOrders.length} × ¥0.30）；滑点 {fmtMoney(slipSum)}；合计 {fmtMoney(frictionSum)}，相当于期末权益的 {fmtPct(eqEnd ? frictionSum / eqEnd : 0, 1, false)}、累计收益的 {fmtPct(eqEnd - run.capital !== 0 ? frictionSum / (eqEnd - run.capital) : 0, 1, false)}。</p>
            <h3 style={{ marginTop: 8 }}>拒单统计</h3>
            <table className="data"><thead><tr><th>原因</th><th>次数</th></tr></thead><tbody>{Object.entries(blocks).sort((a, b) => b[1] - a[1]).map(([k, v]) => <tr key={k}><td className="txt">{k}</td><td>{v}</td></tr>)}<tr><td className="txt"><b>合计</b></td><td data-testid="block-total"><b>{blockTotal}</b></td></tr></tbody></table>
          </div>
          <div>
            <h3>快速重入（卖出后 N 交易日内同券再买）</h3>
            <table className="data"><thead><tr><th>窗口</th><th>次数</th><th>已平仓</th><th>净损益</th><th>胜率</th></tr></thead><tbody>{['1', '5', '10', '20'].map((k) => { const x = reentries[k]; return x ? <tr key={k}><td>{k} 日</td><td>{x.count}</td><td>{x.matched_closed}</td><td className={pnlClass(x.net_pnl)}>{fmtMoney(x.net_pnl, 0)}</td><td>{fmtPct(x.win_rate, 1, false)}</td></tr> : null; })}</tbody></table>
            <h3 style={{ marginTop: 8 }}>持仓重合 / 集中风险（按组内平仓净损益）</h3>
            <table className="data"><thead><tr><th>分组</th><th>成交</th><th>平仓</th></tr></thead><tbody>{Object.entries(closed.reduce((acc: Record<string, number>, c) => { const g = s.dataset?.bars[c.code]?.group || '其他'; acc[g] = (acc[g] || 0) + 1; return acc; }, {})).map(([g, n]) => <tr key={g}><td className="txt">{g}</td><td>{n}</td><td>{fmtPct(n / Math.max(1, closed.length), 1, false)}</td></tr>)}</tbody></table>
          </div>
          <div>
            <h3>待接入研究项目（无反事实重跑，不显示假设收益）</h3>
            <ul className="note" style={{ paddingLeft: 16, margin: '4px 0' }}>
              <li>弱信号占用强信号仓位：需逐日排名信号与槽位候选记录（当前文件仅保留成交/拦截记录）→ 待接入</li>
              <li>错失交易（槽位已满/现金不足的候选委托）：仅统计已有拦截/未成交记录，其余候选未输出 → 待接入</li>
              <li>震荡行情反复交易的回溯标签：需定义震荡区间后重跑归因 → 待接入（快速重入口径已列于左侧）</li>
              <li>拆分、分红对策略的影响：由 E1/E2 复权口径差异（±pp）与账本分红记录体现，单独反事实 → 待接入</li>
              <li>N 日延迟、滑点翻倍等压力情景：见「版本快照」中冻结汇总表（E2_slip_0.20 / E2_delay_T2_frozen / E2_slip0.20_plus_T2，20 万）</li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
};

function runExitStats(closed: any[]) { const m: Record<string, { category: string; count: number; net_pnl: number; wins: number; win_rate: number | null; reasons: string[] }> = {}; for (const c of closed) { const k = c.exit_category || '其他'; if (!m[k]) m[k] = { category: k, count: 0, net_pnl: 0, wins: 0, win_rate: null, reasons: [] }; m[k].count++; m[k].net_pnl += c.net_pnl; if (c.net_pnl > 0) m[k].wins++; m[k].reasons.push(c.exit_reason); } return Object.values(m).map((x) => ({ ...x, win_rate: x.count ? x.wins / x.count : null })).sort((a, b) => b.count - a.count); }
function runReentry(dates: string[], orders: any[], closed: any[]) { const idx = new Map(dates.map((d, i) => [d, i])); const sells: Record<string, number[]> = {}; for (const o of orders) if (o.filled && o.side === 'SELL') { const i = idx.get(o.exec_date); if (i !== undefined) (sells[o.code] = sells[o.code] || []).push(i); } const cm: Record<string, any[]> = {}; for (const c of closed) (cm[c.code + '|' + c.buy_date] = cm[c.code + '|' + c.buy_date] || []).push(c); const out: Record<string, any> = {}; for (const n of [1, 5, 10, 20]) { let count = 0, pnl = 0, wins = 0, matched = 0; for (const o of orders) { if (!o.filled || o.side !== 'BUY') continue; const bi = idx.get(o.exec_date); if (bi === undefined) continue; if (!(sells[o.code] || []).some((s2) => s2 < bi && bi - s2 <= n)) continue; count++; const cl = cm[o.code + '|' + o.exec_date] || []; if (cl.length) { matched++; const p = cl.reduce((a, x) => a + x.net_pnl, 0); pnl += p; if (p > 0) wins++; } } out[String(n)] = { count, matched_closed: matched, net_pnl: pnl, wins, win_rate: matched ? wins / matched : null }; } return out; }
function quantileSorted(xs: number[], q: number): number | null { if (!xs.length) return null; const pos = (xs.length - 1) * q; const lo = Math.floor(pos), hi = Math.ceil(pos); return lo === hi ? xs[lo] : xs[lo] + (xs[hi] - xs[lo]) * (pos - lo); }
