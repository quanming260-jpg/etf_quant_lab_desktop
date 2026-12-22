"""统一账户撮合与逐日账本（桌面版独立引擎）。

- T 日收盘调用策略 on_close(ctx) 得到意图；下一交易日开盘按原始开盘价撮合。
- 顺序 SELL/REDUCE → ADD → BUY；买入 100 份整手；减仓/清仓允许零股；不预支同开盘卖款。
- 默认 T+1（is_t0 标的除外）；停牌、涨跌停、现金不足、整手不符均记录为未成交拒单（佣金 0）。
- 费用：每笔成交固定佣金 0.30 元；滑点单边默认 10bp（原价成交额 × 滑点率），有效价仅展示。
- 公司行为：拆分在除权日开盘前同步份额/成本/在途数量；分红登记日锁权 → 除权日计应收 → 派息日转现金。
- 逐日 eq = cash + rec + mv；pnl = gross + div - comm - slip + resid。
"""
from __future__ import annotations

import bisect
import math
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from .market_data import MarketData
from .sdk import Context, Intent, SDK_VERSION


class StrategyError(RuntimeError):
    """策略回调错误（包含可读原因，worker 会附带源码行号）。"""


def money(x: float) -> float:
    """金额舍入到分（四舍五入，远离零）。"""
    if x >= 0:
        return round(float(x) + 1e-9, 2)
    return round(float(x) - 1e-9, 2)


def price(x: float) -> float:
    return round(float(x) + 1e-12, 4)


def px3(x: float) -> float:
    return round(float(x) + 1e-12, 3)


def round_shares(x: float, rounding: str = "ceil") -> int:
    if rounding == "floor":
        return int(math.floor(x + 1e-9))
    if rounding == "round":
        return int(round(x))
    return int(math.ceil(x - 1e-9))


@dataclass
class BacktestConfig:
    capital: float = 200000.0
    commission: float = 0.30
    slippage: float = 0.001
    lot: int = 100
    start: str | None = None
    end: str | None = None
    price_limit: float = 0.10
    max_positions: int | None = None


@dataclass
class _RoundState:
    round_id: int
    first_buy_date: str
    first_buy_idx: int
    buy_qty: int = 0
    buy_cost: float = 0.0  # 含买入佣金与滑点的现金成本
    buy_comm: float = 0.0
    buy_slip: float = 0.0
    sell_qty: int = 0
    sell_net: float = 0.0  # 卖出净回款（已扣卖出佣金与滑点）
    sell_comm: float = 0.0
    sell_slip: float = 0.0
    div_earned: float = 0.0
    last_exit_reason: str = ""
    last_exit_label: str = ""


@dataclass
class _Pos:
    shares: int = 0
    cost: float = 0.0
    round: _RoundState | None = None


@dataclass
class _Pending:
    code: str
    side: str
    action: str
    kind: str
    planned: int
    reason: str
    reason_label: str
    sig_date: str
    rank_sig: float | None = None
    rsi_sig: float | None = None
    batch: int | None = None
    blocked_reason: str | None = None
    target_weight: float | None = None
    target_shares: float | None = None


@dataclass
class BacktestResult:
    daily: list[dict[str, Any]]
    orders: list[dict[str, Any]]
    closed: list[dict[str, Any]]
    diagnostics: dict[str, Any] = field(default_factory=dict)


def _calendar_flags(cal: list[str], j: int) -> dict[str, bool]:
    d = cal[j]
    import datetime as _dt

    cur = _dt.date.fromisoformat(d)
    prev = _dt.date.fromisoformat(cal[j - 1]) if j > 0 else None
    nxt = _dt.date.fromisoformat(cal[j + 1]) if j + 1 < len(cal) else None
    # 周末/月末：以完整交易所日历判断（下一交易日进入下一 ISO 周 / 下一月）；
    # 若日历中没有下一交易日（数据最后一日），不把它当作周末/月末（禁止把回测末日当月末）。
    is_week_end = bool(nxt is not None and nxt.isocalendar()[:2] != cur.isocalendar()[:2])
    is_week_start = bool(prev is not None and prev.isocalendar()[:2] != cur.isocalendar()[:2])
    is_month_end = bool(nxt is not None and (nxt.year, nxt.month) != (cur.year, cur.month))
    is_month_start = bool(prev is not None and (prev.year, prev.month) != (cur.year, cur.month))
    return {
        "is_trading_day": True,
        "is_week_start": is_week_start,
        "is_week_end": is_week_end,
        "is_month_start": is_month_start,
        "is_month_end": is_month_end,
    }


