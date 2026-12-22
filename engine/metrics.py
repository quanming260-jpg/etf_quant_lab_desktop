"""桌面引擎绩效指标、回撤区间、月度/年度/滚动统计、分布与归因（独立实现）。"""
from __future__ import annotations

import math
from datetime import date
from typing import Any

from .backtest import money


def _mean(xs: list[float]) -> float | None:
    return sum(xs) / len(xs) if xs else None


def _std(xs: list[float]) -> float | None:
    if len(xs) < 2:
        return None
    m = sum(xs) / len(xs)
    var = sum((x - m) ** 2 for x in xs) / (len(xs) - 1)
    return math.sqrt(max(0.0, var))


def _quantile(xs: list[float], q: float) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    pos = (len(s) - 1) * q
    lo = int(math.floor(pos)); hi = int(math.ceil(pos))
    return s[lo] if lo == hi else s[lo] + (s[hi] - s[lo]) * (pos - lo)


def _skew(xs: list[float]) -> float | None:
    n = len(xs)
    if n < 3:
        return None
    m = sum(xs) / n
    sd = math.sqrt(sum((x - m) ** 2 for x in xs) / n)
    if sd <= 0:
        return None
    return sum(((x - m) / sd) ** 3 for x in xs) / n


def _kurt(xs: list[float]) -> float | None:
    n = len(xs)
    if n < 4:
        return None
    m = sum(xs) / n
    sd = math.sqrt(sum((x - m) ** 2 for x in xs) / n)
    if sd <= 0:
        return None
    return sum(((x - m) / sd) ** 4 for x in xs) / n - 3.0


def _days_between(a: str, b: str) -> int:
    return (date.fromisoformat(b) - date.fromisoformat(a)).days


def build_episodes(daily: list[dict[str, Any]], capital: float) -> list[dict[str, Any]]:
    eps: list[dict[str, Any]] = []
    hwm = capital
    peak_idx = -1
    peak_eq = capital
    peak_date: str | None = None
    cur: dict[str, Any] | None = None
    for i, row in enumerate(daily):
        eq = float(row["eq"])
        if eq >= hwm - 1e-9:
            if cur is not None:
                cur["recovery_date"] = row["d"]
                cur["recovered"] = True
                cur["recovery_idx"] = i
                eps.append(cur)
                cur = None
            hwm = eq
            peak_idx = i
            peak_eq = eq
            peak_date = row["d"]
        else:
            if cur is None:
                cur = {
                    "peak_date": peak_date, "peak_is_initial": peak_idx < 0, "peak_equity": peak_eq,
                    "trough_date": row["d"], "trough_equity": eq, "trough_idx": i, "peak_idx": peak_idx,
                    "recovery_date": None, "recovered": False, "recovery_idx": None,
                }
            elif eq < cur["trough_equity"]:
                cur["trough_date"] = row["d"]; cur["trough_equity"] = eq; cur["trough_idx"] = i
    if cur is not None:
        eps.append(cur)
    out: list[dict[str, Any]] = []
    for e in eps:
        pi = e["peak_idx"]
        ti = e["trough_idx"]
        ri = e["recovery_idx"]
        base_date = e["peak_date"] or daily[0]["d"]
        depth = e["trough_equity"] / e["peak_equity"] - 1.0 if e["peak_equity"] > 0 else 0.0
        out.append({
            "peak_date": e["peak_date"], "peak_is_initial": e["peak_is_initial"], "peak_equity": round(e["peak_equity"], 2),
            "trough_date": e["trough_date"], "trough_equity": round(e["trough_equity"], 2), "trough_idx": ti, "peak_idx": pi,
            "recovery_date": e["recovery_date"], "recovered": bool(e["recovered"]), "recovery_idx": ri,
            "depth": round(depth, 6), "amount": money(e["peak_equity"] - e["trough_equity"]),
            "td_peak_trough": ti - max(-1, pi), "cd_peak_trough": _days_between(base_date, e["trough_date"]),
            "td_trough_recovery": (ri - ti) if ri is not None else None,
            "cd_trough_recovery": _days_between(e["trough_date"], e["recovery_date"]) if e["recovery_date"] else None,
            "td_peak_recovery": (ri - max(-1, pi)) if ri is not None else None,
            "cd_peak_recovery": _days_between(base_date, e["recovery_date"]) if e["recovery_date"] else None,
        })
    out.sort(key=lambda x: x["depth"])
    for i, e in enumerate(out):
        e["rank"] = i + 1
    return out


