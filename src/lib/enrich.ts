// 交易回合重建 / MAE·MFE / 买入后·卖出后表现（第二轮修复版）
// - 回合：由已平仓账本（每笔的 code / buy_date / sell_date / stage / sell_shares）与订单（code / exec_date / side / shares）交叉匹配；
//   匹配只用局部 Map/Set，绝不写入输入对象；同一输入重复执行结果完全一致。
// - 仍持有但无对应平仓记录的份额 → 未平仓回合；无法唯一匹配的平仓记录单独标记为 unmatched（不静默猜测）。
// - 前瞻收益与 MAE/MFE 使用按真实日期对齐的总回报信号价（含拆分分红）；不依赖数组位置。
import type { ClosedTrade, OrderRow, Round, BarFile, DailyRow } from '../types';

export interface TradeModel {
  orders: OrderRow[]; closed: ClosedTrade[]; rounds: Round[]; roundByOrder: Map<number, number>;
  diagnostics: { matchedClosed: number; unmatchedClosed: number; openRounds: number; totalRounds: number; closedRounds: number };
}

function normCode(c: unknown): string { let s = String(c ?? '').trim(); if (/^\d+\.0$/.test(s)) s = s.slice(0, -2); return s; }
function clone<T>(x: T): T { return (typeof structuredClone === 'function' ? structuredClone(x) : JSON.parse(JSON.stringify(x))); }

interface Ctx {
  daily: DailyRow[]; dIdx: Map<string, number>; bars: Record<string, BarFile>;
  sigDates: Map<string, string[]>; sigClose: Map<string, Map<string, number>>; rawDates: Map<string, string[]>; rawClose: Map<string, Map<string, number>>;
  cutDate: string | null;
}
function ctxFor(daily: DailyRow[], bars: Record<string, BarFile>, cutDate?: string | null): Ctx {
  const dIdx = new Map<string, number>(); daily.forEach((d, i) => { if (!cutDate || d.d <= cutDate) dIdx.set(d.d, i); });
  return { daily, dIdx, bars, sigDates: new Map(), sigClose: new Map(), rawDates: new Map(), rawClose: new Map(), cutDate: cutDate || null };
}
function sigSeries(ctx: Ctx, code: string): string[] {
  let d = ctx.sigDates.get(code); if (!d) {
    const bf = ctx.bars[code]; d = []; const cl = new Map<string, number>();
    if (bf) for (const s of bf.signal) { if (ctx.cutDate && s.d > ctx.cutDate) break; d.push(s.d); cl.set(s.d, s.c); }
    ctx.sigDates.set(code, d); ctx.sigClose.set(code, cl);
  }
  return d;
}
function rawSeries(ctx: Ctx, code: string): string[] {
  let d = ctx.rawDates.get(code); if (!d) {
    const bf = ctx.bars[code]; d = []; const cl = new Map<string, number>();
    if (bf) for (const b of bf.bars) { if (ctx.cutDate && b.d > ctx.cutDate) break; d.push(b.d); cl.set(b.d, b.c); }
    ctx.rawDates.set(code, d); ctx.rawClose.set(code, cl);
  }
  return d;
}
/** 严格 N 个交易日（该 ETF 自身总回报序列，含拆分分红）前瞻收益；不足/越界/盲盘截止后 → null */
function fwdReturn(ctx: Ctx, code: string, date: string, n: number): number | null {
  const d = sigSeries(ctx, code); const i = d.indexOf(date); if (i < 0 || i + n >= d.length) return null;
  const a = ctx.sigClose.get(code)!.get(d[i])!, b = ctx.sigClose.get(code)!.get(d[i + n])!; return a ? b / a - 1 : null;
}
function fwdToEnd(ctx: Ctx, code: string, date: string): number | null {
  const d = sigSeries(ctx, code); const i = d.indexOf(date); if (i < 0 || i >= d.length - 1) return null;
  const a = ctx.sigClose.get(code)!.get(d[i])!, b = ctx.sigClose.get(code)!.get(d[d.length - 1])!; return a ? b / a - 1 : null;
}
function rawFwd(ctx: Ctx, code: string, date: string, n: number): number | null {
  const d = rawSeries(ctx, code); const i = d.indexOf(date); if (i < 0 || i + n >= d.length) return null;
  const a = ctx.rawClose.get(code)!.get(d[i])!, b = ctx.rawClose.get(code)!.get(d[i + n])!; return a ? b / a - 1 : null;
}
function rawFwdToEnd(ctx: Ctx, code: string, date: string): number | null {
  const d = rawSeries(ctx, code); const i = d.indexOf(date); if (i < 0 || i >= d.length - 1) return null;
  const a = ctx.rawClose.get(code)!.get(d[i])!, b = ctx.rawClose.get(code)!.get(d[d.length - 1])!; return a ? b / a - 1 : null;
}