def _event_key(code: str, e: dict[str, Any]) -> tuple:
    return (code, e.get("date"), e.get("type"), e.get("record_date"), e.get("pay_date"), round(float(e.get("div") or 0.0), 6))


def run_backtest(
    md: MarketData,
    on_close: Callable[[Context], Any],
    cfg: BacktestConfig,
    progress: Callable[[dict[str, Any]], None] | None = None,
    heartbeat_sec: float = 0.15,
) -> BacktestResult:
    universe = list(md.codes)
    cal_full = md.calendar
    if not cal_full:
        raise StrategyError("行情数据为空，无法回测")
    start = cfg.start or cal_full[0]
    end = cfg.end or cal_full[-1]
    i0 = bisect.bisect_left(cal_full, start)
    i1 = bisect.bisect_right(cal_full, end) - 1
    if i1 < i0:
        raise StrategyError(f"所选区间 {start} ~ {end} 内没有交易日数据")
    cal = cal_full[i0:i1 + 1]
    name_of = {c: md.meta.get(c, {}).get("name", c) for c in universe}
    group_of = {c: md.meta.get(c, {}).get("group", "其他") for c in universe}
    is_t0 = {c: bool(md.meta.get(c, {}).get("is_t0", False)) for c in universe}

    # 公司行为按日索引
    splits_by: dict[str, list[tuple[str, dict]]] = {}
    div_rec_by: dict[str, list[tuple[str, dict]]] = {}
    div_ex_by: dict[str, list[tuple[str, dict]]] = {}
    div_pay_by: dict[str, list[tuple[str, dict]]] = {}
    for c in universe:
        for e in md.events.get(c, []):
            if e["type"] == "split":
                splits_by.setdefault(e["date"], []).append((c, e))
            elif e["type"] == "dividend":
                div_rec_by.setdefault(e.get("record_date") or e["date"], []).append((c, e))
                div_ex_by.setdefault(e["date"], []).append((c, e))
                div_pay_by.setdefault(e.get("pay_date") or e["date"], []).append((c, e))

    cfg = BacktestConfig(
        capital=float(cfg.capital), commission=float(cfg.commission), slippage=float(cfg.slippage),
        lot=int(cfg.lot), start=cal[0], end=cal[-1], price_limit=float(cfg.price_limit), max_positions=cfg.max_positions,
    )
    if cfg.capital <= 0:
        raise StrategyError("本金必须大于 0")

    cash = money(cfg.capital)
    rec = 0.0
    positions: dict[str, _Pos] = {}
    entitlements: dict[tuple, int] = {}
    payable_by_date: dict[str, float] = {}
    pending: list[_Pending] = []
    orders: list[dict[str, Any]] = []
    closed: list[dict[str, Any]] = []
    daily: list[dict[str, Any]] = []
    seq = 0
    trade_seq = 0
    fills_today_rows: list[dict[str, Any]] = []
    last_close: dict[str, float] = {}
    prev_close_map: dict[str, float] = {}
    limit_ref: dict[str, float] = {}
    for c in universe:
        pc = md.last_close_before(c, cal[0])
        if pc is not None:
            prev_close_map[c] = pc
            limit_ref[c] = pc
            last_close[c] = pc
    prev_eq = cfg.capital
    hwm = cfg.capital
    missing_price_events: list[dict[str, Any]] = []
    blocked_count = 0
    filled_count = 0
    per_code_realized: dict[str, float] = {}
    per_code_comm: dict[str, float] = {}
    per_code_slip: dict[str, float] = {}
    per_code_gross: dict[str, float] = {}
    per_code_fills: dict[str, int] = {}
    per_code_div: dict[str, float] = {}

    def emit_progress(k: int, total: int, d: str, force: bool = False) -> None:
        if progress is None:
            return
        now = time.time()
        if not force and k not in (0, total - 1) and (now - emit_progress.last < heartbeat_sec) and (k % 20 != 0):
            return
        emit_progress.last = now
        progress({"pct": round((k + 1) / max(1, total), 4), "day": k + 1, "total": total, "date": d})

    emit_progress.last = 0.0  # type: ignore[attr-defined]

    def make_order_row(p: _Pending, d: str, bar: tuple | None, filled: bool, fill: dict[str, float] | None, pre_shares: int, post_shares: int, block_reason: str | None = None) -> dict[str, Any]:
        nonlocal seq
        seq += 1
        open_px = float(bar[1]) if bar is not None else None
        eq_ref = max(prev_eq, 1.0)
        pre_w = round(pre_shares * (open_px or 0.0) / eq_ref, 6)
        post_w = round(post_shares * (open_px or 0.0) / eq_ref, 6)
        row: dict[str, Any] = {
            "seq": seq, "sig_date": p.sig_date, "exec_date": d, "code": p.code, "name": name_of.get(p.code, p.code),
            "side": p.side, "action": p.action, "kind": p.kind if filled else "blocked", "shares": int(p.planned if filled else max(0, p.planned)),
            "filled": bool(filled), "reason": p.reason, "reason_label": p.reason_label if not block_reason else f"拒单：{block_reason}",
            "open_px": open_px, "exec_px": None, "notional": 0.0, "comm": 0.0, "slip_cost": 0.0,
            "rank_sig": p.rank_sig, "rsi_sig": p.rsi_sig, "batch": p.batch,
            "pre_w": pre_w, "post_w": post_w, "pre_shares": int(pre_shares), "post_shares": int(post_shares),
            "round_id": None, "closed": None, "planned_shares": int(p.planned),
        }
        if filled and fill is not None:
            row.update(fill)
        if block_reason:
            row["block_reason"] = block_reason
        return row

    def execute_pending(d: str, day_idx: int, day_len: int) -> None:
        nonlocal cash, pending, fills_today_rows, blocked_count, filled_count
        nonlocal seq, trade_seq
        fills_today_rows = []
        if not pending:
            return
        cash_budget = cash  # 不预支同开盘卖款：当日买入仅可使用开盘前已结算现金
        bought_today: dict[str, int] = {}
        priority = {"sell": 0, "reduce": 0, "add": 1, "buy": 2, "blocked": 3}
        todo = sorted(enumerate(pending), key=lambda t: (priority.get(t[1].kind, 9), t[0]))
        fills_today_rows = []
        for _, p in todo:
            code = p.code
            bar = md.raw_bar_on(code, d)
            pos = positions.get(code)
            pre_shares = pos.shares if pos else 0
            # 1) 预先校验的拒单意图
            if p.kind == "blocked" or p.blocked_reason:
                row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, p.blocked_reason or "意图无效")
                row["kind"] = "blocked"
                row["action"] = "拒单"
                orders.append(row)
                fills_today_rows.append(row)
                blocked_count += 1
                continue
            # 2) 停牌 / 无行情
            if bar is None or (bar[5] is not None and float(bar[5]) == 0):
                row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, "停牌或无行情，无法成交")
                orders.append(row); fills_today_rows.append(row); blocked_count += 1
                continue
            open_px = float(bar[1])
            if not (open_px > 0):
                row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, "开盘价无效")
                orders.append(row); fills_today_rows.append(row); blocked_count += 1
                continue
            # 3) 涨跌停检查（以昨收 ± price_limit，按 0.001 最小价位）
            pc = limit_ref.get(code)
            if pc and pc > 0:
                up = px3(pc * (1 + cfg.price_limit))
                down = px3(pc * (1 - cfg.price_limit))
                if p.side == "BUY" and open_px >= up - 1e-9:
                    row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, f"涨停无法买入（开盘 {open_px:.3f} ≥ 涨停 {up:.3f}）")
                    orders.append(row); fills_today_rows.append(row); blocked_count += 1
                    continue
                if p.side == "SELL" and open_px <= down + 1e-9:
                    row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, f"跌停无法卖出（开盘 {open_px:.3f} ≤ 跌停 {down:.3f}）")
                    orders.append(row); fills_today_rows.append(row); blocked_count += 1
                    continue
            # 4) 成交量
            assert pos is not None or p.side == "BUY"
            if p.side == "SELL":
                cur_shares = pos.shares if pos else 0
                if p.kind == "sell" and p.planned > cur_shares:
                    # 拆分舍入可能使在途数量与持仓略差：清仓以当前持仓为准（仍记录计划数量）
                    planned = cur_shares
                else:
                    planned = p.planned
                if planned <= 0 or cur_shares <= 0:
                    row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, "可卖份额不足")
                    orders.append(row); fills_today_rows.append(row); blocked_count += 1
                    continue
                available = cur_shares if is_t0.get(code) else cur_shares - bought_today.get(code, 0)
                if planned > available:
                    row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, "T+1 可卖份额不足" if not is_t0.get(code) else "可卖份额不足")
                    orders.append(row); fills_today_rows.append(row); blocked_count += 1
                    continue
                notional = money(open_px * planned)
                slip = money(notional * cfg.slippage)
                comm = money(cfg.commission)
                proceeds = money(notional - slip - comm)
                cash = money(cash + proceeds)
                assert pos is not None
                cost_removed = pos.cost if planned == pos.shares else pos.cost * planned / pos.shares
                pos.cost = money(pos.cost - cost_removed)
                pos.shares -= planned
                # round state
                r = pos.round
                assert r is not None
                r.sell_qty += planned
                r.sell_net = money(r.sell_net + proceeds)
                r.sell_comm = money(r.sell_comm + comm)
                r.sell_slip = money(r.sell_slip + slip)
                r.last_exit_reason = p.reason
                r.last_exit_label = p.reason_label
                closed_obj = None
                if pos.shares == 0:
                    net_pnl = money(r.sell_net - r.buy_cost + r.div_earned)
                    ret_pct = round(net_pnl / r.buy_cost * 100.0, 3) if r.buy_cost > 0 else 0.0
                    closed_obj = {
                        "trade_id": r.round_id, "code": code, "name": name_of.get(code, code),
                        "buy_date": r.first_buy_date, "sell_date": d, "hold_tdays": max(1, day_idx - r.first_buy_idx),
                        "exit_reason": r.last_exit_reason, "exit_label": r.last_exit_label, "exit_category": r.last_exit_label,
                        "stage": 1, "add_tag": "none", "add_label": "", "sell_open_px": open_px,
                        "sell_shares": planned, "net_pnl": net_pnl, "ret_pct": ret_pct, "div_earned": money(r.div_earned),
                        "comm_total": money(r.buy_comm + r.sell_comm), "slip_total": money(r.buy_slip + r.sell_slip),
                        "win": bool(net_pnl > 0), "round_id": r.round_id, "buy_cost_total": money(r.buy_cost),
                    }
                    closed.append(closed_obj)
                    pos.round = None
                    per_code_realized[code] = money(per_code_realized.get(code, 0.0) + net_pnl - r.div_earned)
                    per_code_div[code] = money(per_code_div.get(code, 0.0) + r.div_earned)
                exec_px = round(open_px * (1 - cfg.slippage), 6)
                row = make_order_row(p, d, bar, True, {
                    "shares": planned, "exec_px": exec_px, "notional": notional, "comm": comm, "slip_cost": slip,
                    "post_shares": pos.shares, "round_id": r.round_id, "closed": closed_obj,
                }, pre_shares, pos.shares)
                row["post_w"] = round(pos.shares * open_px / max(prev_eq, 1.0), 6)
                orders.append(row); fills_today_rows.append(row)
                filled_count += 1
                per_code_comm[code] = money(per_code_comm.get(code, 0.0) + comm)
                per_code_slip[code] = money(per_code_slip.get(code, 0.0) + slip)
                per_code_fills[code] = per_code_fills.get(code, 0) + 1
            else:
                planned = p.planned
                if planned <= 0:
                    continue
                if planned % cfg.lot != 0:
                    row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, "买入数量须为 100 份整数倍")
                    orders.append(row); fills_today_rows.append(row); blocked_count += 1
                    continue
                notional = money(open_px * planned)
                slip = money(notional * cfg.slippage)
                comm = money(cfg.commission)
                total_cost = money(notional + slip + comm)
                if total_cost > cash_budget + 1e-9:
                    row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, "现金不足（不预支同开盘卖款）")
                    orders.append(row); fills_today_rows.append(row); blocked_count += 1
                    continue
                if cfg.max_positions and pre_shares == 0 and len([1 for x in positions.values() if x.shares > 0]) >= cfg.max_positions:
                    row = make_order_row(p, d, bar, False, None, pre_shares, pre_shares, "持仓数量已达上限")
                    orders.append(row); fills_today_rows.append(row); blocked_count += 1
                    continue
                cash_budget = money(cash_budget - total_cost)
                cash = money(cash - total_cost)
                pos = positions.get(code)
                if pos is None:
                    pos = _Pos(shares=0, cost=0.0, round=None)
                    positions[code] = pos
                if pos.shares == 0:
                    trade_seq += 1
                    pos.round = _RoundState(round_id=trade_seq, first_buy_date=d, first_buy_idx=day_idx)
                    pos.cost = 0.0
                assert pos.round is not None
                r = pos.round
                r.buy_qty += planned
                r.buy_cost = money(r.buy_cost + total_cost)
                r.buy_comm = money(r.buy_comm + comm)
                r.buy_slip = money(r.buy_slip + slip)
                pos.shares += planned
                pos.cost = money(pos.cost + total_cost)
                bought_today[code] = bought_today.get(code, 0) + planned
                exec_px = round(open_px * (1 + cfg.slippage), 6)
                row = make_order_row(p, d, bar, True, {
                    "shares": planned, "exec_px": exec_px, "notional": notional, "comm": comm, "slip_cost": slip,
                    "post_shares": pos.shares, "round_id": r.round_id, "closed": None,
                }, pre_shares, pos.shares)
                row["post_w"] = round(pos.shares * open_px / max(prev_eq, 1.0), 6)
                orders.append(row); fills_today_rows.append(row)
                filled_count += 1
                per_code_comm[code] = money(per_code_comm.get(code, 0.0) + comm)
                per_code_slip[code] = money(per_code_slip.get(code, 0.0) + slip)
                per_code_fills[code] = per_code_fills.get(code, 0) + 1
        pending = []

    def build_ctx(d: str, day_idx_full: int, eq: float, fills_today: list[dict[str, Any]]) -> Context:
        flags = _calendar_flags(cal_full, day_idx_full)
        pos_snap = {c: p.shares for c, p in positions.items() if p.shares > 0}

        def hist(as_of: str, code: str, n: int, basis: str):
            if code not in universe:
                return ()
            return md.history(as_of, code, n, basis)

        return Context(
            date=d, calendar_flags=flags, calendar=cal_full[: day_idx_full + 1], universe=universe,
            equity=eq, cash_available=cash, positions=pos_snap, pending=[],
            fills_today=fills_today, history_fn=hist,
        )

    def intents_to_pending(intents: Any, d: str, eq: float) -> list[_Pending]:
        out: list[_Pending] = []
        if intents is None:
            return out
        if not isinstance(intents, (list, tuple)):
            raise StrategyError("on_close(ctx) 必须返回意图列表（ctx.target_weight / ctx.target_shares 的列表）")
        if len(intents) > 200:
            raise StrategyError("on_close(ctx) 单日意图数量超过上限 200")
        # 第一遍：基础校验（非法意图单独记录，不参与定量）
        parsed: list[tuple[Intent, float]] = []
        seen: set[str] = set()
        price_cache: dict[str, float] = {}
        for it in intents:
            if not isinstance(it, Intent):
                raise StrategyError("on_close(ctx) 返回了非法对象：只能返回 ctx.target_weight(...) / ctx.target_shares(...) 生成的意图")
            code = str(it.code)
            bad_reason: str | None = None
            if code not in universe:
                bad_reason = "标的不在标的池，已拒绝"
            elif not math.isfinite(float(it.value)):
                bad_reason = "非有限数值，已拒绝"
            elif it.kind not in ("target_weight", "target_shares"):
                bad_reason = "未知意图类型"
            elif float(it.value) < 0:
                bad_reason = "做空/负值被拒绝"
            elif it.kind == "target_weight" and float(it.value) > 1.0 + 1e-12:
                bad_reason = "单标的权重超过 100%"
            if bad_reason:
                out.append(_Pending(code=code, side="BUY" if float(it.value or 0) >= 0 else "SELL", action="拒单", kind="blocked", planned=0,
                                    reason=str(it.reason), reason_label=str(it.reason_label), sig_date=d, blocked_reason=bad_reason,
                                    rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch))
                continue
            if code in seen:
                out.append(_Pending(code=code, side="BUY", action="拒单", kind="blocked", planned=0, reason=str(it.reason),
                                    reason_label=str(it.reason_label), sig_date=d, blocked_reason="同券重复意图，已拒绝",
                                    rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch))
                continue
            seen.add(code)
            if code not in price_cache:
                b = md.raw_bar_on(code, d)
                px = float(b[4]) if b is not None else last_close.get(code)
                price_cache[code] = px or 0.0
            parsed.append((it, price_cache[code]))
        # 杠杆检查：按“最终目标持仓市值 + 未在意图中出现的现有持仓市值”合计，不得超过权益
        final_target_value = 0.0
        for it, px in parsed:
            val = float(it.value)
            if val <= 0:
                continue
            if it.kind == "target_weight":
                final_target_value += val * eq
            else:
                final_target_value += val * px
        for code, pos in positions.items():
            if pos.shares > 0 and code not in seen:
                px = price_cache.get(code, last_close.get(code, 0.0))
                final_target_value += pos.shares * px
        if final_target_value > eq * 1.0001 + 0.05:
            for it, _px in parsed:
                out.append(_Pending(code=it.code, side="BUY", action="拒单", kind="blocked", planned=0, reason=str(it.reason),
                                    reason_label=str(it.reason_label), sig_date=d,
                                    blocked_reason="目标仓位合计超过 100%（禁止杠杆：混合后要求杠杆），已拒绝",
                                    rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch))
            return out
        # 第二遍：转具体委托
        for it, px in parsed:
            code = str(it.code)
            pos = positions.get(code)
            cur_shares = pos.shares if pos else 0
            if px <= 0:
                out.append(_Pending(code=code, side="BUY", action="拒单", kind="blocked", planned=0, reason=str(it.reason), reason_label=str(it.reason_label),
                                    sig_date=d, blocked_reason="缺少有效价格，无法定量", rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch))
                continue
            val = float(it.value)
            if it.kind == "target_weight":
                if val <= 0:
                    target_q = 0
                else:
                    # 以已知净值、可用现金与限价（含滑点预留）定量：买入按 px*(1+滑点) 预留，卖出按 px
                    tgt_plain = (int(math.floor(val * eq / px + 1e-9)) // cfg.lot) * cfg.lot
                    if tgt_plain > cur_shares or cur_shares == 0:
                        target_q = (int(math.floor(val * eq / (px * (1.0 + cfg.slippage)) + 1e-9)) // cfg.lot) * cfg.lot
                    else:
                        target_q = tgt_plain
                if target_q == cur_shares:
                    continue
                if target_q > cur_shares:
                    planned = target_q - cur_shares
                    out.append(_Pending(code=code, side="BUY", action="首买" if cur_shares == 0 else "加仓",
                                        kind="buy" if cur_shares == 0 else "add", planned=planned, reason=str(it.reason),
                                        reason_label=str(it.reason_label), sig_date=d, rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch,
                                        target_weight=val))
                else:
                    if val <= 0 or target_q <= 0:
                        out.append(_Pending(code=code, side="SELL", action="卖出", kind="sell", planned=cur_shares, reason=str(it.reason),
                                            reason_label=str(it.reason_label), sig_date=d, rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch,
                                            target_weight=val))
                    else:
                        out.append(_Pending(code=code, side="SELL", action="减仓", kind="reduce", planned=cur_shares - target_q,
                                            reason=str(it.reason), reason_label=str(it.reason_label), sig_date=d, rank_sig=it.rank_sig,
                                            rsi_sig=it.rsi_sig, batch=it.batch, target_weight=val))
            else:  # target_shares
                if abs(val - round(val)) > 1e-9:
                    out.append(_Pending(code=code, side="BUY", action="拒单", kind="blocked", planned=0, reason=str(it.reason), reason_label=str(it.reason_label),
                                        sig_date=d, blocked_reason="目标份额必须为整数", rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch))
                    continue
                target_q = int(round(val))
                if target_q == cur_shares:
                    continue
                if target_q > cur_shares:
                    diff = target_q - cur_shares
                    if diff % cfg.lot != 0:
                        out.append(_Pending(code=code, side="BUY", action="拒单", kind="blocked", planned=diff, reason=str(it.reason),
                                            reason_label=str(it.reason_label), sig_date=d, blocked_reason="买入数量须为 100 份整数倍",
                                            rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch))
                        continue
                    out.append(_Pending(code=code, side="BUY", action="首买" if cur_shares == 0 else "加仓",
                                        kind="buy" if cur_shares == 0 else "add", planned=diff, reason=str(it.reason),
                                        reason_label=str(it.reason_label), sig_date=d, rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch,
                                        target_shares=val))
                else:
                    if target_q <= 0:
                        out.append(_Pending(code=code, side="SELL", action="卖出", kind="sell", planned=cur_shares, reason=str(it.reason),
                                            reason_label=str(it.reason_label), sig_date=d, rank_sig=it.rank_sig, rsi_sig=it.rsi_sig, batch=it.batch,
                                            target_shares=val))
                    else:
                        out.append(_Pending(code=code, side="SELL", action="减仓", kind="reduce", planned=cur_shares - target_q,
                                            reason=str(it.reason), reason_label=str(it.reason_label), sig_date=d, rank_sig=it.rank_sig,
                                            rsi_sig=it.rsi_sig, batch=it.batch, target_shares=val))
        return out

    # ---------------- 主循环 ----------------
    total_days = len(cal)
    for k, d in enumerate(cal):
        full_idx = i0 + k
        day_idx = k
        div_today = 0.0
        comm_today = 0.0
        slip_today = 0.0
        # 0) 开盘前：拆分（同步份额、成本、在途数量）
        for code, ev in splits_by.get(d, []):
            pos = positions.get(code)
            factor = float(ev["factor"])
            if pos and pos.shares > 0:
                pos.shares = max(1, round_shares(pos.shares * factor, str(ev.get("rounding") or "ceil")))
            for pnd in pending:
                if pnd.code == code and pnd.planned > 0 and pnd.kind != "blocked":
                    pnd.planned = max(1, round_shares(pnd.planned * factor, str(ev.get("rounding") or "ceil")))
            if code in limit_ref:
                limit_ref[code] = px3(limit_ref[code] / factor)
        # 1) 开盘前：派息到账（应收 → 现金）
        pay_amt = money(payable_by_date.pop(d, 0.0))
        if pay_amt > 0:
            cash = money(cash + pay_amt)
            rec = money(rec - pay_amt)
        # 2) 除权日：确认分红应收（登记日锁权份额 × 每股派息）
        for code, ev in div_ex_by.get(d, []):
            if code in limit_ref:
                limit_ref[code] = max(0.001, px3(limit_ref[code] - float(ev["div"])))
            key = _event_key(code, ev)
            ent = entitlements.pop(key, 0)
            amt = money(ent * float(ev["div"]))
            if amt > 0:
                rec = money(rec + amt)
                div_today = money(div_today + amt)
                pay_d = ev.get("pay_date") or d
                payable_by_date[pay_d] = money(payable_by_date.get(pay_d, 0.0) + amt)
                pos = positions.get(code)
                if pos and pos.round:
                    pos.round.div_earned = money(pos.round.div_earned + amt)
                per_code_div[code] = money(per_code_div.get(code, 0.0) + amt)
        # 3) 开盘撮合（上一交易日收盘意图）
        # 隔夜 gap 估算用：开盘前持仓份额
        shares_before = {c: p.shares for c, p in positions.items() if p.shares > 0}
        execute_pending(d, day_idx, total_days)
        for row in fills_today_rows:
            if row["filled"]:
                comm_today = money(comm_today + row["comm"])
                slip_today = money(slip_today + row["slip_cost"])
        # 4) 收盘估值
        mv_exact = 0.0
        pos_rows: list[dict[str, Any]] = []
        for code in sorted(positions.keys()):
            pos = positions[code]
            if pos.shares <= 0:
                continue
            bar = md.raw_bar_on(code, d)
            if bar is not None:
                px = float(bar[4])
                last_close[code] = px
                src = "close"
            else:
                px = last_close.get(code)
                if px is None:
                    raise StrategyError(f"{d} {code} 缺少估值价格")
                missing_price_events.append({"date": d, "code": code, "note": "停牌/无行情，沿用最近有效收盘价"})
                src = "last_close"
            mv_c = money(pos.shares * px)
            mv_exact += mv_c
            pos_rows.append({"c": code, "q": int(pos.shares), "px": px, "mv": mv_c, "src": src})
        mv = money(mv_exact)
        eq = money(cash + rec + mv)
        if eq > hwm:
            hwm = eq
        dd = round(eq / max(cfg.capital, hwm) - 1.0, 6)
        pnl = money(eq - prev_eq)
        gross = money(pnl - div_today + comm_today + slip_today)
        gap = 0.0
        for code, sh in shares_before.items():
            bar = md.raw_bar_on(code, d)
            pc = prev_close_map.get(code)
            if bar is not None and pc is not None:
                gap += sh * (float(bar[1]) - pc)
        gap = money(gap)
        resid = money(pnl - (gross + div_today - comm_today - slip_today))
        nav = round(eq / cfg.capital, 6) if cfg.capital > 0 else 0.0
        w = round((mv / eq), 6) if eq > 0 else 0.0
        daily.append({
            "d": d, "eq": eq, "nav": nav, "cash": cash, "rec": rec, "mv": mv, "w": w, "nh": len(pos_rows),
            "pos": pos_rows, "pnl": pnl, "dd": dd, "gross": gross, "gap": gap, "div": div_today,
            "comm": comm_today, "slip": slip_today, "resid": resid,
        })
        # 5) 登记日收盘锁权
        for code, ev in div_rec_by.get(d, []):
            pos = positions.get(code)
            entitlements[_event_key(code, ev)] = pos.shares if pos else 0
        # 6) 收盘回调（最后一日不再生成窗外意图）
        if k < total_days - 1:
            ctx = build_ctx(d, full_idx, eq, fills_today_rows)
            try:
                intents = on_close(ctx)
            except StrategyError:
                raise
            except Exception as exc:  # noqa: BLE001
                raise StrategyError(f"{d} on_close(ctx) 执行异常：{type(exc).__name__}: {exc}") from exc
            pending = intents_to_pending(intents, d, eq)
        # 7) 更新昨收 / 上一日权益
        for code in universe:
            bar = md.raw_bar_on(code, d)
            if bar is not None:
                prev_close_map[code] = float(bar[4])
                limit_ref[code] = float(bar[4])
                last_close[code] = float(bar[4])
        prev_eq = eq
        emit_progress(k, total_days, d, force=(k == total_days - 1))

    # 补充未平仓应收/未平仓状态给外层（summary.open_positions 后续由 bundle 计算）
    diag = {
        "blocked_count": blocked_count, "filled_count": filled_count,
        "missing_price_events": missing_price_events[:50],
        "per_code_realized": per_code_realized, "per_code_comm": per_code_comm, "per_code_slip": per_code_slip,
        "per_code_fills": per_code_fills, "per_code_div": per_code_div,
        "open_positions": [
            {"code": c, "shares": p.shares, "cost": p.cost, "first_buy_date": p.round.first_buy_date if p.round else None,
             "div_earned": money(p.round.div_earned) if p.round else 0.0, "round_id": p.round.round_id if p.round else None}
            for c, p in positions.items() if p.shares > 0
        ],
        "entitlements": {str(k): v for k, v in entitlements.items() if v},
        "payables": payable_by_date,
        "sdk_version": SDK_VERSION,
    }
    return BacktestResult(daily=daily, orders=orders, closed=closed, diagnostics=diag)
