"""独立账本核验：不读取引擎中间状态，仅由成交流水、原始行情与公司行为事件重建
现金、应收、份额、市值与每日权益，再与逐日结果逐日逐券比对（容差 0.01 元、份额 0 差）。
"""
from __future__ import annotations

from typing import Any

from .backtest import BacktestConfig, money, px3, round_shares
from .market_data import MarketData


def _event_key(code: str, e: dict[str, Any]) -> tuple:
    return (code, e.get("date"), e.get("type"), e.get("record_date"), e.get("pay_date"), round(float(e.get("div") or 0.0), 6))


def verify_ledger(
    md: MarketData, orders: list[dict[str, Any]], daily: list[dict[str, Any]], cfg: BacktestConfig,
    tolerance: float = 0.01,
) -> dict[str, Any]:
    if not daily:
        return {
            "passed": False, "rows_checked": 0, "max_eq_err": 0.0, "max_cash_err": 0.0, "max_rec_err": 0.0,
            "share_mismatch_days": 0, "first_bad": "无逐日数据", "tolerance": tolerance,
            "commission_rule_ok": False, "commission_violations": 0, "lot_violations": 0,
            "price_rule_violations": 0, "negative_cash_days": 0, "negative_share_days": 0,
            "missing_price_event_count": 0, "missing_price_events": [],
            "dual_engine": {"status": "待核", "label": "未接入第二引擎", "note": "独立账本仅核验账户恒等式，不等同双引擎逐单对账"},
            "metric_recompute": None,
            "recon": {"worst_pos_sum_err": 0.0, "worst_eq_sum_err": 0.0, "valuation_missing_days": 0, "passed": False, "missing_px_events": []},
        }
    days = [row["d"] for row in daily]
    dset = set(days)
    # 事件索引（只处理区间内日期）
    splits_by: dict[str, list[tuple[str, dict]]] = {}
    div_rec_by: dict[str, list[tuple[str, dict]]] = {}
    div_ex_by: dict[str, list[tuple[str, dict]]] = {}
    for code in md.codes:
        for ev in md.events.get(code, []):
            if ev["type"] == "split" and ev["date"] in dset:
                splits_by.setdefault(ev["date"], []).append((code, ev))
            elif ev["type"] == "dividend":
                if ev["date"] in dset:
                    div_ex_by.setdefault(ev["date"], []).append((code, ev))
                rd = ev.get("record_date") or ev["date"]
                if rd in dset:
                    div_rec_by.setdefault(rd, []).append((code, ev))
    orders_by_date: dict[str, list[dict[str, Any]]] = {}
    for o in orders:
        if o.get("filled"):
            orders_by_date.setdefault(o["exec_date"], []).append(o)
    for lst in orders_by_date.values():
        lst.sort(key=lambda x: int(x.get("seq") or 0))

    cash = money(cfg.capital)
    rec = 0.0
    shares: dict[str, int] = {}
    entitlements: dict[tuple, int] = {}
    payables: dict[str, float] = {}
    last_close: dict[str, float] = {}
    for code in md.codes:
        pc = md.last_close_before(code, days[0])
        if pc is not None:
            last_close[code] = pc

    max_eq_err = 0.0
    max_cash_err = 0.0
    max_rec_err = 0.0
    share_mismatch_days = 0
    commission_violations = 0
    lot_violations = 0
    price_rule_violations = 0
    negative_cash_days = 0
    negative_share_days = 0
    missing_price_events: list[dict[str, Any]] = []
    first_bad: dict[str, Any] | None = None
    worst_pos_sum_err = 0.0
    worst_eq_sum_err = 0.0

    for row in daily:
        d = row["d"]
        # 拆分：账户外独立重算份额（成本不参与现金/份额对账）
        for code, ev in splits_by.get(d, []):
            if shares.get(code, 0) > 0:
                shares[code] = max(1, round_shares(shares[code] * float(ev["factor"]), str(ev.get("rounding") or "ceil")))
        # 派息到账
        pay_amt = money(payables.pop(d, 0.0))
        if pay_amt > 0:
            cash = money(cash + pay_amt)
            rec = money(rec - pay_amt)
        # 除权应收
        for code, ev in div_ex_by.get(d, []):
            key = _event_key(code, ev)
            ent = entitlements.pop(key, 0)
            amt = money(ent * float(ev["div"]))
            if amt > 0:
                rec = money(rec + amt)
                pay_d = ev.get("pay_date") or d
                payables[pay_d] = money(payables.get(pay_d, 0.0) + amt)
        # 当日成交回放
        for o in orders_by_date.get(d, []):
            code = str(o["code"])
            bar = md.raw_bar_on(code, d)
            qty = int(o.get("shares") or 0)
            notional = float(o.get("notional") or 0.0)
            comm = float(o.get("comm") or 0.0)
            slip = float(o.get("slip_cost") or 0.0)
            open_px = float(o.get("open_px") or 0.0)
            if bar is None or abs(open_px - float(bar[1])) > 1e-6:
                price_rule_violations += 1
            if abs(notional - money(open_px * qty)) > tolerance:
                price_rule_violations += 1
            if abs(slip - money(notional * cfg.slippage)) > tolerance:
                price_rule_violations += 1
            if abs(comm - cfg.commission) > 0.005:
                commission_violations += 1
            kind = str(o.get("kind") or "")
            if kind in ("buy", "add"):
                if qty <= 0 or qty % cfg.lot != 0:
                    lot_violations += 1
                cash = money(cash - notional - slip - comm)
                shares[code] = shares.get(code, 0) + qty
            elif kind in ("sell", "reduce"):
                if qty <= 0:
                    lot_violations += 1
                cash = money(cash + notional - slip - comm)
                shares[code] = shares.get(code, 0) - qty
                if shares[code] < 0:
                    negative_share_days += 1
            else:
                # 非成交行不应出现在 filled 集合中
                price_rule_violations += 1
        # 登记日锁权
        for code, ev in div_rec_by.get(d, []):
            entitlements[_event_key(code, ev)] = shares.get(code, 0)
        # 收盘估值
        mv_exact = 0.0
        for code, q in shares.items():
            if q <= 0:
                continue
            bar = md.raw_bar_on(code, d)
            if bar is not None:
                px = float(bar[4])
                last_close[code] = px
            else:
                px = last_close.get(code)
                if px is None:
                    px = 0.0
                    missing_price_events.append({"date": d, "code": code, "note": "独立账本缺少估值价格"})
            mv_exact += q * px
        mv = money(mv_exact)
        eq = money(cash + rec + mv)
        eq_err = abs(eq - float(row["eq"]))
        cash_err = abs(cash - float(row["cash"]))
        rec_err = abs(rec - float(row["rec"]))
        max_eq_err = max(max_eq_err, eq_err)
        max_cash_err = max(max_cash_err, cash_err)
        max_rec_err = max(max_rec_err, rec_err)
        # 每日恒等式 eq = cash + rec + mv
        eq_sum_err = abs(float(row["eq"]) - (float(row["cash"]) + float(row["rec"]) + float(row["mv"])))
        worst_eq_sum_err = max(worst_eq_sum_err, eq_sum_err)
        # 逐券份额比对
        recon_pos: dict[str, int] = {}
        for p in row.get("pos", []):
            recon_pos[str(p.get("c"))] = int(p.get("q") or 0)
        mine = {c: q for c, q in shares.items() if q > 0}
        pos_err = 0.0
        if recon_pos != mine:
            share_mismatch_days += 1
            pos_err = float(sum(abs(recon_pos.get(c, 0) - mine.get(c, 0)) for c in set(recon_pos) | set(mine)))
            if first_bad is None:
                first_bad = {"date": d, "type": "shares", "expected": mine, "actual": recon_pos}
        worst_pos_sum_err = max(worst_pos_sum_err, pos_err)
        if cash < -tolerance:
            negative_cash_days += 1
        pnl_ident_err = abs(float(row.get("pnl", 0.0)) - (float(row.get("gross", 0.0)) + float(row.get("div", 0.0)) - float(row.get("comm", 0.0)) - float(row.get("slip", 0.0)) + float(row.get("resid", 0.0))))
        if (eq_err > tolerance or cash_err > tolerance or rec_err > tolerance) and first_bad is None:
            first_bad = {"date": d, "type": "money", "eq_diff": round(eq_err, 6), "cash_diff": round(cash_err, 6), "rec_diff": round(rec_err, 6)}
        if pnl_ident_err > tolerance and first_bad is None:
            first_bad = {"date": d, "type": "pnl_identity", "diff": round(pnl_ident_err, 6)}

    # 拒单费用复核：未成交拒单必须 0 费用
    bad_unfilled = sum(1 for o in orders if (not o.get("filled")) and (float(o.get("comm") or 0.0) != 0.0 or float(o.get("slip_cost") or 0.0) != 0.0))
    commission_violations += bad_unfilled
    commission_rule_ok = commission_violations == 0
    passed = bool(
        max_eq_err <= tolerance and max_cash_err <= tolerance and max_rec_err <= tolerance
        and share_mismatch_days == 0 and commission_rule_ok and lot_violations == 0
        and price_rule_violations == 0 and negative_cash_days == 0 and negative_share_days == 0
        and worst_eq_sum_err <= tolerance
    )
    return {
        "passed": passed,
        "rows_checked": len(daily),
        "max_eq_err": round(max_eq_err, 6),
        "max_cash_err": round(max_cash_err, 6),
        "max_rec_err": round(max_rec_err, 6),
        "share_mismatch_days": share_mismatch_days,
        "first_bad": first_bad,
        "tolerance": tolerance,
        "commission_rule_ok": commission_rule_ok,
        "commission_violations": commission_violations,
        "lot_violations": lot_violations,
        "price_rule_violations": price_rule_violations,
        "negative_cash_days": negative_cash_days,
        "negative_share_days": negative_share_days,
        "missing_price_event_count": len(missing_price_events),
        "missing_price_events": missing_price_events[:20],
        "dual_engine": {"status": "待核", "label": "桌面版：单引擎独立账本已核验", "note": "独立账本由成交流水与原始行情重算现金/份额/权益；未接入第二套独立引擎逐单对账，不宣称双引擎通过。"},
        "metric_recompute": None,
        "recon": {
            "worst_pos_sum_err": round(worst_pos_sum_err, 6),
            "worst_eq_sum_err": round(worst_eq_sum_err, 6),
            "valuation_missing_days": len({x["date"] for x in missing_price_events}),
            "passed": passed,
            "missing_px_events": missing_price_events[:20],
        },
    }
