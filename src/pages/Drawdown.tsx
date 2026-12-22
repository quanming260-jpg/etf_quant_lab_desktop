// 回撤复盘：最深互不重叠回撤（可点击）、峰谷修复（修复日或未修复）、交易日/自然日、金额、逐券损益、行业重合、隔夜缺口、止损、快速重入与费用、未解释差额；无字段时标“缺数据”。
import React, { useEffect, useState } from 'react';
import { useApp, useTradeModel } from '../state/store';
import { EChart } from '../components/EChart';
import { cls, fmtInt, fmtMoney, fmtPct, pnlClass } from '../lib/format';
import { go } from '../components/Shell';

export const Drawdown: React.FC = () => {
  const { s, dispatch, loadRun } = useApp();
  const blindView = s.blind ? (s.blindMaxDate || s.date) : null;
  const bundle = s.bundle; const daily = bundle?.daily || []; const summary = bundle?.summary;
  const episodes = summary?.drawdowns || [];
  const [sel, setSel] = useState<number>(1);
  useEffect(() => { setSel(1); }, [s.runId]);
  // 预加载同窗口另一引擎的 E1/E2 分叉信息
  useEffect(() => { const ds = s.dataset; if (!ds || !bundle) return; const o = ds.meta.runs.find((r) => r.window === bundle.summary.run.window && r.engine_code !== bundle.summary.run.engine_code); if (o && !ds.bundles[o.run_id]) loadRun(o.run_id); }, [s.dataset, bundle, loadRun]);
  if (!bundle || !summary) return <div className="page"><div className="empty-state">加载中…</div></div>;
  const run = summary.run;
  const ep = episodes.find((e) => e.rank === sel) || episodes[0];
  const ds = s.dataset!;
  const div = ds.divergence?.[run.window];
  const locate = (e: typeof ep) => { dispatch({ type: 'select_date', date: e.trough_date, locked: true }); go('overview'); setTimeout(() => dispatch({ type: 'nav_to_kline' }), 30); };
  const peakDate = ep.peak_date || run.start; const peakIdx = ep.peak_is_initial ? -1 : ep.peak_idx; const tIdx = ep.trough_idx;
  const path = daily.slice(Math.max(0, peakIdx), (ep.recovery_idx ?? Math.min(daily.length - 1, tIdx + 20)) + 1).map((d) => d.d);
  const eqPath = daily.slice(Math.max(0, peakIdx), (ep.recovery_idx ?? Math.min(daily.length - 1, tIdx + 20)) + 1).map((d) => d.eq);
  const opt = path.length ? {
    animation: false, grid: { left: 62, right: 20, top: 20, bottom: 24 },
    tooltip: { trigger: 'axis', confine: true, backgroundColor: 'rgba(15,21,31,.96)', borderColor: '#2d394b', textStyle: { color: '#e6edf6', fontSize: 11, fontFamily: 'JetBrains Mono, monospace' } },
    xAxis: { type: 'category', data: path, axisLabel: { color: '#7d8ca0', fontSize: 10, fontFamily: 'JetBrains Mono, monospace' } },
    yAxis: { scale: true, position: 'right', axisLabel: { color: '#7d8ca0', fontSize: 10, formatter: (v: number) => (v / 10000).toFixed(0) + '万' }, splitLine: { lineStyle: { color: 'rgba(45,57,75,.5)' } } },
    series: [{ type: 'line', name: '权益', data: eqPath, showSymbol: false, lineStyle: { color: '#ff6b6b', width: 1.6 }, areaStyle: { color: 'rgba(255,93,93,.08)' }, markPoint: { symbol: 'pin', symbolSize: 34, label: { fontSize: 9, color: '#fff', formatter: (p: any) => String(p.name) }, data: [{ name: '峰', coord: [ep.peak_is_initial ? 0 : Math.max(0, ep.peak_idx - Math.max(0, peakIdx)), eqPath[ep.peak_is_initial ? 0 : ep.peak_idx - Math.max(0, peakIdx)]], itemStyle: { color: '#f2c14e' } }, { name: '谷', coord: [tIdx - Math.max(0, peakIdx), eqPath[tIdx - Math.max(0, peakIdx)]], itemStyle: { color: '#ff5d5d' } }, ...(ep.recovered && ep.recovery_idx !== null ? [{ name: '修', coord: [ep.recovery_idx - Math.max(0, peakIdx), eqPath[ep.recovery_idx - Math.max(0, peakIdx)]], itemStyle: { color: '#2dd4a7' } }] : [])] } }],
  } : {};
  const epAttrs = episodes.map((e) => ({
    rank: e.rank, depth: (e.depth * 100).toFixed(2) + '%', peak: e.peak_date || '期初本金', trough: e.trough_date, recovery: e.recovered ? e.recovery_date : '未修复', td_pt: e.td_peak_trough, cd_pt: e.cd_peak_trough, td_r: e.td_trough_recovery ?? '—', td_tot: e.td_peak_recovery ?? '—', cd_tot: e.cd_peak_recovery ?? '—', amount: e.amount,
  }));
  const a = ep.attribution;
  return (
    <div className="page" data-testid="page-drawdown">
      {blindView && <div className="alert-strip warn" data-testid="blind-guard">盲盘模式开启中（截止 {blindView}）：本页使用完整历史回撤/逐券归因，可能包含该日期之后的信息，已暂停展示；请先退出盲盘（总览页）或前往总览查看截断后的回撤。</div>}
      {blindView ? null : <>
      <div className="page-head"><h1>回撤复盘</h1><span className="tag gold">{run.engine_label}</span><span className="tag">{run.window_label}</span><span className="tag dim">{run.run_id}</span><span className="sp" /><button onClick={() => locate(ep)} className="primary" data-testid="locate-trough">在回测总览定位谷底 {ep.trough_date} →</button></div>
      <div className="two" style={{ gridTemplateColumns: 'minmax(0,1.5fr) minmax(0,1fr)' }}>
        <div className="panel">
          <div className="mini-head"><h2>最深互不重叠回撤区间（按深度排序，共 {episodes.length} 段）</h2><span className="sp" /><span className="tiny">点击行查看归因；回到创新高即重置新区间</span></div>
          <div className="scroll thin" style={{ maxHeight: 300 }}>
            <table className="data" data-testid="episodes-table"><thead><tr><th>#</th><th>峰值日</th><th>谷底日</th><th>修复日</th><th>深度</th><th>峰→谷(交易日/自然日)</th><th>谷→修复(交易日)</th><th>持续(交易日)</th><th>回撤金额</th><th>修复状态</th></tr></thead>
              <tbody>{epAttrs.map((e) => <tr key={e.rank} className={cls('click', e.rank === sel && 'active')} onClick={() => setSel(e.rank)} data-testid={`ep-${e.rank}`}><td>{e.rank}</td><td>{e.peak}</td><td>{e.trough}</td><td>{e.recovery}</td><td className="down">{e.depth}</td><td>{e.td_pt} / {e.cd_pt}</td><td>{e.td_r}</td><td>{e.td_tot}</td><td>{fmtMoney(e.amount, 0)}</td><td>{e.recovery === '未修复' ? <span className="tag bad">期末未修复</span> : <span className="tag ok">已修复</span>}</td></tr>)}</tbody></table>
          </div>
        </div>
        <div className="panel pad">
          <h2 style={{ marginBottom: 6 }}>区间 #{ep.rank} · {peakDate} → {ep.trough_date} · 深度 <span className="down mono">{fmtPct(ep.depth, 2, false)}</span></h2>
          <div className="kv" data-testid="ep-kv">
            <div>峰值权益（{ep.peak_is_initial ? '期初本金' : ep.peak_date}）</div><div>{fmtMoney(ep.peak_equity)}</div>
            <div>谷底权益（{ep.trough_date}）</div><div>{fmtMoney(ep.trough_equity)}</div>
            <div>回撤金额</div><div className="down">{fmtMoney(ep.amount, 2)}</div>
            <div>持续交易日（峰→谷 / 峰→修复）</div><div>{ep.td_peak_trough} / {ep.td_peak_recovery ?? '未修复'}</div>
            <div>自然日（峰→谷 / 峰→修复）</div><div>{ep.cd_peak_trough} / {ep.cd_peak_recovery ?? '未修复'}</div>
            <div>修复日</div><div>{ep.recovered ? ep.recovery_date : '期末未修复'}</div>
            <div>修复所需交易日（谷→修复）</div><div>{ep.td_trough_recovery ?? '—'} 交易日 / {ep.cd_trough_recovery ?? '—'} 自然日</div>
            <div>区间委托 / 成交</div><div>{a ? `${a.n_orders} / ${a.n_filled}` : '缺数据'}</div>
          </div>
          {ep.rank <= 10 && <><div className="tiny" style={{ marginTop: 6 }}>走势：峰值 → 谷底{ep.recovered ? ' → 修复' : '（未修复，展示谷底后 20 交易日）'}</div><EChart option={opt} height={150} /></>}
        </div>
      </div>

      {a ? (
        <>
          <div className="three" style={{ marginTop: 8 }}>
            <div className="panel pad">
              <h3 style={{ marginBottom: 6 }}>损益合计与账户变动对齐</h3>
              <div className="kv" data-testid="attr-align">
                <div>区间账户权益变动</div><div>{fmtMoney(a.equity_change, 2)}</div>
                <div>价格毛损益（含隔夜缺口）</div><div>{fmtMoney(a.by_security.reduce((x, r) => x + r.gross_pnl, 0), 2)}</div>
                <div>分红应收增项</div><div>{fmtMoney(a.dividends, 2)}</div>
                <div>佣金</div><div className="down">−{fmtMoney(a.fees.commission, 2)}</div>
                <div>滑点成本（成交价已含，仅列示）</div><div className="down">−{fmtMoney(a.fees.slippage, 2)}</div>
                <div><b>归因合计（毛损益+分红−佣金−滑点）</b></div><div><b>{fmtMoney(a.attributed, 2)}</b></div>
                <div>未解释差额（未知）</div><div>{fmtMoney(a.residual, 4)}</div>
                <div>对齐校验</div><div>{a.alignment_ok ? <span className="tag ok">合计 + 差额 = 账户变动</span> : <span className="tag bad">未对齐</span>}</div>
              </div>
              <div className="tiny" style={{ marginTop: 6 }}>逐日损益合计与账户变动对齐；拆分日按折算后价格计算，不产生虚假缺口。无反事实重跑，不显示任何假设收益。</div>
            </div>
            <div className="panel pad">
              <h3 style={{ marginBottom: 6 }}>隔夜损失 · 止损 · 快速重入 · 费用</h3>
              <div className="kv">
                <div>隔夜缺口合计（开盘−前收）</div><div className={pnlClass(a.overnight_gap)}>{fmtMoney(a.overnight_gap, 2)}</div>
                <div>其中负向隔夜缺口合计</div><div className="down">{fmtMoney(a.overnight_gap_negative, 2)}</div>
                <div>交易日/开盘日内损益</div><div>{fmtMoney(a.equity_change - a.dividends + a.fees.total - a.overnight_gap, 2)}</div>
                <div>移动止损平仓笔数 / 净损益</div><div>{a.stop_loss.count} 笔 / <span className={pnlClass(a.stop_loss.net_pnl)}>{fmtMoney(a.stop_loss.net_pnl, 2)}</span></div>
                <div>快速重入（卖出后 10 交易日内再买）</div><div>{a.quick_reentry.count} 次（{a.quick_reentry.matched_closed} 次已平仓）</div>
                <div>快速重入已平仓净损益</div><div className={pnlClass(a.quick_reentry.net_pnl)}>{fmtMoney(a.quick_reentry.net_pnl, 2)}</div>
                <div>费用合计（佣金+滑点）</div><div className="down">{fmtMoney(a.fees.total, 2)}</div>
              </div>
            </div>
            <div className="panel pad">
              <h3 style={{ marginBottom: 6 }}>退出原因分布（区间内已平仓）</h3>
              {a.exit_reasons.length ? <table className="data"><thead><tr><th>退出类别</th><th>笔数</th><th>净损益</th><th>胜率</th></tr></thead><tbody>{a.exit_reasons.map((x) => <tr key={x.category}><td className="txt">{x.category}</td><td>{x.count}</td><td className={pnlClass(x.net_pnl)}>{fmtMoney(x.net_pnl, 0)}</td><td>{fmtPct(x.win_rate, 1, false)}</td></tr>)}</tbody></table> : <div className="muted-box">区间内无已平仓记录 · 缺数据</div>}
              <h3 style={{ margin: '10px 0 4px' }}>行业重合（前一交易日收盘同时持有 ≥2 只）</h3>
              {a.industry_overlap.length ? <table className="data"><thead><tr><th>分组</th><th>标的</th><th>重合交易日</th><th>组内净损益</th></tr></thead><tbody>{a.industry_overlap.map((x) => <tr key={x.group}><td className="txt">{x.group}</td><td>{x.codes.join(' / ')}</td><td>{x.overlap_days}</td><td className={pnlClass(x.group_net)}>{fmtMoney(x.group_net, 0)}</td></tr>)}</tbody></table> : <div className="tiny">区间内无同组 ≥2 只同时持有</div>}
            </div>
          </div>
          <div className="two" style={{ marginTop: 8 }}>
            <div className="panel pad">
              <h3 style={{ marginBottom: 6 }}>逐券损益归因（区间内）</h3>
              <table className="data" data-testid="ep-sec-table"><thead><tr><th>代码</th><th>名称</th><th>分组</th><th>价格毛损益</th><th>隔夜缺口</th><th>分红</th><th>佣金</th><th>滑点</th><th>净贡献</th><th>成交</th><th>平仓</th></tr></thead>
                <tbody>{a.by_security.map((r) => <tr key={r.code}><td>{r.code}</td><td className="txt">{r.name}</td><td className="txt">{r.group}</td><td className={pnlClass(r.gross_pnl)}>{fmtMoney(r.gross_pnl, 0)}</td><td className={pnlClass(r.overnight_gap)}>{fmtMoney(r.overnight_gap, 0)}</td><td>{fmtMoney(r.div, 0)}</td><td>{fmtMoney(r.commission, 0)}</td><td>{fmtMoney(r.slippage, 0)}</td><td className={pnlClass(r.net)}><b>{fmtMoney(r.net, 0)}</b></td><td>{r.n_fills}</td><td>{r.n_closed}</td></tr>)}</tbody>
                <tfoot><tr><td colSpan={8}><b>合计</b></td><td className={pnlClass(a.attributed)}><b>{fmtMoney(a.attributed, 0)}</b></td><td colSpan={2}>未解释 {fmtMoney(a.residual, 2)}</td></tr></tfoot></table>
            </div>
            <div className="panel pad">
              <h3 style={{ marginBottom: 6 }}>分组归因（行业/资产重合）</h3>
              <table className="data"><thead><tr><th>分组</th><th>只数</th><th>价格毛损益</th><th>隔夜缺口</th><th>佣金+滑点</th><th>净贡献</th><th>净贡献占比</th></tr></thead>
                <tbody>{a.by_group.map((g) => <tr key={g.group}><td className="txt">{g.group}</td><td>{g.n_codes}</td><td className={pnlClass(g.gross_pnl)}>{fmtMoney(g.gross_pnl, 0)}</td><td className={pnlClass(g.overnight_gap)}>{fmtMoney(g.overnight_gap, 0)}</td><td>{fmtMoney(g.commission + g.slippage, 0)}</td><td className={pnlClass(g.net)}>{fmtMoney(g.net, 0)}</td><td>{a.attributed !== 0 ? fmtPct(g.net / Math.abs(a.attributed), 1, false) : '缺数据'}</td></tr>)}</tbody></table>
              <div className="tiny" style={{ marginTop: 6 }}>归因算法：价格毛损益 = 昨收持仓（按拆分折算）×（今开−昨收） + 今收持仓 ×（今收−今开）；另加分红应收增项，减佣金 0.30 元/笔，减滑点（买：数量×(成交价−开盘价)；卖：数量×(开盘价−成交价)）。缺字段时显示“缺数据”，不以零替代。</div>
            </div>
          </div>
        </>
      ) : <div className="panel pad" style={{ marginTop: 8 }}><div className="muted-box">深度前 10 以外的回撤区间未附明细归因（缺数据）；点击上方任意行仅在已计算区间（前 10 段）展示逐券归因。</div></div>}

      <div className="panel pad" style={{ marginTop: 8 }}>
        <h3 style={{ marginBottom: 6 }}>E1 / E2 分叉与拆分、分红影响（口径对照）</h3>
        {run.window === 'primary_2022_2026' && div ? (
          <div className="kv" style={{ maxWidth: 760 }}>
            <div>首次持仓分叉日（E1 vs E2）</div><div>{div.first_hold_diff?.date || '—'}</div>
            <div>首次权益差异日</div><div>{div.first_eq_diff?.date || '—'}（差 {div.first_eq_diff ? fmtMoney(div.first_eq_diff.diff, 2) : '—'}）</div>
            <div>权益不同交易日数</div><div>{div.n_eq_diff_days} / {div.n_days}</div>
            <div>差异订单（仅 E1 / 仅 E2）</div><div>{div.orders.only_e1} / {div.orders.only_e2}</div>
            <div>说明</div><div className="txt" style={{ textAlign: 'left' }}>E1 含 510300 加法复权与 2026-11-26 缺失；E2 重建总回报信号价并补齐缺失交易日与尾段数据。分叉源于 510300 复权口径（61_ 结论）。</div>
          </div>
        ) : <div className="muted-box">当前区间无 E1/E2 分叉对照（2018 长周期对照见 61_ 报告：E1 444,672.31 vs E2 388,585.88）。</div>}
        <div className="tiny" style={{ marginTop: 6 }}>拆分、分红事件以标签处理：登记日收盘持仓定权 → 除息日计应收 → 到账日转现金；拆分按核实因子与舍入规则转换份额（先于当日成交）。</div>
      </div>
      </>}
    </div>
  );
};