def monthly_series(daily: list[dict[str, Any]], capital: float) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not daily:
        return out
    base = capital
    start_i = 0
    for i in range(len(daily)):
        last_day_of_month = (i == len(daily) - 1) or daily[i + 1]["d"][:7] != daily[i]["d"][:7]
        if last_day_of_month:
            d = daily[i]["d"]
            eq = float(daily[i]["eq"])
            out.append({
                "year": int(d[:4]), "month": int(d[5:7]), "ret": round(eq / base - 1.0, 6) if base > 0 else 0.0,
                "end_date": d, "end_equity": round(eq, 2), "base_equity": round(base, 2),
            })
            base = eq
            start_i = i + 1
    _ = start_i
    return out


def yearly_series(daily: list[dict[str, Any]], closed: list[dict[str, Any]], capital: float) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not daily:
        return out
    by_year: dict[int, list[dict[str, Any]]] = {}
    for r in daily:
        by_year.setdefault(int(r["d"][:4]), []).append(r)
    base = capital
    for y in sorted(by_year):
        rows = by_year[y]
        end_eq = float(rows[-1]["eq"])
        mdd = min(float(r["dd"]) for r in rows)
        trades = sum(1 for c in closed if str(c.get("sell_date", "")).startswith(f"{y}-"))
        out.append({
            "year": y, "start": rows[0]["d"], "end": rows[-1]["d"],
            "ret": round(end_eq / base - 1.0, 6) if base > 0 else 0.0, "mdd": round(mdd, 6),
            "n_days": len(rows), "trades": trades, "start_equity": round(base, 2), "end_equity": round(end_eq, 2),
        })
        base = end_eq
    return out


