"""桌面版行情模型：原始日线 + 公司行为事件 → 因果总回报信号价；合成离线示例行情。

- 所有价格均为人民币元；ETF 价格最小变动单位 0.001 元，份额为整数份。
- 信号价（basis='signal'）采用**前向因果递推**：每日收益只使用当日已发生的拆分/分红事件，
  天然免疫未来事件与前视偏差；拆分/分红调整由因子完成，绝不向后篡改历史。
"""
from __future__ import annotations

import bisect
import hashlib
import json
import math
import random
from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any, Iterable

# 公开 ETF 基础信息（仅桌面版使用；公网合成演示构建不包含本文件）
ETF_META: dict[str, dict[str, Any]] = {
    "510300": {"name": "沪深300ETF", "group": "A股宽基", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "510500": {"name": "中证500ETF", "group": "A股宽基", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "159915": {"name": "创业板ETF", "group": "成长", "is_qdii": False, "is_t0": False, "exchange": "SZ"},
    "588000": {"name": "科创50ETF", "group": "成长", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512100": {"name": "中证1000ETF", "group": "小盘", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512480": {"name": "半导体ETF", "group": "行业", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512800": {"name": "银行ETF", "group": "金融", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512880": {"name": "证券ETF", "group": "金融", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512660": {"name": "军工ETF", "group": "行业", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512010": {"name": "医药ETF", "group": "行业", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512170": {"name": "医疗ETF", "group": "行业", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "512400": {"name": "有色金属ETF", "group": "有色商品", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "159928": {"name": "消费ETF", "group": "行业", "is_qdii": False, "is_t0": False, "exchange": "SZ"},
    "515790": {"name": "光伏ETF", "group": "行业", "is_qdii": False, "is_t0": False, "exchange": "SH"},
    "518880": {"name": "黄金ETF", "group": "黄金", "is_qdii": False, "is_t0": True, "exchange": "SH"},
    "511010": {"name": "国债ETF", "group": "国债", "is_qdii": False, "is_t0": True, "exchange": "SH"},
    "513100": {"name": "纳指ETF", "group": "QDII", "is_qdii": True, "is_t0": True, "exchange": "SH"},
    "513180": {"name": "恒生科技ETF", "group": "QDII", "is_qdii": True, "is_t0": True, "exchange": "SH"},
}

ALL_CODES: list[str] = list(ETF_META.keys())
PRESET_UNIVERSES: dict[str, list[str]] = {
    "DEMO_MA": ["510300", "518880"],
}
SYNTHETIC_START = "2021-01-04"
SYNTHETIC_END = "2024-12-31"


@dataclass
class MarketData:
    codes: list[str]
    meta: dict[str, dict[str, Any]]
    raw: dict[str, list[tuple[str, float, float, float, float, float | None, float | None]]]
    events: dict[str, list[dict[str, Any]]]
    source: str = "synthetic"
    source_label: str = "内置合成离线示例行情"
    quality: str = "synthetic"
    data_version: str = ""
    coverage: dict[str, Any] = field(default_factory=dict)
    _dates: dict[str, list[str]] = field(default_factory=dict, repr=False)
    _sig: dict[str, list[tuple[str, float, float, float, float, float | None]]] = field(default_factory=dict, repr=False)

    def __post_init__(self) -> None:
        cal_set: set[str] = set()
        for code in self.codes:
            rows = sorted(self.raw.get(code, []), key=lambda x: x[0])
            self.raw[code] = rows
            self._dates[code] = [r[0] for r in rows]
            cal_set.update(self._dates[code])
        self.calendar: list[str] = sorted(cal_set)
        # 对齐事件日期到交易日（除权日/派息日向后对齐，登记日向前对齐）
        for code in self.codes:
            self.events[code] = self._normalize_events(code, self.events.get(code, []))
        if not self.data_version:
            self.data_version = self._compute_version()
        if not self.coverage:
            self.coverage = self._coverage_summary()

    # ---------- 规范化 ----------
    def _prev_trading(self, cal: list[str], d: str) -> str:
        i = bisect.bisect_right(cal, d) - 1
        return cal[i] if i >= 0 else d

    def _next_trading(self, cal: list[str], d: str) -> str:
        i = bisect.bisect_left(cal, d)
        return cal[i] if i < len(cal) else d

    def _normalize_events(self, code: str, events: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
        cal = self.calendar
        out: list[dict[str, Any]] = []
        for e in sorted(events or [], key=lambda x: str(x.get("date", ""))):
            if not isinstance(e, dict) or not e.get("date"):
                continue
            typ = str(e.get("type", ""))
            if typ == "split":
                factor = float(e.get("factor") or 1.0)
                if factor <= 0:
                    continue
                out.append({
                    "date": self._next_trading(cal, str(e["date"])[:10]), "type": "split", "factor": factor,
                    "rounding": str(e.get("rounding") or "ceil"), "label": str(e.get("label") or f"拆分 {factor:g}"),
                    "source": str(e.get("source") or self.source), "record_date": None, "pay_date": None, "div": 0.0,
                })
            elif typ == "dividend":
                div = float(e.get("div") or 0.0)
                if div <= 0:
                    continue
                ex = self._next_trading(cal, str(e["date"])[:10])
                rec_in = str(e.get("record_date") or ex)
                rec = self._prev_trading(cal, rec_in) if rec_in >= ex else rec_in
                pay_in = str(e.get("pay_date") or ex)
                pay = self._next_trading(cal, max(pay_in, ex))
                out.append({
                    "date": ex, "type": "dividend", "factor": 1.0, "rounding": None,
                    "div": div, "record_date": rec, "pay_date": pay,
                    "label": str(e.get("label") or f"每份派息 {div:g} 元"), "source": str(e.get("source") or self.source),
                })
        out.sort(key=lambda x: (x["date"], 0 if x["type"] == "split" else 1))
        return out

    # ---------- 信号价（因果） ----------
    def signal_series(self, code: str) -> list[tuple[str, float, float, float, float, float | None]]:
        cached = self._sig.get(code)
        if cached is not None:
            return cached
        rows = self.raw.get(code, [])
        if not rows:
            self._sig[code] = []
            return []
        by_date: dict[str, list[dict[str, Any]]] = {}
        for e in self.events.get(code, []):
            by_date.setdefault(e["date"], []).append(e)
        sig_c: list[float] = [0.0] * len(rows)
        sig_c[0] = float(rows[0][4])
        for i in range(1, len(rows)):
            prev_c = float(rows[i - 1][4])
            cur_c = float(rows[i][4])
            ratio = cur_c / prev_c if prev_c > 0 else 1.0
            for e in by_date.get(rows[i][0], []):
                if e["type"] == "split":
                    ratio *= float(e["factor"])
                elif e["type"] == "dividend":
                    ratio += float(e["div"]) / prev_c
            sig_c[i] = sig_c[i - 1] * ratio
        out: list[tuple[str, float, float, float, float, float | None]] = []
        for i, r in enumerate(rows):
            raw_c = float(r[4])
            f = (sig_c[i] / raw_c) if raw_c > 0 else 1.0
            out.append((r[0], round(float(r[1]) * f, 6), round(float(r[2]) * f, 6), round(float(r[3]) * f, 6), round(sig_c[i], 6), r[5]))
        self._sig[code] = out
        return out

    # ---------- 历史窗口 ----------
    def history(self, as_of: str, code: str, n: int, basis: str = "signal") -> tuple:
        from .sdk import Bar

        if code not in self._dates:
            return ()
        if basis == "signal":
            series = self.signal_series(code)
            dates = self._dates[code]
        else:
            series = self.raw.get(code, [])
            dates = self._dates[code]
        idx = bisect.bisect_right(dates, as_of)
        if idx <= 0:
            return ()
        lo = max(0, idx - n)
        out = []
        for row in series[lo:idx]:
            if basis == "signal":
                out.append(Bar(row[0], row[1], row[2], row[3], row[4], row[5]))
            else:
                out.append(Bar(row[0], float(row[1]), float(row[2]), float(row[3]), float(row[4]), row[5]))
        return tuple(out)

    def raw_bar_on(self, code: str, d: str) -> tuple | None:
        dates = self._dates.get(code, [])
        i = bisect.bisect_left(dates, d)
        if i < len(dates) and dates[i] == d:
            return self.raw[code][i]
        return None

    def last_close_before(self, code: str, d: str) -> float | None:
        dates = self._dates.get(code, [])
        i = bisect.bisect_left(dates, d) - 1
        if i >= 0:
            return float(self.raw[code][i][4])
        return None

    # ---------- 版本 / 覆盖 ----------
    def _compute_version(self) -> str:
        h = hashlib.sha256()
        h.update(self.source.encode())
        h.update(self.quality.encode())
        for code in sorted(self.codes):
            h.update(code.encode())
            rows = self.raw.get(code, [])
            if rows:
                h.update(f"{len(rows)}|{rows[0][0]}|{rows[-1][0]}|{rows[-1][4]}".encode())
            for e in self.events.get(code, []):
                h.update(json.dumps(e, sort_keys=True, ensure_ascii=False).encode())
        return h.hexdigest()[:16]

    def _coverage_summary(self) -> dict[str, Any]:
        cov: dict[str, Any] = {}
        for code in self.codes:
            rows = self.raw.get(code, [])
            cov[code] = {
                "name": self.meta.get(code, {}).get("name", code),
                "group": self.meta.get(code, {}).get("group", ""),
                "rows": len(rows), "start": rows[0][0] if rows else None, "end": rows[-1][0] if rows else None,
                "events": len(self.events.get(code, [])),
            }
        return cov

    # ---------- 导出兼容 BarFile ----------
    def barfile_json(self, code: str) -> dict[str, Any]:
        if code not in self.raw:
            raise KeyError(code)
        meta = self.meta.get(code, {})
        rows = self.raw[code]
        sig = self.signal_series(code)
        bars = [{"d": r[0], "o": float(r[1]), "h": float(r[2]), "l": float(r[3]), "c": float(r[4]), "v": r[5], "a": r[6]} for r in rows]
        signal = [{"d": r[0], "o": r[1], "h": r[2], "l": r[3], "c": r[4]} for r in sig]
        adj_close = [round(float(r[4]), 6) for r in rows]
        return {
            "code": code, "name": meta.get("name", code), "group": meta.get("group", ""),
            "is_qdii": bool(meta.get("is_qdii", False)), "start": rows[0][0] if rows else "", "end": rows[-1][0] if rows else "",
            "n": len(rows), "source": self.source_label,
            "patch_added_days": [], "bars": bars, "signal": signal, "adjClose": adj_close,
            "events": self.events.get(code, []),
            "signal_note": "桌面引擎因果总回报信号价（仅使用截至当日已发生的拆分/分红事件前向递推）",
            "price_unit": "元", "amount_unit": "元",
            "adjust_modes": {"raw": "原始不复权价", "split": "仅调整拆分", "qfq": "完整复权（因果总回报价）"},
        }

    # ---------- 序列化（父进程 → worker） ----------
    def to_transport(self) -> dict[str, Any]:
        return {
            "codes": self.codes, "meta": self.meta,
            "raw": {c: [list(r) for r in self.raw.get(c, [])] for c in self.codes},
            "events": self.events,
            "source": self.source, "source_label": self.source_label, "quality": self.quality,
            "data_version": self.data_version, "coverage": self.coverage,
        }

    @classmethod
    def from_transport(cls, obj: dict[str, Any]) -> "MarketData":
        raw: dict[str, list[tuple]] = {}
        for c in obj.get("codes", []):
            rows = []
            for r in obj.get("raw", {}).get(c, []):
                rows.append((str(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4]), r[5] if len(r) > 5 and r[5] is not None else None, r[6] if len(r) > 6 and r[6] is not None else None))
            raw[c] = rows
        return cls(
            codes=list(obj.get("codes", [])), meta=dict(obj.get("meta", {})), raw=raw,
            events={k: list(v) for k, v in obj.get("events", {}).items()},
            source=str(obj.get("source", "synthetic")), source_label=str(obj.get("source_label", "")),
            quality=str(obj.get("quality", "")), data_version=str(obj.get("data_version", "")),
            coverage=dict(obj.get("coverage", {})),
        )


# =====================================================================
# 合成离线示例行情（确定性伪随机；非真实行情；2021-01-04 → 2024-12-31）
# =====================================================================

def _synthetic_calendar(start: str, end: str) -> list[str]:
    d0 = date.fromisoformat(start)
    d1 = date.fromisoformat(end)
    # 简化节假日：元旦、春节附近、清明、劳动节、国庆部分工作日休市
    holidays: set[str] = set()
    for y in range(d0.year, d1.year + 1):
        holidays.update({f"{y}-01-01", f"{y}-01-02", f"{y}-05-03", f"{y}-10-01", f"{y}-10-02", f"{y}-10-03", f"{y}-10-04", f"{y}-10-05"})
        # 简化春节（2 月中旬连续 5 个工作日）
        cur = date(y, 2, 10)
        cnt = 0
        while cnt < 5:
            if cur.weekday() < 5:
                holidays.add(cur.isoformat())
                cnt += 1
            cur += timedelta(days=1)
    out: list[str] = []
    cur = d0
    while cur <= d1:
        if cur.weekday() < 5 and cur.isoformat() not in holidays:
            out.append(cur.isoformat())
        cur += timedelta(days=1)
    return out


def _seed_of(code: str) -> int:
    return int(hashlib.sha256(f"eql-synthetic-{code}".encode()).hexdigest()[:8], 16)


def generate_synthetic_market(start: str = SYNTHETIC_START, end: str = SYNTHETIC_END) -> MarketData:
    """生成纯合成离线示例行情（确定性）。价格单位元，3 位小数最小变动。"""
    cal = _synthetic_calendar(start, end)
    n = len(cal)
    raw: dict[str, list[tuple]] = {}
    events: dict[str, list[dict[str, Any]]] = {}
    # 各标的风格参数：(年化漂移, 年化波动, 初始价格, 与宽基相关)
    profiles = {
        "510300": (0.06, 0.17, 4.20, 1.0), "510500": (0.07, 0.21, 5.80, 0.92),
        "159915": (0.09, 0.27, 2.60, 0.86), "588000": (0.10, 0.31, 1.05, 0.82),
        "512100": (0.08, 0.25, 1.20, 0.88), "512480": (0.12, 0.36, 1.10, 0.72),
        "512800": (0.05, 0.17, 1.35, 0.66), "512880": (0.06, 0.29, 1.05, 0.80),
        "512660": (0.06, 0.30, 1.15, 0.68), "512010": (0.04, 0.25, 1.30, 0.62),
        "512170": (0.04, 0.27, 0.72, 0.60), "512400": (0.08, 0.30, 1.25, 0.74),
        "159928": (0.07, 0.23, 1.05, 0.72), "515790": (0.05, 0.35, 1.02, 0.70),
        "518880": (0.08, 0.13, 3.80, 0.10), "511010": (0.025, 0.02, 101.20, 0.02),
        "513100": (0.14, 0.22, 1.60, 0.32), "513180": (0.02, 0.34, 0.70, 0.45),
    }
    # 共同市场因子（牛/熊/震荡切换）
    rng_m = random.Random(20240101)
    regimes = [(0.00055, 0.0095), (-0.00045, 0.0135), (0.00012, 0.0085), (0.00070, 0.0110), (-0.00030, 0.0125), (0.00030, 0.0090)]
    mkt = [0.0] * n
    i = 0
    while i < n:
        seg = rng_m.randint(45, 110)
        mu, sd = regimes[rng_m.randrange(len(regimes))]
        for j in range(i, min(n, i + seg)):
            mkt[j] = mu + sd * rng_m.gauss(0, 1)
        i += seg
    for code in ALL_CODES:
        mu_ann, vol_ann, px0, beta = profiles[code]
        prng = random.Random(_seed_of(code))
        mu_d = mu_ann / 252.0
        sd_d = vol_ann / math.sqrt(252.0)
        idio_sd = sd_d * math.sqrt(max(0.05, 1 - beta * beta * (0.012 / sd_d) ** 2 if beta < 0.98 else 0.20))
        rows: list[tuple] = []
        prev_close = px0
        date_idx = 0
        for idx, d_str in enumerate(cal):
            gap = prng.gauss(0, sd_d * 0.22)
            open_p = prev_close * (1 + gap)
            r = mu_d + beta * mkt[idx] * 0.72 + prng.gauss(0, 1) * idio_sd
            r = max(-0.095, min(0.095, r))
            close_p = open_p * (1 + r)
            hi_pad = abs(prng.gauss(0, sd_d * 0.45))
            lo_pad = abs(prng.gauss(0, sd_d * 0.45))
            high_p = max(open_p, close_p) * (1 + hi_pad)
            low_p = min(open_p, close_p) * (1 - lo_pad)
            # 3 位小数最小价位
            o_ = round(open_p, 3); h_ = round(high_p, 3); l_ = round(low_p, 3); c_ = round(close_p, 3)
            h_ = max(h_, o_, c_); l_ = min(l_, o_, c_)
            if l_ <= 0.05:
                c_ = max(c_, 0.05); o_ = max(o_, 0.05); h_ = max(h_, o_, c_); l_ = min(l_, o_, c_)
            base_vol = 8_000_000 + int(40_000_000 * prng.random()) if code != "511010" else 400_000 + int(1_000_000 * prng.random())
            vol = int(base_vol * (1 + 2.2 * abs(r) / max(0.005, sd_d)))
            amount = round(vol * (o_ + c_) * 0.5, 2)
            rows.append((d_str, o_, h_, l_, c_, vol, amount))
            prev_close = c_
        # 合成公司行为：510500 2022-08-29 一拆二；510300 2022-06-15 每份派息 0.05 元
        evs: list[dict[str, Any]] = []
        if code == "510500":
            sp_date = "2022-08-29"
            k = next((i for i, d in enumerate(cal) if d >= sp_date), None)
            if k is not None:
                factor = 2.0
                new_rows = []
                for i, r in enumerate(rows):
                    if i >= k:
                        new_rows.append((r[0], round(r[1] / factor, 3), round(r[2] / factor, 3), round(r[3] / factor, 3), round(r[4] / factor, 3), r[5], round(r[6] / factor, 2)))
                    else:
                        new_rows.append(r)
                rows = new_rows
                evs.append({"date": cal[k], "type": "split", "factor": factor, "rounding": "ceil", "label": "1 拆 2（合成示例）", "source": "synthetic"})
        if code == "510300":
            ex_date = "2022-06-15"
            k = next((i for i, d in enumerate(cal) if d >= ex_date), None)
            if k is not None:
                div = 0.05
                new_rows = []
                for i, r in enumerate(rows):
                    if i >= k:
                        new_rows.append((r[0], round(r[1] - div, 3), round(r[2] - div, 3), round(r[3] - div, 3), round(r[4] - div, 3), r[5], round(r[6] - div * r[5], 2)))
                    else:
                        new_rows.append(r)
                rows = new_rows
                rec_date = cal[k - 1] if k > 0 else cal[k]
                pay_date = cal[k + 4] if k + 4 < len(cal) else cal[k]
                evs.append({"date": cal[k], "type": "dividend", "div": div, "record_date": rec_date, "pay_date": pay_date, "label": f"每份派息 {div:.2f} 元（合成示例）", "source": "synthetic"})
        raw[code] = rows
        events[code] = evs
    meta = {c: dict(ETF_META[c]) for c in ALL_CODES}
    return MarketData(codes=list(ALL_CODES), meta=meta, raw=raw, events=events, source="synthetic", source_label="内置合成离线示例行情（非真实行情）", quality="synthetic")
