"""把回测结果装配为与 src/types.ts 兼容的 RunBundle + RunManifest，并严格 JSON 落盘。"""
from __future__ import annotations

import hashlib
import json
import math
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import ENGINE_VERSION, SDK_VERSION
from .backtest import BacktestConfig, BacktestResult, money
from .ledger import verify_ledger
from .market_data import MarketData
from .metrics import compute_summary_parts


def _sanitize(obj: Any) -> Any:
    """把 NaN/Inf 转为 None，确保严格 JSON（allow_nan=False）。"""
    if isinstance(obj, float):
        if not math.isfinite(obj):
            return None
        return obj
    if isinstance(obj, dict):
        return {str(k): _sanitize(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_sanitize(v) for v in obj]
    return obj


def dump_json_strict(path: Path | str, obj: Any) -> bytes:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(_sanitize(obj), ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    data = text.encode("utf-8")
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, p)
    return data


def _sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def build_bundle(md: MarketData, cfg: BacktestConfig, res: BacktestResult, meta: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    daily = res.daily
    orders = res.orders
    closed = res.closed
    diag = res.diagnostics
    capital = float(cfg.capital)
    parts = compute_summary_parts(daily, closed, orders, capital)
    headline = parts["headline"]
    final_eq = float(headline["final_equity"])
    equity_change = money(final_eq - capital)
    ledger = verify_ledger(md, orders, daily, cfg)
    # ---- 归因 ----
    last_row = daily[-1] if daily else {"pos": []}
    last_pos = {str(p["c"]): p for p in last_row.get("pos", [])}
    sec_codes = sorted(set(list(diag.get("per_code_comm", {}).keys()) + [str(c["code"]) for c in closed] + list(last_pos.keys())))
    by_sec: list[dict[str, Any]] = []
    closed_by: dict[str, dict[str, Any]] = {}
    for c in closed:
        rec = closed_by.setdefault(c["code"], {"net": 0.0, "div": 0.0, "wins": 0, "n": 0})
        rec["net"] = money(rec["net"] + float(c["net_pnl"]))
        rec["div"] = money(rec["div"] + float(c.get("div_earned") or 0.0))
        rec["wins"] += 1 if c.get("win") else 0
        rec["n"] += 1
    open_diag = {str(x["code"]): x for x in diag.get("open_positions", [])}
    for code in sec_codes:
        cb = closed_by.get(code, {"net": 0.0, "div": 0.0, "wins": 0, "n": 0})
        open_net = 0.0
        open_div = 0.0
        if code in last_pos and code in open_diag:
            mv = float(last_pos[code]["mv"] or 0.0)
            cost = float(open_diag[code]["cost"] or 0.0)
            open_net = mv - cost
            open_div = float(open_diag[code].get("div_earned") or 0.0)
        net = money(cb["net"] + open_net + open_div)
        comm = money(diag.get("per_code_comm", {}).get(code, 0.0))
        slip = money(diag.get("per_code_slip", {}).get(code, 0.0))
        div = money(cb["div"] + open_div)
        gross = money(net + comm + slip - div)
        info = md.meta.get(code, {})
        by_sec.append({
            "code": code, "name": info.get("name", code), "group": info.get("group", "其他"),
            "gross_pnl": gross, "div": div, "commission": comm, "slippage": slip, "net": net,
            "overnight_gap": 0.0, "n_fills": int(diag.get("per_code_fills", {}).get(code, 0)),
            "n_closed": int(cb["n"]), "wins": int(cb["wins"]),
        })
    by_sec.sort(key=lambda x: x["net"], reverse=True)
    groups: dict[str, dict[str, Any]] = {}
    for x in by_sec:
        g = groups.setdefault(x["group"], {"group": x["group"], "gross_pnl": 0.0, "div": 0.0, "commission": 0.0, "slippage": 0.0, "net": 0.0, "overnight_gap": 0.0, "n_codes": 0})
        for k in ("gross_pnl", "div", "commission", "slippage", "net"):
            g[k] = money(g[k] + float(x[k]))
        g["n_codes"] += 1
    by_group = sorted(groups.values(), key=lambda x: x["net"], reverse=True)
    attributed = money(sum(float(x["net"]) for x in by_sec))
    total_div = money(sum(float(r.get("div") or 0.0) for r in daily))
    total_comm = money(sum(float(o.get("comm") or 0.0) for o in orders if o.get("filled")))
    total_slip = money(sum(float(o.get("slip_cost") or 0.0) for o in orders if o.get("filled")))
    total_gap = money(sum(float(r.get("gap") or 0.0) for r in daily))
    total_gap_neg = money(sum(min(0.0, float(r.get("gap") or 0.0)) for r in daily))
    residual = money(equity_change - attributed)
    attribution = {
        "by_security": by_sec, "by_group": by_group,
        "fees": {"commission": total_comm, "slippage": total_slip, "total": money(total_comm + total_slip)},
        "dividends": total_div, "gross_pnl": money(equity_change - total_div + total_comm + total_slip),
        "overnight_gap": total_gap, "overnight_gap_negative": total_gap_neg,
        "net_pnl": equity_change, "equity_change": equity_change, "residual": residual,
        "alignment_ok": abs(residual) <= max(1.0, abs(equity_change) * 0.002),
    }
    # ---- 运行元信息 ----
    start = daily[0]["d"] if daily else ""
    end = daily[-1]["d"] if daily else ""
    run_id = str(meta["run_id"])
    kind = str(meta.get("kind", "preset"))
    strategy_id = str(meta.get("strategy_id", "UNKNOWN"))
    engine_code = str(meta.get("engine_code", f"DESKTOP_{strategy_id}"))
    engine_label = str(meta.get("engine_label", f"桌面统一口径 · {meta.get('strategy_name', strategy_id)}"))
    engine_status = str(meta.get("engine_status", "桌面统一口径 · 独立账本已核验" if ledger["passed"] else "桌面统一口径 · 账本待核"))
    default_audit = "桌面统一口径" if kind == "preset" else ("用户脚本，未独立验证" if kind == "user_script" else "受管策略")
    audit_status = str(meta.get("audit_status", default_audit))
    if kind == "preset":
        run_mode_label = "本机独立引擎 · 桌面统一口径"
    elif kind == "user_script":
        run_mode_label = "本机独立引擎 · 用户脚本（未独立验证）"
    else:
        run_mode_label = "本机独立引擎 · 受管策略"
    run_mode_label = str(meta.get("run_mode_label") or run_mode_label)
    now_iso = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    n_filled = int(headline["n_filled"])
    n_unfilled = sum(1 for o in orders if not o.get("filled"))
    target = {
        "cagr_target": 0.3, "mdd_target": 0.2, "calmar_target": 1.5,
        "cagr_gap_pp": round((float(headline["cagr"]) - 0.3) * 100, 4),
        "mdd_excess_pp": round((abs(float(headline["mdd"])) - 0.2) * 100, 4),
        "calmar_gap": round(float(headline["calmar"]) - 1.5, 6) if headline["calmar"] is not None else None,
        "joint_met": bool(float(headline["cagr"]) >= 0.3 and abs(float(headline["mdd"])) <= 0.2),
    }
    notes = list(meta.get("notes", []))
    notes += [
        "本结果由桌面版独立引擎（桌面统一口径）在本机计算，不代表冻结研究审计结论。",
        "统一账户：T 日收盘意图 → 次日开盘原价撮合；不预支同开盘卖款；佣金 0.30 元/笔；滑点单边计入成本不重复扣除。",
    ]
    if kind == "user_script":
        notes.append("用户脚本，未独立验证：该结果来自你确认信任并运行的外部 Python 策略，程序未提供操作系统级沙箱。")
    run_meta: dict[str, Any] = {
        "run_id": run_id, "strategy_id": strategy_id, "strategy_name": str(meta.get("strategy_name", strategy_id)),
        "strategy_version": str(meta.get("strategy_version", "desktop")), "execution": str(meta.get("execution", "桌面统一口径 · 次日开盘执行")),
        "engine_code": engine_code, "engine_label": engine_label, "engine_status": engine_status,
        "window": f"desktop_{start}_{end}" if start else "desktop", "window_label": f"{start} → {end} · 桌面回测",
        "run_mode": "desktop", "run_mode_label": run_mode_label,
        "capital": capital, "start": start, "end": end, "n_days": len(daily),
        "n_orders": len(orders), "n_filled": n_filled, "n_unfilled": n_unfilled, "n_closed": len(closed),
        "cost_model": {"commission_per_fill": float(cfg.commission), "slippage_one_way": float(cfg.slippage), "cash_rate": 0.0},
        "data_snapshot": f"{md.source_label} · 数据版本 {md.data_version}", "data_variant": md.source,
        "source_files": [{
            "path": f"desktop://data/{md.source}/{md.data_version}", "sha256": md.data_version,
            "bytes": int(sum(len(md.raw.get(c, [])) for c in md.codes)), "rows": int(sum(len(md.raw.get(c, [])) for c in md.codes)),
        }],
        "input_hash": md.data_version, "imported_at": now_iso, "created_at": now_iso,
        "has_daily": True, "has_orders": True, "has_closed": True, "notes": notes,
        "audit_status": audit_status, "series_kind": "desktop",
        "final_equity": headline["final_equity"], "total_return": headline["total_return"], "cagr": headline["cagr"],
        "mdd": headline["mdd"], "sharpe": headline["sharpe"], "win_rate": headline["win_rate"],
        "avg_position": headline["avg_position"], "calmar": headline["calmar"],
        "underwater_days": headline["underwater_days"], "longest_underwater_td": headline["longest_underwater_td"],
        "headline": headline, "target": target,
        "strategy_kind": kind,
        "script_sha256": meta.get("script_sha256"),
        "script_filename": meta.get("script_filename"),
        "data_quality": md.quality,
        "ledger_passed": bool(ledger["passed"]),
        **dict(meta.get("run_meta_extra") or {}),
    }
    # open positions
    last_trade_by: dict[str, str] = {}
    for o in orders:
        if o.get("filled"):
            last_trade_by[o["code"]] = o["exec_date"]
    open_positions = []
    for code, p in last_pos.items():
        info = md.meta.get(code, {})
        od = open_diag.get(code, {})
        open_positions.append({
            "code": code, "name": info.get("name", code), "shares": int(p["q"]),
            "last_trade_date": last_trade_by.get(code), "first_buy_date": od.get("first_buy_date"),
            "last_close": p.get("px"),
        })
    summary: dict[str, Any] = {
        "run": run_meta, "headline": headline, "target": target, "metrics": parts["metrics"],
        "monthly": parts["monthly"], "yearly": parts["yearly"], "rolling": parts["rolling"],
        "distribution": parts["distribution"], "drawdowns": parts["episodes"], "attribution": attribution,
        "ledger": ledger, "reentry": {}, "exit_reasons": parts["exit_reasons"], "exposure": parts["exposure"],
        "benchmark": {
            "available": False, "matched": False, "label": "桌面统一口径未启用基准对照（仅策略自身结果）",
            "checks": [{"name": "桌面基准", "ok": False, "detail": "桌面版未接入基准对照口径，不显示基准与超额"}],
            "metrics": None, "relative_metrics": [],
        },
        "frozen_check": None,
        "conventions": {
            "execution": "T 日收盘意图 → 下一交易日开盘原价撮合；不预支同开盘卖款；买入 100 份整手，减仓/清仓允许零股",
            "cost": "佣金 0.30 元/笔（拒单 0）；滑点单边计入成本，有效成交价仅展示",
            "corporate_actions": "拆分同步份额/成本/在途数量；分红登记日锁权 → 除权日记应收 → 派息日转现金",
            "valuation": "原始收盘价估值（停牌沿用最近有效收盘价）；eq = cash + rec + mv；pnl = gross + div − comm − slip + resid",
            "caliber": "桌面统一口径（非原版复现）；预设由桌面版独立实现，不引用外部脚本或冻结研究结果",
        },
        "open_positions": open_positions,
        "data_source": {"source": md.source, "label": md.source_label, "quality": md.quality, "data_version": md.data_version,
                        "coverage": md.coverage, "events_count": int(sum(len(md.events.get(c, [])) for c in md.codes))},
    }
    bundle = {"summary": summary, "daily": daily, "orders": orders, "closed": closed, "rounds": []}
    manifest: dict[str, Any] = {
        "schema": "eql.desktop.run_manifest.v1",
        "run_id": run_id, "created_at": now_iso,
        "engine": {"name": "eql-desktop-engine", "version": ENGINE_VERSION, "sdk_version": SDK_VERSION,
                   "mode": "desktop_unified",
                   "reproducibility": str(meta.get("reproducibility") or ("desktop_unified" if kind == "preset" else "user_script_unverified"))},
        "strategy": {
            "kind": kind, "id": strategy_id, "name": str(meta.get("strategy_name", strategy_id)),
            "version": str(meta.get("strategy_version", "desktop")),
            "source": str(meta.get("strategy_source") or ("builtin_preset" if kind == "preset" else "external_user_script")),
            "script_filename": meta.get("script_filename"), "script_sha256": meta.get("script_sha256"),
            "preset_id": meta.get("preset_id"),
            "reproduction_level": str(meta.get("reproduction_level") or ("桌面统一口径（非原版复现）" if kind == "preset" else ("用户脚本，未独立验证" if kind == "user_script" else "受管策略"))),
        },
        "params": {
            "capital": capital, "start": start, "end": end, "commission_per_fill": float(cfg.commission),
            "slippage_one_way": float(cfg.slippage), "lot": int(cfg.lot), "price_limit": float(cfg.price_limit),
        },
        "execution_profile": {
            "signal_timing": "T 日收盘", "execution_timing": "T+1 开盘", "price_basis": "原始开盘价",
            "order_priority": ["SELL", "REDUCE", "ADD", "BUY"], "no_pre_spend_same_open_sells": True,
            "t_plus_1": "除 is_t0 标的外 T+1；减仓/清仓允许零股；买入 100 份整手",
            "cash_shortfall": "拒单并记录，不静默缩放", "rounding": "金额四舍五入到分；价格 3 位最小变动；份额整数",
        },
        "data": {
            "source": md.source, "source_label": md.source_label, "quality": md.quality, "data_version": md.data_version,
            "snapshot_id": f"desktop://data/{md.source}/{md.data_version}", "calendar_start": md.calendar[0] if md.calendar else None,
            "calendar_end": md.calendar[-1] if md.calendar else None, "n_codes": len(md.codes), "codes": md.codes,
            "coverage": md.coverage,
            "events_count": int(sum(len(md.events.get(c, [])) for c in md.codes)),
            "events_note": "合成示例行情内置 510500 拆分与 510300 分红事件；公开源未导入公司行为事件，仅按不复权日线处理",
        },
        "validation": {
            "ledger_passed": bool(ledger["passed"]), "rows_checked": ledger["rows_checked"],
            "max_eq_err": ledger["max_eq_err"], "max_cash_err": ledger["max_cash_err"], "max_rec_err": ledger["max_rec_err"],
            "share_mismatch_days": ledger["share_mismatch_days"], "commission_rule_ok": ledger["commission_rule_ok"],
            "lot_violations": ledger["lot_violations"], "price_rule_violations": ledger["price_rule_violations"],
            "acceptance_status": "PASS" if ledger["passed"] else "FAIL",
        },
        "warnings": list(meta.get("warnings", [])),
        "bundle_files": [],
        "bars_snapshot": f"desktop://runs/{run_id}/bars",
    }
    return bundle, manifest


def write_run_dir(out_dir: Path | str, md: MarketData, bundle: dict[str, Any], manifest: dict[str, Any]) -> dict[str, Any]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    files: list[dict[str, Any]] = []
    for name, key in (("summary.json", "summary"), ("daily.json", "daily"), ("orders.json", "orders"), ("closed.json", "closed"), ("rounds.json", "rounds")):
        p = out / name
        data = dump_json_strict(p, bundle[key])
        files.append({"path": name, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data),
                      "rows": len(bundle[key]) if isinstance(bundle[key], list) else None})
    # 行情快照（按 run_id 固化，重开旧回测不显示新行情）
    bars_dir = out / "bars"
    bars_dir.mkdir(parents=True, exist_ok=True)
    bar_files: list[dict[str, Any]] = []
    for code in md.codes:
        bf = md.barfile_json(code)
        p = bars_dir / f"{code}.json"
        data = dump_json_strict(p, bf)
        bar_files.append({"code": code, "sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data), "rows": bf["n"]})
    manifest["bundle_files"] = files
    manifest["bars_files"] = bar_files
    mp = out / "manifest.json"
    mdata = dump_json_strict(mp, manifest)
    return {"manifest_bytes": len(mdata), "manifest_sha256": hashlib.sha256(mdata).hexdigest(), "files": files, "bars": bar_files}


def verify_run_dir_manifest(run_dir: Path | str) -> dict[str, Any]:
    d = Path(run_dir)
    mp = d / "manifest.json"
    if not mp.exists():
        return {"ok": False, "reason": "缺少 manifest.json"}
    manifest = json.loads(mp.read_text(encoding="utf-8"))
    bad: list[str] = []
    for f in manifest.get("bundle_files", []):
        p = d / f["path"]
        if not p.exists() or _sha256_file(p) != f["sha256"]:
            bad.append(f["path"])
    for f in manifest.get("bars_files", []):
        p = d / "bars" / f"{f['code']}.json"
        if not p.exists() or _sha256_file(p) != f["sha256"]:
            bad.append(f"bars/{f['code']}.json")
    return {"ok": not bad, "bad": bad, "run_id": manifest.get("run_id")}