def rolling_summary(daily: list[dict[str, Any]], months: int, capital: float) -> dict[str, Any]:
    out: dict[str, Any] = {
        "horizon_m": months, "n_windows": 0, "insufficient": False, "median_cagr": None, "mean_cagr": None,
        "max_cagr": None, "max_end": None, "min_cagr": None, "worst_mdd": None, "n_ge_30": 0,
        "n_mdd_le_20": 0, "n_both": 0, "points": [], "frozen_ref": None, "frozen_match": None,
    }
    if not daily:
        out["insufficient"] = True
        return out
    # 月末权益（含期初本金作为第 0 个月起点）
    month_ends: list[tuple[str, float]] = []
    for i, r in enumerate(daily):
        last = (i == len(daily) - 1) or daily[i + 1]["d"][:7] != r["d"][:7]
        if last:
            month_ends.append((r["d"], float(r["eq"])))
    # 至少需要 months 个月的数据
    if len(month_ends) < months:
        out["insufficient"] = True
        return out
    # 日期 → 下标
    d2i = {r["d"]: i for i, r in enumerate(daily)}
    pts: list[dict[str, Any]] = []
    cum = 1.0
    # 用每月末权益构建滚动窗口：起点为第 i 个月末（或期初本金），终点为 i+months 个月末
    eq_points: list[tuple[str, float]] = [("", capital)] + month_ends
    for i in range(0, len(month_ends) - months + 1):
        start_date = eq_points[i][0]
        start_eq = eq_points[i][1]
        end_date, end_eq = month_ends[i + months - 1]
        if start_eq <= 0 or end_eq <= 0:
            continue
        cagr = (end_eq / start_eq) ** (12.0 / months) - 1.0
        i0 = 0 if not start_date else d2i.get(start_date, 0)
        i1 = d2i.get(end_date, len(daily) - 1)
        window = daily[i0:i1 + 1]
        # 窗口内最大回撤（以窗口起点权益为初始高水位）
        hwm = start_eq
        worst = 0.0
        for r in window:
            peq = float(r["eq"])
            if peq > hwm:
                hwm = peq
            dd = peq / hwm - 1.0 if hwm > 0 else 0.0
            if dd < worst:
                worst = dd
        both = bool(cagr >= 0.30 and abs(worst) <= 0.20)
        pts.append({
            "start": start_date or daily[0]["d"], "end": end_date, "cagr": round(cagr, 6),
            "mdd": round(worst, 6), "both": both,
        })
    _ = cum
    out["points"] = pts
    out["n_windows"] = len(pts)
    if not pts:
        out["insufficient"] = True
        return out
    cagrs = [p["cagr"] for p in pts if p["cagr"] is not None]
    mdds = [p["mdd"] for p in pts]
    out["median_cagr"] = round(_quantile(cagrs, 0.5) or 0.0, 6)
    out["mean_cagr"] = round(sum(cagrs) / len(cagrs), 6)
    best = max(pts, key=lambda p: p["cagr"])
    out["max_cagr"] = round(best["cagr"], 6)
    out["max_end"] = best["end"]
    out["min_cagr"] = round(min(cagrs), 6)
    out["worst_mdd"] = round(min(mdds), 6)
    out["n_ge_30"] = sum(1 for c in cagrs if c >= 0.30)
    out["n_mdd_le_20"] = sum(1 for m in mdds if abs(m) <= 0.20)
    out["n_both"] = sum(1 for p in pts if p["both"])
    return out


def distribution(daily: list[dict[str, Any]], capital: float) -> dict[str, Any]:
    lo, w, nb = -0.06, 0.005, 24
    bins = [{"x0": round(lo + k * w, 6), "x1": round(lo + (k + 1) * w, 6), "count": 0} for k in range(nb)]
    rets: list[float] = []
    prev = capital
    for r in daily:
        eq = float(r["eq"])
        rets.append(eq / prev - 1.0 if prev > 0 else 0.0)
        prev = eq
    for x in rets:
        k = int(math.floor((x - lo) / w))
        if 0 <= k < nb:
            bins[k]["count"] += 1
    return {
        "bins": bins, "bin_width": w, "under": sum(1 for x in rets if x < lo),
        "over": sum(1 for x in rets if x >= lo + nb * w), "clip_lo": lo, "clip_hi": round(lo + nb * w, 6),
    }