export function buildTradeModel(ordersIn: OrderRow[], closedIn: ClosedTrade[], daily: DailyRow[], bars: Record<string, BarFile>, cutDate?: string | null): TradeModel {
  const cut = cutDate || null;
  const dailyEff = cut ? daily.filter((d) => d.d <= cut) : daily;
  const ctx = ctxFor(dailyEff, bars, cut);
  const orders: OrderRow[] = (ordersIn || []).map((o) => ({ ...o, code: normCode(o.code), round_id: null, closed: null }));
  const liveOrders = cut ? orders.filter((o) => o.exec_date <= cut && o.sig_date <= cut) : orders;
  const filledSell = liveOrders.filter((o) => o.filled && o.side === 'SELL');
  // 盲盘：截止日之后才卖出的平仓记录视为尚未平仓（移出已平仓）
  const closed: ClosedTrade[] = (closedIn || []).filter((c) => !cut || c.sell_date <= cut).map((c) => { const x = clone(c); x.code = normCode(x.code); return x; });
  const closedByCode = new Map<string, ClosedTrade[]>(); for (const c of closed) { const k = c.code; if (!closedByCode.has(k)) closedByCode.set(k, []); closedByCode.get(k)!.push(c); }
  for (const v of closedByCode.values()) v.sort((a, b) => (a.sell_date < b.sell_date ? -1 : a.sell_date > b.sell_date ? 1 : a.trade_id - b.trade_id));

  const rounds: Round[] = []; const roundByOrder = new Map<number, number>(); let rid = 0;
  const consumedSell = new Set<number>(); const matchedClosed = new Set<number>(); const unmatchedClosed: ClosedTrade[] = [];
  const codeList = new Set<string>([...closedByCode.keys(), ...filledSell.map((o) => o.code)]);

  const computeMae = (r: Round, cur: OrderRow[], sell: OrderRow | null, code: string) => {
    const bf = bars[code]; if (!bf || !cur.length) return;
    // 显式初始化该 ETF 的逐日序列（sigDates/sigClose/rawDates/rawClose），不依赖 fwdReturn 懒加载
    const sigD = sigSeries(ctx, code); const rawD = rawSeries(ctx, code);
    const sigC = ctx.sigClose.get(code) || new Map<string, number>();
    const rawC = ctx.rawClose.get(code) || new Map<string, number>();
    // 逐日总回报因子：adjFactor(d) = sigC(d) / rawC(d)（仅两者都存在的日期）
    const adjF = new Map<string, number>();
    for (const dStr of sigD) { const sc = sigC.get(dStr), rc = rawC.get(dStr); if (sc && rc && sc > 0 && rc > 0) adjF.set(dStr, sc / rc); }
    const entryDate = cur[0].exec_date; const exitDate = sell ? sell.exec_date : (dailyEff.length ? dailyEff[dailyEff.length - 1].d : entryDate);
    const fEntry = adjF.get(entryDate);
    if (fEntry === undefined) return; // 缺可靠数据：不可计算
    const bfMap = new Map(bf.bars.map((b) => [b.d, b]));
    let mfe = -Infinity, mae = Infinity, maeClose = Infinity, mfeClose = -Infinity, maxGain = 0, maxLoss = 0;
    const buys = cur.filter((o) => o.side !== 'SELL' && o.shares > 0);
    // 每笔买入独立成一“腿”：投入现金 cashIn = 份额 × 成交价（原始人民币），买入日因子 f0，买入总回报价 entryTr = 成交价 × f0。
    // 当日该笔买入的人民币浮盈亏 = cashIn × ((rawPx × adjFactor(d)) / entryTr − 1)：
    // 无量纲总回报净值比，完全免疫拆分、分红与复权倍数（不再把成本停在买入日原价口径与总回报空间价格相减）。
    const legs = buys.map((o) => { const px = o.exec_px ?? 0; const f0 = adjF.get(o.exec_date) ?? fEntry; return { date: o.exec_date, cashIn: o.shares * px, entryTr: px * f0 }; }).filter((x) => x.cashIn > 0 && x.entryTr > 0);
    if (!legs.length) return;
    // “时间轴”循环（raw 与 signal 日期并集），避免仅含 signal 的日期丢高低价
    const allDates = Array.from(new Set([...rawD, ...sigD])).sort();
    for (const dStr of allDates) {
      if (dStr < entryDate || dStr > exitDate) continue;
      const ad = adjF.get(dStr); if (ad === undefined) continue;
      // 截至当日已执行的买入腿（exec_date <= dStr）；无持仓则跳过
      const active = legs.filter((x) => x.date <= dStr); if (!active.length) continue;
      const gainAt = (rawPx: number) => active.reduce((a, x) => a + x.cashIn * ((rawPx * ad) / x.entryTr - 1), 0);
      const rawB = bfMap.get(dStr);
      const isExitDay = sell !== null && dStr === exitDate;
      let gHigh: number, gLow: number, gClose: number;
      if (isExitDay) {
        // 退出日开盘成交（S2 次日开盘）：仅用实际开盘成交价，严禁读取退出日开盘后的 H/L/C
        const exitPx = sell!.exec_px ?? sell!.open_px; if (exitPx === null || exitPx === undefined) continue;
        const g = gainAt(exitPx);
        gHigh = g; gLow = g; gClose = g;
      } else {
        if (!rawB) continue;
        // 非退出日：分别代入当日原始最高 / 最低 / 收盘价，按各腿总回报净值比求和
        gHigh = gainAt(rawB.h); gLow = gainAt(rawB.l); gClose = gainAt(rawB.c);
      }
      mfe = Math.max(mfe, gClose, gHigh); mae = Math.min(mae, gClose, gLow); maeClose = Math.min(maeClose, gClose); mfeClose = Math.max(mfeClose, gClose);
      maxGain = Math.max(maxGain, gHigh, gClose); maxLoss = Math.min(maxLoss, gLow, gClose);
    }
    if (Number.isFinite(mfe)) r.mfe = mfe;
    if (Number.isFinite(mae)) r.mae = mae;
    r.max_float_gain = Number.isFinite(maxGain) ? maxGain : null;
    r.max_float_loss = Number.isFinite(maxLoss) ? maxLoss : null;
    r.mae_from_close = Number.isFinite(maeClose) ? maeClose : null;
    r.mfe_close = Number.isFinite(mfeClose) ? mfeClose : null; // 基于收盘价序列的最大浮盈
    if (r.closed.length) { r.closed[0].mfe = Number.isFinite(mfe) ? mfe : undefined; r.closed[0].mae = Number.isFinite(mae) ? mae : undefined; }
  };

  for (const code of codeList) {
    const cList = closedByCode.get(code) || [];
    const sellOrders = filledSell.filter((o) => o.code === code).sort((a, b) => (a.exec_date < b.exec_date ? -1 : a.exec_date > b.exec_date ? 1 : a.seq - b.seq));
    const codeOrders = liveOrders.filter((o) => o.code === code && o.filled);
    interface Match { c: ClosedTrade; sell: OrderRow }
    const matches: Match[] = []; const sellMatch = new Map<number, Match>();
    for (const c of cList) {
      const cands = sellOrders.filter((o) => !consumedSell.has(o.seq) && o.exec_date === c.sell_date && o.shares === c.sell_shares);
      let sel: OrderRow | null = null;
      if (cands.length === 1) sel = cands[0];
      else if (cands.length > 1) { const byStage = cands.filter((o) => o.batch === c.stage); sel = byStage.length ? byStage[0] : cands[0]; }
      if (!sel) { unmatchedClosed.push(c); continue; }
      consumedSell.add(sel.seq); matchedClosed.add(c.trade_id);
      const m = { c, sell: sel }; matches.push(m); sellMatch.set(sel.seq, m);
    }
    const looseSells = sellOrders.filter((o) => !consumedSell.has(o.seq));
    interface Ev { date: string; sell: OrderRow; match?: Match }
    const evs: Ev[] = [...matches.map((m) => ({ date: m.sell.exec_date, sell: m.sell, match: m })), ...looseSells.map((s) => ({ date: s.exec_date, sell: s }))];
    evs.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.sell.seq - b.sell.seq));
    const usedSeq = new Set<number>(); let cursorSeq = -1;
    const pushRound = (cur: OrderRow[], c: ClosedTrade | null, sell: OrderRow | null) => {
      const rId = rid++;
      const sharesAfter = (idx: number) => { let s = 0; for (let j = 0; j <= idx; j++) s += cur[j].side === 'SELL' ? -cur[j].shares : cur[j].shares; return s; };
      const r: Round = {
        id: rId, code, name: cur[0]?.name || sell?.name || code, start_date: cur[0]?.exec_date || sell?.exec_date || '', end_date: sell ? sell.exec_date : null,
        start_idx: ctx.dIdx.get(cur[0]?.exec_date || sell?.exec_date || '') ?? 0, end_idx: ctx.dIdx.get(sell?.exec_date || cur[cur.length - 1]?.exec_date || '') ?? 0,
        closed_rounds: c ? 1 : 0, open: !c, net_pnl: c ? c.net_pnl : null, ret_pct: c ? c.ret_pct : null, win: c ? c.win : null, hold_days: c ? c.hold_tdays : null,
        max_shares: Math.max(0, ...cur.map((_, j) => sharesAfter(j))), open_shares: c ? 0 : Math.max(0, cur.length ? sharesAfter(cur.length - 1) : 0),
        orders: cur.map((o) => o.seq), closed: c ? [c] : [], mae: null, mfe: null, max_float_gain: null, max_float_loss: null, mae_from_close: null,
        unmatched: !c && sell !== null,
      };
      computeMae(r, cur, sell, code);
      for (const o of cur) roundByOrder.set(o.seq, rId);
      rounds.push(r);
    };
    for (const ev of evs) {
      // 该卖单对应的回合 = 从上次卖单之后（seq 更大）且执行日 ≤ 卖出日、尚未使用且 seq < 卖单的买入（首买 + 加仓）
      const buys = codeOrders.filter((o) => (o.side === 'BUY' || o.side === 'ADD') && !usedSeq.has(o.seq) && o.seq > cursorSeq && o.seq < ev.sell.seq && o.exec_date <= ev.date);
      for (const b of buys) usedSeq.add(b.seq);
      usedSeq.add(ev.sell.seq); cursorSeq = ev.sell.seq;
      pushRound([...buys, ev.sell], ev.match ? ev.match.c : null, ev.sell);
    }
    // 剩余买入（无后续卖出）→ 未平仓回合（按出现顺序连续买入分组；同一批次可能多次加仓，合并为一个未平仓回合）
    const remaining = codeOrders.filter((o) => (o.side === 'BUY' || o.side === 'ADD') && !usedSeq.has(o.seq));
    if (remaining.length) pushRound(remaining, null, null);
    // 无平仓但仍有卖出被误判未匹配：已由 looseSells 处理（unmatched 回合并保留）
  }
  // 关联闭包记录到订单
  const seqToClosed = new Map<number, ClosedTrade>();
  for (const r of rounds) if (r.closed.length) { for (const seq of r.orders) { const o = liveOrders.find((x) => x.seq === seq); if (o && o.side === 'SELL') seqToClosed.set(seq, r.closed[0]); } }
  for (const o of orders) { const rid2 = roundByOrder.get(o.seq); o.round_id = rid2 ?? null; o.closed = seqToClosed.get(o.seq) ?? null; }
  for (const r of rounds) { for (const c of r.closed) { (c as any).round_id = r.id; } }
  // 卖出后 / 买入后表现：默认总回报（含拆分分红）序列；同时保留原始价变化；盲盘受 cutDate 限制
  for (const c of closed) {
    const code = c.code;
    c.post = { d5: fwdReturn(ctx, code, c.sell_date, 5), d10: fwdReturn(ctx, code, c.sell_date, 10), d20: fwdReturn(ctx, code, c.sell_date, 20), end: fwdToEnd(ctx, code, c.sell_date) };
    (c as any).entry_post = { d5: fwdReturn(ctx, code, c.buy_date, 5), d10: fwdReturn(ctx, code, c.buy_date, 10), d20: fwdReturn(ctx, code, c.buy_date, 20) };
    (c as any).post_raw = { d5: rawFwd(ctx, code, c.sell_date, 5), d10: rawFwd(ctx, code, c.sell_date, 10), d20: rawFwd(ctx, code, c.sell_date, 20), end: rawFwdToEnd(ctx, code, c.sell_date) };
    (c as any).post_basis = 'total_return';
  }
  for (const c of unmatchedClosed) (c as any).unmatched = true;
  const closedRounds = rounds.filter((r) => r.closed_rounds > 0).length;
  const diagnostics = { matchedClosed: matchedClosed.size, unmatchedClosed: unmatchedClosed.length, openRounds: rounds.length - closedRounds, totalRounds: rounds.length, closedRounds };
  // 盲盘：返回的 orders 也截断为 liveOrders（不得返回截止日后的订单）
  return { orders: cut ? liveOrders : orders, closed, rounds, roundByOrder, diagnostics };
}

export { adjustFactorFor } from './enrich_factor';