def compute_summary_parts(daily: list[dict[str, Any]], closed: list[dict[str, Any]], orders: list[dict[str, Any]], capital: float) -> dict[str, Any]:
    """返回 headline、metrics、monthly、yearly、rolling、distribution、episodes、exposure、exit_reasons。"""
    final_eq = float(daily[-1]["eq"]) if daily else capital
    start_d = daily[0]["d"] if daily else ""
    end_d = daily[-1]["d"] if daily else ""
    span_days = max(1, _days_between(start_d, end_d)) if daily else 0
    total_return = final_eq / capital - 1.0 if capital > 0 else 0.0
    cagr = ((final_eq / capital) ** (365.25 / span_days) - 1.0) if (capital > 0 and final_eq > 0 and span_days > 0) else 0.0
    rets: list[float] = []
    prev = capital
    for r in daily:
        eq = float(r["eq"])
        rets.append(eq / prev - 1.0 if prev > 0 else 0.0)
        prev = eq
    vol = _std(rets[1:] if len(rets) > 1 else rets)
    vol_ann = vol * math.sqrt(252) if vol is not None else None
    mean_ret = _mean(rets[1:] if len(rets) > 1 else rets)
    sharpe = (mean_ret * 252 / vol_ann) if (mean_ret is not None and vol_ann and vol_ann > 0) else None
    # Sortino
    downside = [min(0.0, x) for x in (rets[1:] if len(rets) > 1 else rets)]
    dd_dev = math.sqrt(sum(x * x for x in downside) / max(1, len(downside)))
    sortino = (mean_ret * 252 / (dd_dev * math.sqrt(252))) if (mean_ret is not None and dd_dev > 0) else None
    eps = build_episodes(daily, capital)
    mdd = float(min((r["dd"] for r in daily), default=0.0))
    mdd_abs = abs(mdd) if mdd else 0.0
    calmar = cagr / mdd_abs if mdd_abs > 1e-12 else None
    w = [float(r["w"]) for r in daily]
    avg_pos = sum(w) / len(w) if w else 0.0
    max_pos = max(w) if w else 0.0
    flat_days = sum(1 for r in daily if int(r.get("nh", 0)) == 0)
    max_consec = 0; cur_consec = 0
    for r in daily:
        if int(r.get("nh", 0)) == 0:
            cur_consec += 1; max_consec = max(max_consec, cur_consec)
        else:
            cur_consec = 0
    # 最长水下（dd<0 连续交易日）
    uw = 0; longest_uw = 0
    for r in daily:
        if float(r["dd"]) < -1e-9:
            uw += 1; longest_uw = max(longest_uw, uw)
        else:
            uw = 0
    # 最大回撤峰谷（与 episodes 对齐）
    worst_ep = eps[0] if eps else None
    peak_date = worst_ep["peak_date"] if worst_ep else None
    trough_date = worst_ep["trough_date"] if worst_ep else end_d
    recovered = bool(worst_ep["recovered"]) if worst_ep else True
    recovery_date = worst_ep["recovery_date"] if worst_ep else None
    mdd_amount = abs(worst_ep["amount"]) if worst_ep else 0.0
    pnls = [float(c.get("net_pnl") or 0.0) for c in closed]
    wins = [x for x in pnls if x > 0]
    losses = [x for x in pnls if x < 0]
    win_rate = (len(wins) / len(pnls)) if pnls else None
    avg_win = (sum(wins) / len(wins)) if wins else None
    avg_loss = (sum(losses) / len(losses)) if losses else None
    plr = (avg_win / abs(avg_loss)) if (avg_win is not None and avg_loss not in (None, 0)) else None
    best_trade = max(pnls) if pnls else None
    worst_trade = min(pnls) if pnls else None
    holds = [int(c.get("hold_tdays") or 0) for c in closed]
    avg_hold = (sum(holds) / len(holds)) if holds else None
    median_hold = _quantile([float(x) for x in holds], 0.5) if holds else None
    best_i = max(range(len(rets)), key=lambda i: rets[i]) if rets else 0
    worst_i = min(range(len(rets)), key=lambda i: rets[i]) if rets else 0
    comm_total = money(sum(float(o.get("comm") or 0.0) for o in orders if o.get("filled")))
    slip_total = money(sum(float(o.get("slip_cost") or 0.0) for o in orders if o.get("filled")))
    n_filled = sum(1 for o in orders if o.get("filled"))
    n_unfilled = sum(1 for o in orders if not o.get("filled"))

    headline = {
        "final_equity": round(final_eq, 2), "total_return": round(total_return, 6), "cagr": round(cagr, 6),
        "mdd": round(mdd, 6), "sharpe": round(sharpe, 6) if sharpe is not None else None,
        "win_rate": round(win_rate, 6) if win_rate is not None else None, "avg_position": round(avg_pos, 6),
        "n_filled": n_filled, "n_closed": len(closed), "calmar": round(calmar, 6) if calmar is not None else None,
        "mdd_peak_date": peak_date, "mdd_trough_date": trough_date, "mdd_recovered": recovered,
        "mdd_recovery_date": recovery_date, "mdd_amount": round(mdd_amount, 2), "max_position": round(max_pos, 6),
        "flat_days": flat_days, "max_consecutive_flat": max_consec, "best_day": round(rets[best_i], 6) if rets else 0.0,
        "worst_day": round(rets[worst_i], 6) if rets else 0.0,
        "best_day_date": daily[best_i]["d"] if daily else "", "worst_day_date": daily[worst_i]["d"] if daily else "",
        "vol": round(vol_ann, 6) if vol_ann is not None else None,
        "sortino": round(sortino, 6) if sortino is not None else None,
        "underwater_days": sum(1 for r in daily if float(r["dd"]) < -1e-9), "longest_underwater_td": longest_uw,
    }

    def metric(key: str, label: str, group: str, value: Any, unit: str, fmt: str, formula: str, note: str | None = None) -> dict[str, Any]:
        return {"key": key, "label": label, "group": group, "value": value, "unit": unit, "fmt": fmt, "formula": formula, "note": note}

    rets_ex = rets[1:] if len(rets) > 1 else rets
    metrics = [
        metric("final_equity", "期末权益", "收益", headline["final_equity"], "元", "money", "现金 + 应收 + 持仓市值"),
        metric("total_return", "累计收益率", "收益", headline["total_return"], "%", "pct", "期末权益 / 本金 − 1"),
        metric("cagr", "费后复合年化", "收益", headline["cagr"], "%", "pct", "(期末/本金)^(365.25/自然日差) − 1", f"自然日 {span_days}"),
        metric("mdd", "最大回撤", "风险", headline["mdd"], "%", "pct_signed", "min(权益 / max(初始本金, 历史最高) − 1)"),
        metric("vol", "年化波动率", "风险", headline["vol"], "%", "pct", "日收益样本标准差 × √252"),
        metric("sharpe", "夏普比率", "风险调整", headline["sharpe"], "", "num2", "日均收益 × 252 / 年化波动"),
        metric("sortino", "索提诺比率", "风险调整", headline["sortino"], "", "num2", "日均收益 × 252 / 下行年化波动"),
        metric("calmar", "卡玛比率", "风险调整", headline["calmar"], "", "num2", "年化收益 / |最大回撤|"),
        metric("win_rate", "已平仓胜率", "交易", headline["win_rate"], "%", "pct", "盈利平仓笔数 / 平仓笔数"),
        metric("avg_win", "平均盈利", "交易", round(avg_win, 2) if avg_win is not None else None, "元", "money", "盈利平仓净收益均值"),
        metric("avg_loss", "平均亏损", "交易", round(avg_loss, 2) if avg_loss is not None else None, "元", "money", "亏损平仓净收益均值"),
        metric("plr", "盈亏比", "交易", round(plr, 4) if plr is not None else None, "", "num2", "平均盈利 / |平均亏损|"),
        metric("best_trade", "最大盈利交易", "交易", round(best_trade, 2) if best_trade is not None else None, "元", "money", "已平仓单笔最大净收益"),
        metric("worst_trade", "最大亏损交易", "交易", round(worst_trade, 2) if worst_trade is not None else None, "元", "money", "已平仓单笔最大净亏损"),
        metric("avg_hold_td", "平均持有", "交易", round(avg_hold, 2) if avg_hold is not None else None, "交易日", "num1", "已平仓持有交易日均值"),
        metric("median_hold_td", "中位持有", "交易", round(median_hold, 2) if median_hold is not None else None, "交易日", "num1", "已平仓持有交易日中位数"),
        metric("n_filled", "成交笔数", "交易", n_filled, "笔", "int", "filled=true 的委托笔数", f"拒单 {n_unfilled} 笔"),
        metric("n_closed", "已平仓回合", "交易", len(closed), "笔", "int", "由零到持有再归零的回合数"),
        metric("avg_position", "平均仓位", "仓位", headline["avg_position"], "%", "pct", "逐日持仓市值 / 权益 均值"),
        metric("max_position", "最高仓位", "仓位", headline["max_position"], "%", "pct", "逐日仓位最大值"),
        metric("flat_days", "空仓天数", "仓位", flat_days, "日", "int", "持仓数量为 0 的交易日数"),
        metric("commission", "佣金合计", "成本", comm_total, "元", "money", "成交笔数 × 0.30 元/笔（拒单 0）"),
        metric("slippage", "滑点成本合计", "成本", slip_total, "元", "money", "原价成交额 × 单边滑点率"),
        metric("n_days", "交易日数", "区间", len(daily), "日", "int", "回测区间交易日数", f"自然日 {span_days}"),
        metric("skew", "日收益偏度", "分布", round(_skew(rets_ex), 6) if _skew(rets_ex) is not None else None, "", "num2", "日收益样本偏度"),
        metric("kurtosis", "日收益超额峰度", "分布", round(_kurt(rets_ex), 6) if _kurt(rets_ex) is not None else None, "", "num2", "日收益样本超额峰度"),
        metric("p05", "5% 分位日收益", "分布", _quantile(rets_ex, 0.05), "%", "pct", "日收益 5% 分位"),
        metric("median_day", "中位日收益", "分布", _quantile(rets_ex, 0.5), "%", "pct", "日收益中位数"),
        metric("p95", "95% 分位日收益", "分布", _quantile(rets_ex, 0.95), "%", "pct", "日收益 95% 分位"),
        metric("best_day", "最佳单日", "分布", headline["best_day"], "%", "pct", "最佳单日收益", headline["best_day_date"]),
        metric("worst_day", "最差单日", "分布", headline["worst_day"], "%", "pct", "最差单日收益", headline["worst_day_date"]),
    ]
    # 月度/年度/滚动/分布
    monthly = monthly_series(daily, capital)
    yearly = yearly_series(daily, closed, capital)
    rolling = {str(h): rolling_summary(daily, h, capital) for h in (12, 24, 36, 60)}
    dist = distribution(daily, capital)
    exposure = {
        "avg_position": round(avg_pos, 6), "max_position": round(max_pos, 6), "min_position": round(min(w), 6) if w else 0.0,
        "flat_days": flat_days, "flat_ratio": round(flat_days / len(daily), 6) if daily else 0.0,
        "max_consecutive_flat": max_consec, "flat_spells": 0,
    }
    spells = 0; prev_flat = False
    for r in daily:
        is_flat = int(r.get("nh", 0)) == 0
        if is_flat and not prev_flat:
            spells += 1
        prev_flat = is_flat
    exposure["flat_spells"] = spells
    # 退出原因统计
    ex_map: dict[str, dict[str, Any]] = {}
    for c in closed:
        cat = str(c.get("exit_category") or c.get("exit_label") or "其他")
        rec = ex_map.setdefault(cat, {"category": cat, "count": 0, "net_pnl": 0.0, "wins": 0, "win_rate": None, "reasons": []})
        rec["count"] += 1
        rec["net_pnl"] = money(rec["net_pnl"] + float(c.get("net_pnl") or 0.0))
        rec["wins"] += 1 if c.get("win") else 0
        rs = str(c.get("exit_reason") or "")
        if rs and rs not in rec["reasons"]:
            rec["reasons"].append(rs)
    exit_reasons = []
    for rec in ex_map.values():
        rec["win_rate"] = round(rec["wins"] / rec["count"], 6) if rec["count"] else None
        exit_reasons.append(rec)
    exit_reasons.sort(key=lambda x: x["count"], reverse=True)
    return {
        "headline": headline, "metrics": metrics, "monthly": monthly, "yearly": yearly, "rolling": rolling,
        "distribution": dist, "episodes": eps, "exposure": exposure, "exit_reasons": exit_reasons,
        "trade_stats": {"avg_win": avg_win, "avg_loss": avg_loss, "plr": plr, "best_trade": best_trade, "worst_trade": worst_trade},
    }
