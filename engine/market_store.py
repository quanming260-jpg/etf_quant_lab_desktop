"""桌面版本地行情缓存：SQLite（索引/任务/来源/双源校验） + Parquet（按来源/券/年不可变分区）。

- 独立数据目录：由调用方显式传入，或经环境变量 EQL_DESKTOP_CACHE 指定（供测试隔离）。
- 内置纯合成离线示例行情（断网/零配置可用）；公开 ETF 日线主源东方财富（push2his kline JSON，不复权）、
  备源新浪（公开日线 JSON KLineData）；均以轻量 requests 直连并按 AKShare 同源接口字段/单位归一，
  冻结态不依赖 akshare/py_mini_racer 等重型 JS 引擎；支持最近 10 个交易日增量更新与双源一致性校验。
- 离线导入 CSV / Parquet 行情。
- 零侵入任何外部研究数据与共享行情目录。
"""
from __future__ import annotations

import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from .market_data import ALL_CODES, ETF_META, PRESET_UNIVERSES, MarketData, generate_synthetic_market

LAB_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CACHE_DIR = Path(tempfile.gettempdir()) / "etf_quant_lab_desktop_cache"
DEFAULT_MANIFEST_EXCLUDE = {"tmp", "staged_scripts"}


class DataUnavailableError(RuntimeError):
    def __init__(self, message: str, code: str = "data_unavailable") -> None:
        super().__init__(message)
        self.code = code


def _now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _today_str() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _shanghai_now() -> datetime:
    return datetime.now(timezone(timedelta(hours=8)))


def _is_complete_daily_bar(d: str) -> bool:
    """不把未闭市数据当完整日线：当日 15:05（上海）前或未来日期的记录一律丢弃。"""
    now = _shanghai_now()
    today = now.strftime("%Y-%m-%d")
    if d > today:
        return False
    if d == today and (now.hour, now.minute) < (15, 5):
        return False
    return True


def get_cache_dir() -> Path:
    env = os.environ.get("EQL_DESKTOP_CACHE")
    return Path(env).expanduser().resolve() if env else DEFAULT_CACHE_DIR


def cache_dir() -> Path:
    return get_cache_dir()


def _code_prefix(code: str) -> str:
    if code.startswith(("5", "6")):
        return "sh" + code
    return "sz" + code


def _normalize_code(raw: Any) -> str:
    s = str(raw or "").strip().upper()
    s = s.replace(".SH", "").replace(".SZ", "").replace("SH", "").replace("SZ", "")
    m = re.search(r"(\d{6})", s)
    return m.group(1) if m else ""


def _parse_em_df(df: Any) -> list[tuple]:
    rows: list[tuple] = []
    if df is None or len(df) == 0:
        return rows
    cols = {str(c).strip(): c for c in df.columns}
    def pick(*names):
        for n in names:
            if n in cols:
                return cols[n]
        return None
    c_date = pick("日期", "date")
    c_o, c_h, c_l, c_c = pick("开盘", "open"), pick("最高", "high"), pick("最低", "low"), pick("收盘", "close")
    c_v, c_a = pick("成交量", "volume"), pick("成交额", "amount")
    if not all([c_date, c_o, c_h, c_l, c_c]):
        raise ValueError(f"东方财富返回字段异常：{list(df.columns)}")
    seen: set[str] = set()
    for _, row in df.iterrows():
        try:
            d = str(row[c_date])[:10]
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", d):
                d = datetime.strptime(str(row[c_date])[:8], "%Y%m%d").strftime("%Y-%m-%d")
            o, h, l, c = float(row[c_o]), float(row[c_h]), float(row[c_l]), float(row[c_c])
            v_raw = float(row[c_v]) if c_v is not None and row[c_v] == row[c_v] else None
            a_raw = float(row[c_a]) if c_a is not None and row[c_a] == row[c_a] else None
        except Exception:  # noqa: BLE001
            continue
        if d in seen or not _is_complete_daily_bar(d):
            continue
        if not (o > 0 and h > 0 and l > 0 and c > 0) or h < max(o, c) - 1e-9 or l > min(o, c) + 1e-9:
            continue
        # 东方财富 ETF 成交量单位为“手”（1 手 = 100 份），统一为份额
        v = round(v_raw * 100.0, 2) if v_raw is not None else None
        a = round(a_raw, 2) if a_raw is not None else None
        rows.append((d, round(o, 3), round(h, 3), round(l, 3), round(c, 3), v, a))
        seen.add(d)
    rows.sort(key=lambda x: x[0])
    return rows


def _parse_sina_df(df: Any) -> list[tuple]:
    rows: list[tuple] = []
    if df is None or len(df) == 0:
        return rows
    cols = {str(c).strip().lower(): c for c in df.columns}
    def pick(*names):
        for n in names:
            if n in cols:
                return cols[n]
        return None
    c_date, c_o, c_h, c_l, c_c = pick("date"), pick("open"), pick("high"), pick("low"), pick("close")
    c_v, c_a = pick("volume"), pick("amount")
    if not all([c_date, c_o, c_h, c_l, c_c]):
        raise ValueError(f"新浪返回字段异常：{list(df.columns)}")
    seen: set[str] = set()
    for _, row in df.iterrows():
        try:
            d = str(row[c_date])[:10]
            o, h, l, c = float(row[c_o]), float(row[c_h]), float(row[c_l]), float(row[c_c])
            v_raw = float(row[c_v]) if c_v is not None and row[c_v] == row[c_v] else None
            a_raw = float(row[c_a]) if c_a is not None and row[c_a] == row[c_a] else None
        except Exception:  # noqa: BLE001
            continue
        if d in seen or not _is_complete_daily_bar(d):
            continue
        if not (o > 0 and h > 0 and l > 0 and c > 0) or h < max(o, c) - 1e-9 or l > min(o, c) + 1e-9:
            continue
        # 新浪 volume 单位为份额
        rows.append((d, round(o, 3), round(h, 3), round(l, 3), round(c, 3), round(v_raw, 2) if v_raw is not None else None, round(a_raw, 2) if a_raw is not None else None))
        seen.add(d)
    rows.sort(key=lambda x: x[0])
    return rows


# ---------------- 公开行情轻量 HTTP（requests；兼容系统代理与直连回退） ----------------
_PUBLIC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
# R12：连续拉取多只 ETF 的单只间隔（原 0.03s 过密，易触发新浪/东财短时限流）；遇 429/连接重置再额外短退避
_PUBLIC_FETCH_INTERVAL = 0.25
_PUBLIC_BACKOFF_INTERVAL = 0.6
_PUBLIC_RETRY_KEYWORDS = ("429", "Too Many Requests", "TooManyRequests", "rate limit", "限流", "请求过于频繁", "RemoteDisconnected", "Connection reset", "ConnectionReset", "Connection aborted", "ConnectionAborted", "连接重置")


def _is_throttle_or_reset(exc_or_msg: Any) -> bool:
    """判断公开源异常是否为限流（HTTP 429）或连接被重置（可短退避重试）。"""
    if isinstance(exc_or_msg, BaseException):
        names = (type(exc_or_msg).__name__,)
        msg = " ".join([*names, str(exc_or_msg)])
        if isinstance(exc_or_msg, (ConnectionResetError, ConnectionAbortedError)):
            return True
    else:
        msg = str(exc_or_msg or "")
    return any(k.lower() in msg.lower() for k in _PUBLIC_RETRY_KEYWORDS)


def _market_id(code: str) -> int:
    # 东方财富 secid 市场标识：沪市（5/6 开头）=1，深市=0
    return 1 if code.startswith(("5", "6")) else 0


def _http_get_json(url: str, params: dict[str, Any], headers: dict[str, str], timeout: tuple[float, float] = (4.0, 12.0), attempts: int = 2) -> Any:
    """带规范 UA/Referer、超时、重试与代理/直连回退的公开 JSON GET。"""
    import requests

    last_exc: Exception | None = None
    try:
        has_proxy = bool(requests.utils.get_environ_proxies(url))
    except Exception:  # noqa: BLE001
        has_proxy = False
    modes = [False, True] if has_proxy else [False]
    attempts = max(1, attempts)
    for attempt in range(attempts):
        for direct in modes:
            s = requests.Session()
            try:
                if direct:
                    s.trust_env = False
                merged = dict(headers)
                merged.setdefault("Accept", "application/json,text/plain,*/*")
                merged.setdefault("Accept-Language", "zh-CN,zh;q=0.9")
                merged.setdefault("Accept-Encoding", "gzip, deflate")
                merged.setdefault("Connection", "close")
                r = s.get(
                    url, params=params, headers=merged, timeout=timeout,
                    proxies=({"http": None, "https": None} if direct else None),
                )
                if r.status_code != 200:
                    raise RuntimeError(f"HTTP {r.status_code}")
                text = r.text.strip().lstrip("\ufeff")
                try:
                    return json.loads(text)
                except Exception:
                    i, j = text.find("("), text.rfind(")")
                    if i >= 0 and j > i:
                        return json.loads(text[i + 1:j])
                    raise ValueError(f"返回非 JSON：{text[:100]}")
            except Exception as exc:  # noqa: BLE001
                last_exc = exc
                msg = str(exc)
                # R12：仅对超时/限流(429)/连接重置做短退避重试；连接被拒/代理错误/5xx 立即切下一主机或下一数据源（避免空等）
                retryable = isinstance(exc, (TimeoutError, requests.exceptions.Timeout)) or _is_throttle_or_reset(exc)
                if (direct or not has_proxy) and not retryable:
                    attempts = attempt + 1  # 两种模式均失败且非可重试错误：跳出重试循环
            finally:
                try:
                    s.close()
                except Exception:  # noqa: BLE001
                    pass
        if attempt + 1 < attempts:
            time.sleep(_PUBLIC_BACKOFF_INTERVAL * (attempt + 1) if _is_throttle_or_reset(last_exc) else 0.25 * (attempt + 1))
    assert last_exc is not None
    raise RuntimeError(f"{type(last_exc).__name__}: {str(last_exc)[:200]}")


def _parse_em_klines(klines: Any) -> list[tuple]:
    """解析东方财富 push2his kline 返回的 "日期,开盘,收盘,最高,最低,成交量(手),成交额,..." 字符串列表。"""
    rows: list[tuple] = []
    if not isinstance(klines, list):
        return rows
    seen: set[str] = set()
    for item in klines:
        parts = str(item).split(",")
        if len(parts) < 7:
            continue
        d = parts[0][:10]
        try:
            o, c, h, l = float(parts[1]), float(parts[2]), float(parts[3]), float(parts[4])
            v_raw = None if parts[5] in ("", "-", "null", "None") else float(parts[5])
            a_raw = None if parts[6] in ("", "-", "null", "None") else float(parts[6])
        except Exception:  # noqa: BLE001
            continue
        if d in seen or not _is_complete_daily_bar(d):
            continue
        if not (o > 0 and h > 0 and l > 0 and c > 0) or h < max(o, c) - 1e-9 or l > min(o, c) + 1e-9:
            continue
        # 东方财富 kline 成交量单位为“手”（1 手 = 100 份），统一为份额
        v = round(v_raw * 100.0, 2) if v_raw is not None else None
        a = round(a_raw, 2) if a_raw is not None else None
        rows.append((d, round(o, 3), round(h, 3), round(l, 3), round(c, 3), v, a))
        seen.add(d)
    rows.sort(key=lambda x: x[0])
    return rows


def _parse_sina_json(data: Any) -> list[tuple]:
    """解析新浪公开日线 JSON KLineData：[{day,open,high,low,close,volume}]（volume 单位为份额，amount 缺失记为 None）。"""
    if isinstance(data, str):
        data = json.loads(data)
    if not isinstance(data, list):
        raise ValueError(f"新浪返回格式异常：{type(data).__name__}")
    rows: list[tuple] = []
    seen: set[str] = set()
    for item in data:
        if not isinstance(item, dict):
            continue
        d = str(item.get("day") or "")[:10]
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", d):
            continue
        try:
            o, h, l, c = float(item.get("open")), float(item.get("high")), float(item.get("low")), float(item.get("close"))
            v_raw = None if item.get("volume") in (None, "", "-") else float(item.get("volume"))
        except Exception:  # noqa: BLE001
            continue
        if d in seen or not _is_complete_daily_bar(d):
            continue
        if not (o > 0 and h > 0 and l > 0 and c > 0) or h < max(o, c) - 1e-9 or l > min(o, c) + 1e-9:
            continue
        rows.append((d, round(o, 3), round(h, 3), round(l, 3), round(c, 3), round(v_raw, 2) if v_raw is not None else None, None))
        seen.add(d)
    rows.sort(key=lambda x: x[0])
    return rows


class MarketStore:
    def __init__(self, root: Path | None = None) -> None:
        self.root = Path(root) if root else get_cache_dir()
        self.part_root = self.root / "partitions"
        self.runs_root = self.root / "runs"
        self.tmp_root = self.root / "tmp"
        self.staged_root = self.root / "staged_scripts"
        self.db_path = self.root / "market.sqlite"
        for p in (self.root, self.part_root, self.runs_root, self.tmp_root, self.staged_root):
            p.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_db()

    # ---------------- SQLite ----------------
    def _conn(self) -> sqlite3.Connection:
        c = sqlite3.connect(str(self.db_path), timeout=20)
        c.row_factory = sqlite3.Row
        return c

    def _init_db(self) -> None:
        with self._lock, self._conn() as c:
            c.executescript(
                """
                CREATE TABLE IF NOT EXISTS code_meta (
                    code TEXT PRIMARY KEY, name TEXT, grp TEXT, is_qdii INTEGER, is_t0 INTEGER
                );
                CREATE TABLE IF NOT EXISTS bar_sources (
                    source TEXT, code TEXT, rows INTEGER, start TEXT, end TEXT, updated_at TEXT, sha256 TEXT,
                    PRIMARY KEY (source, code)
                );
                CREATE TABLE IF NOT EXISTS fetch_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, source TEXT, code TEXT, action TEXT,
                    rows_added INTEGER, rows_updated INTEGER, latest TEXT, status TEXT, message TEXT
                );
                CREATE TABLE IF NOT EXISTS market_meta (key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE IF NOT EXISTS events (source TEXT, code TEXT, data TEXT, PRIMARY KEY (source, code));
                CREATE TABLE IF NOT EXISTS dual_validation (
                    code TEXT PRIMARY KEY, checked_at TEXT, em_rows INTEGER, sina_rows INTEGER, em_latest TEXT, sina_latest TEXT,
                    common_days INTEGER, consistent_days INTEGER, conflict_days INTEGER, status TEXT, conflict_dates TEXT
                );
                CREATE TABLE IF NOT EXISTS runs (
                    run_id TEXT PRIMARY KEY, created_at TEXT, strategy_id TEXT, strategy_name TEXT, version TEXT, kind TEXT,
                    data_source TEXT, data_version TEXT, status TEXT, final_equity REAL, cagr REAL, mdd REAL,
                    n_filled INTEGER, n_closed INTEGER, script_sha256 TEXT
                );
                """
            )
            now = _now_iso()
            for code, info in ETF_META.items():
                c.execute(
                    "INSERT OR REPLACE INTO code_meta(code,name,grp,is_qdii,is_t0) VALUES(?,?,?,?,?)",
                    (code, info["name"], info["group"], 1 if info.get("is_qdii") else 0, 1 if info.get("is_t0") else 0),
                )
            c.execute("INSERT OR IGNORE INTO market_meta(key,value) VALUES('schema_version','1')")
            _ = now

    def _get_meta(self, key: str) -> str | None:
        with self._conn() as c:
            row = c.execute("SELECT value FROM market_meta WHERE key=?", (key,)).fetchone()
            return row["value"] if row else None

    def _set_meta(self, key: str, value: str) -> None:
        with self._lock, self._conn() as c:
            c.execute("INSERT OR REPLACE INTO market_meta(key,value) VALUES(?,?)", (key, value))

    def _log(self, source: str, code: str, action: str, added: int, updated: int, latest: str | None, status: str, message: str) -> None:
        with self._lock, self._conn() as c:
            c.execute(
                "INSERT INTO fetch_log(ts,source,code,action,rows_added,rows_updated,latest,status,message) VALUES(?,?,?,?,?,?,?,?,?)",
                (_now_iso(), source, code, action, added, updated, latest, status, message[:500]),
            )

    def recent_logs(self, limit: int = 30) -> list[dict[str, Any]]:
        with self._conn() as c:
            rows = c.execute("SELECT * FROM fetch_log ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
            return [dict(r) for r in rows]

    # ---------------- Parquet partitions ----------------
    def _code_dir(self, source: str, code: str) -> Path:
        return self.part_root / f"source={source}" / f"code={code}"

    def _year_files(self, source: str, code: str) -> list[Path]:
        d = self._code_dir(source, code)
        if not d.exists():
            return []
        return sorted(d.glob("year=*/data.parquet"))

    def _write_year(self, source: str, code: str, year: str, rows: list[tuple]) -> None:
        import pandas as pd

        d = self._code_dir(source, code) / f"year={year}"
        d.mkdir(parents=True, exist_ok=True)
        path = d / "data.parquet"
        df = pd.DataFrame(rows, columns=["date", "open", "high", "low", "close", "volume", "amount"])
        df = df.sort_values("date").drop_duplicates(subset=["date"], keep="last").reset_index(drop=True)
        tmp = d / "data.parquet.tmp"
        df.to_parquet(tmp, index=False)
        os.replace(tmp, path)

    def _load_year(self, path: Path) -> list[tuple]:
        import pandas as pd

        df = pd.read_parquet(path)
        rows: list[tuple] = []
        for r in df.itertuples(index=False):
            d = str(getattr(r, "date"))
            o = float(getattr(r, "open")); h = float(getattr(r, "high")); l = float(getattr(r, "low")); c = float(getattr(r, "close"))
            v = getattr(r, "volume"); a = getattr(r, "amount")
            rows.append((d, o, h, l, c, None if v != v or v is None else float(v), None if a != a or a is None else float(a)))
        return rows

    def load_source_bars(self, source: str, code: str) -> list[tuple]:
        rows: list[tuple] = []
        for p in self._year_files(source, code):
            try:
                rows.extend(self._load_year(p))
            except Exception:  # noqa: BLE001
                continue
        rows.sort(key=lambda x: x[0])
        # 去重保最后
        seen: set[str] = set()
        out: list[tuple] = []
        for r in reversed(rows):
            if r[0] in seen:
                continue
            seen.add(r[0]); out.append(r)
        out.reverse()
        return out

    def _store_rows(self, source: str, code: str, rows: list[tuple], action: str = "upsert") -> dict[str, Any]:
        """按年合并写入（线程安全，仅重写受影响年份分区；返回 added/updated/latest/total）。"""
        with self._lock:
            return self._store_rows_impl(source, code, rows, action)

    def _store_rows_impl(self, source: str, code: str, rows: list[tuple], action: str = "upsert") -> dict[str, Any]:
        existing = self.load_source_bars(source, code)
        existing_map = {r[0]: r for r in existing}
        added = updated = 0
        by_year: dict[str, dict[str, tuple]] = {}
        # 现有数据按年分桶
        for r in existing:
            by_year.setdefault(r[0][:4], {})[r[0]] = r
        for r in rows:
            old = existing_map.get(r[0])
            if old is None:
                added += 1
            elif old != r:
                updated += 1
            by_year.setdefault(r[0][:4], {})[r[0]] = r
        for y, mp in by_year.items():
            new_rows = [mp[k] for k in sorted(mp.keys())]
            # 仅当该年有新增/更新/或首次写入时才写盘
            if y not in {r[0][:4] for r in rows}:
                continue
            self._write_year(source, code, y, new_rows)
        final_rows = self.load_source_bars(source, code)
        latest = final_rows[-1][0] if final_rows else None
        h = hashlib.sha256()
        for r in final_rows:
            h.update(f"{r[0]},{r[1]},{r[2]},{r[3]},{r[4]},{r[5]},{r[6]};".encode())
        sha = h.hexdigest()[:16]
        with self._lock, self._conn() as c:
            c.execute(
                "INSERT OR REPLACE INTO bar_sources(source,code,rows,start,end,updated_at,sha256) VALUES(?,?,?,?,?,?,?)",
                (source, code, len(final_rows), final_rows[0][0] if final_rows else None, latest, _now_iso(), sha),
            )
            if code not in ETF_META:
                c.execute("INSERT OR IGNORE INTO code_meta(code,name,grp,is_qdii,is_t0) VALUES(?,?,?,?,?)", (code, code, "导入", 0, 0))
        self._log(source, code, action, added, updated, latest, "ok", f"total={len(final_rows)}")
        return {"added": added, "updated": updated, "rows": len(final_rows), "start": final_rows[0][0] if final_rows else None, "end": latest, "sha256": sha}

    # ---------------- 合成离线行情 ----------------
    def ensure_synthetic(self) -> dict[str, Any]:
        # 并发请求首次初始化时串行化；已就绪后快速返回
        with self._lock:
            if self._get_meta("synthetic_ready") == "1":
                return {"ok": True, "cached": True}
            md = generate_synthetic_market()
            for code in md.codes:
                rows = md.raw[code]
                self._store_rows_impl("synthetic", code, rows, action="init_synthetic")
                with self._conn() as c:
                    c.execute(
                        "INSERT OR REPLACE INTO events(source,code,data) VALUES(?,?,?)",
                        ("synthetic", code, json.dumps(md.events.get(code, []), ensure_ascii=False)),
                    )
            self._set_meta("synthetic_ready", "1")
            self._set_meta("synthetic_version", md.data_version)
            self._log("synthetic", "*", "init", sum(len(md.raw[c]) for c in md.codes), 0, md.calendar[-1], "ok", "内置合成离线示例行情已写入 Parquet 缓存")
            return {"ok": True, "cached": False, "codes": len(md.codes), "rows": sum(len(md.raw[c]) for c in md.codes)}

    # ---------------- 公开行情（东财主源 + 新浪备源，轻量 requests 直连） ----------------
    def _fetch_em(self, code: str, start_yyyymmdd: str, end_yyyymmdd: str) -> list[tuple]:
        """东方财富 push2his 不复权日线 JSON（与 AKShare fund_etf_hist_em 同源接口/字段，成交量手→份）。"""
        params = {
            "fields1": "f1,f2,f3,f4,f5,f6",
            "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f116",
            "ut": "7eea3edcaed734bea9cbfc24409ed989",
            "klt": "101", "fqt": "0", "beg": start_yyyymmdd, "end": end_yyyymmdd,
            "secid": f"{_market_id(code)}.{code}",
        }
        headers = {"User-Agent": _PUBLIC_UA, "Referer": "https://quote.eastmoney.com/"}
        errors: list[str] = []
        for url in (
            "https://push2his.eastmoney.com/api/qt/stock/kline/get",
            "https://push2.eastmoney.com/api/qt/stock/kline/get",
        ):
            host = url.split("/")[2]
            try:
                data = _http_get_json(url, params, headers, timeout=(3.0, 8.0), attempts=2)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{host}: {type(exc).__name__}: {str(exc)[:120]}")
                continue
            payload = data.get("data") if isinstance(data, dict) else None
            klines = payload.get("klines") if isinstance(payload, dict) else None
            if klines:
                rows = _parse_em_klines(klines)
                if rows:
                    return rows
            # 数据为空时尝试另一市场标识（兼容部分跨市场基金）
            alt = dict(params, secid=f"{1 - _market_id(code)}.{code}")
            try:
                data2 = _http_get_json(url, alt, headers, timeout=(3.0, 6.0), attempts=1)
                klines2 = ((data2.get("data") or {}).get("klines") if isinstance(data2, dict) else None)
                if klines2:
                    rows2 = _parse_em_klines(klines2)
                    if rows2:
                        return rows2
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{host}(alt): {type(exc).__name__}: {str(exc)[:100]}")
            errors.append(f"{host}: 返回空数据")
        raise RuntimeError("；".join(errors)[:400])

    def _fetch_sina(self, code: str) -> list[tuple]:
        """新浪公开日线 JSON（CN_MarketData.getKLineData，scale=240 日线，不复权，volume 单位份额）。"""
        symbol = _code_prefix(code)
        params = {"symbol": symbol, "scale": "240", "ma": "no", "datalen": "5000"}
        headers = {"User-Agent": _PUBLIC_UA, "Referer": f"https://finance.sina.com.cn/fund/quotes/{code}/bc.shtml"}
        errors: list[str] = []
        for url in (
            "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData",
            "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData",
        ):
            host = url.split("/")[2]
            try:
                data = _http_get_json(url, params, headers, timeout=(3.5, 15.0), attempts=2)
                rows = _parse_sina_json(data)
                if rows:
                    return rows
                errors.append(f"{host}: 返回空数据")
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{host}: {type(exc).__name__}: {str(exc)[:120]}")
        raise RuntimeError("；".join(errors)[:400])

    def update_public(self, codes: list[str] | None = None, progress: Callable[[dict[str, Any]], None] | None = None) -> dict[str, Any]:
        self.ensure_synthetic()
        codes = [c for c in (codes or ALL_CODES) if c in ETF_META or re.match(r"^\d{6}$", c)]
        today = _today_str()
        end_compact = today.replace("-", "")
        results: list[dict[str, Any]] = []
        em_net_fails = 0
        em_skip_msg = ""
        for idx, code in enumerate(codes):
            res: dict[str, Any] = {"code": code, "name": ETF_META.get(code, {}).get("name", code), "em": None, "sina": None, "status": "none", "message": ""}
            throttled = False  # R12：本只标的拉取是否触发限流/连接重置（用于额外短退避）
            if progress:
                progress({"code": code, "index": idx + 1, "total": len(codes), "stage": "start"})
            # ---- 主源东方财富：增量（已缓存最大日回看 20 自然日） ----
            if em_skip_msg:
                res["em"] = {"ok": False, "error": em_skip_msg}
            else:
                try:
                    em_existing = self.load_source_bars("em", code)
                    if em_existing:
                        last_d = datetime.strptime(em_existing[-1][0], "%Y-%m-%d").date()
                        start_d = (last_d - timedelta(days=20)).strftime("%Y-%m-%d")
                        start_compact = start_d.replace("-", "")
                    else:
                        start_compact = "20180101"
                    fetched = self._fetch_em(code, start_compact, end_compact)
                    if fetched:
                        st = self._store_rows("em", code, fetched, action="update_em")
                        res["em"] = {"ok": True, "fetched": len(fetched), **st}
                        em_net_fails = 0
                    else:
                        res["em"] = {"ok": False, "error": "返回空数据", "rows": len(em_existing), "end": em_existing[-1][0] if em_existing else None}
                except Exception as exc:  # noqa: BLE001
                    em_msg = f"{type(exc).__name__}: {str(exc)[:160]}"
                    res["em"] = {"ok": False, "error": em_msg}
                    self._log("em", code, "update_em", 0, 0, None, "error", str(exc)[:300])
                    if _is_throttle_or_reset(exc):
                        throttled = True
                    if any(k in em_msg for k in ("ConnectionError", "ProxyError", "RemoteDisconnected", "Connection aborted")):
                        # 连接层失败（代理阻断/域名不可达/连接被重置）对本轮所有代码系统性生效，立即熔断以免逐只空等
                        em_net_fails += 2
                    elif any(k in em_msg for k in ("Timeout", "HTTP 502", "HTTP 503", "HTTP 504")):
                        em_net_fails += 1
                    if em_net_fails >= 2:
                        em_skip_msg = f"本轮跳过（前序东方财富连接失败：{em_msg[:110]}）"
            # ---- 备源新浪：全量拉取后本地差分（仅更新最近 10 个交易日/自然日 20 天区间） ----
            try:
                sina_existing = self.load_source_bars("sina", code)
                fetched = self._fetch_sina(code)
                if not fetched:
                    raise RuntimeError("返回空数据")
                if sina_existing:
                    cutoff = (datetime.now().date() - timedelta(days=20)).strftime("%Y-%m-%d")
                    recent = [r for r in fetched if r[0] >= cutoff]
                    # 若备源出现更早的新增日期（补缺口），也纳入
                    old_max = sina_existing[-1][0]
                    recent += [r for r in fetched if r[0] > old_max and r[0] < cutoff]
                    if not recent:
                        res["sina"] = {"ok": True, "fetched": len(fetched), "added": 0, "updated": 0, "rows": len(sina_existing), "start": sina_existing[0][0], "end": sina_existing[-1][0], "note": "最近 20 天无新增"}
                    else:
                        st = self._store_rows("sina", code, recent, action="update_sina")
                        res["sina"] = {"ok": True, "fetched": len(fetched), **st}
                else:
                    st = self._store_rows("sina", code, fetched, action="init_sina")
                    res["sina"] = {"ok": True, "fetched": len(fetched), **st}
            except Exception as exc:  # noqa: BLE001
                if _is_throttle_or_reset(exc):
                    throttled = True
                res["sina"] = {"ok": False, "error": f"{type(exc).__name__}: {str(exc)[:160]}"}
                self._log("sina", code, "update_sina", 0, 0, None, "error", str(exc)[:300])
            # ---- 双源一致性校验 ----
            val = self.validate_dual(code)
            res["validation"] = val
            res["status"] = val["status"]
            res["message"] = val.get("label", "")
            results.append(res)
            if progress:
                progress({"code": code, "index": idx + 1, "total": len(codes), "stage": "done", "status": res["status"]})
            # R12：单只间隔 0.25s；若本只遇 429/连接重置（已在上游短退避重试）再额外让出节拍，避免连续限流
            time.sleep(_PUBLIC_FETCH_INTERVAL + (_PUBLIC_BACKOFF_INTERVAL if throttled else 0.0))
        ok_any = any((r.get("em") or {}).get("ok") or (r.get("sina") or {}).get("ok") for r in results)
        latest_vals = []
        for r in results:
            v = r.get("validation") or {}
            for k in ("em_latest", "sina_latest"):
                if v.get(k):
                    latest_vals.append(str(v[k]))
        latest_date = max(latest_vals) if latest_vals else None
        self._set_meta("public_last_update", _now_iso())
        out: dict[str, Any] = {
            "ok": ok_any, "updated_at": _now_iso(), "results": results, "latest": latest_date,
            "incremental_window_trading_days": 10,
        }
        if not ok_any:
            parts: list[str] = []
            for r in results:
                em = r.get("em") or {}
                sina = r.get("sina") or {}
                em_msg = em.get("error") or ("返回空数据" if em.get("ok") is False else "无数据")
                sina_msg = sina.get("error") or ("返回空数据" if sina.get("ok") is False else "无数据")
                parts.append(f"{r.get('code')} em: {str(em_msg)[:140]}；sina: {str(sina_msg)[:140]}")
                if len(parts) >= 1:
                    break
            out["error"] = ("所有来源均不可用：" + "；".join(parts)) if parts else "所有来源均不可用：没有可更新的标的"
            out["error"] = out["error"][:500]
        return out

    def validate_dual(self, code: str) -> dict[str, Any]:
        em = self.load_source_bars("em", code)
        sina = self.load_source_bars("sina", code)
        em_map = {r[0]: r for r in em}
        sina_map = {r[0]: r for r in sina}
        common = sorted(set(em_map) & set(sina_map))[-250:]
        consistent = 0
        conflict_dates: list[str] = []
        for d in common:
            a, b = em_map[d], sina_map[d]
            # OHLC 转 0.001 元最小价位整数后逐项相等
            ka = tuple(int(round(float(a[i]) * 1000)) for i in range(1, 5))
            kb = tuple(int(round(float(b[i]) * 1000)) for i in range(1, 5))
            if ka == kb:
                consistent += 1
            else:
                conflict_dates.append(d)
        conflict_dates_full = [d for d in sorted(set(em_map) & set(sina_map)) if d not in set(common) or d in set(conflict_dates)]
        # 全量比对（数据量小，直接全量）
        conflict_all: list[str] = []
        cons_all = 0
        for d in sorted(set(em_map) & set(sina_map)):
            a, b = em_map[d], sina_map[d]
            ka = tuple(int(round(float(a[i]) * 1000)) for i in range(1, 5))
            kb = tuple(int(round(float(b[i]) * 1000)) for i in range(1, 5))
            if ka == kb:
                cons_all += 1
            else:
                conflict_all.append(d)
        if not em and not sina:
            status, label = "none", "无缓存"
        elif not em or not sina:
            status, label = "single_source", "单源待验（仅一个公开源可用）"
        elif conflict_all:
            status, label = "conflict_isolated", f"冲突隔离（{len(conflict_all)} 个冲突日已剔除，不平均/不静默覆盖）"
        else:
            status, label = "dual_consistent", "双源一致（OHLC 按 0.001 元最小价位逐项一致）"
        out = {
            "code": code, "checked_at": _now_iso(), "em_rows": len(em), "sina_rows": len(sina),
            "em_latest": em[-1][0] if em else None, "sina_latest": sina[-1][0] if sina else None,
            "common_days": len(set(em_map) & set(sina_map)), "consistent_days": cons_all,
            "conflict_days": len(conflict_all), "conflict_dates": conflict_all[:50],
            "status": status, "label": label,
        }
        with self._lock, self._conn() as c:
            c.execute(
                "INSERT OR REPLACE INTO dual_validation(code,checked_at,em_rows,sina_rows,em_latest,sina_latest,common_days,consistent_days,conflict_days,status,conflict_dates) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (code, out["checked_at"], out["em_rows"], out["sina_rows"], out["em_latest"], out["sina_latest"], out["common_days"], out["consistent_days"], out["conflict_days"], out["status"], json.dumps(out["conflict_dates"])),
            )
        return out

    def public_merged_bars(self, code: str) -> tuple[list[tuple], dict[str, Any]]:
        """合并双源：OHLC 冲突日隔离剔除；单源可用但标记单源待验。"""
        em = self.load_source_bars("em", code)
        sina = self.load_source_bars("sina", code)
        em_map = {r[0]: r for r in em}
        sina_map = {r[0]: r for r in sina}
        conflicts: set[str] = set()
        for d in set(em_map) & set(sina_map):
            a, b = em_map[d], sina_map[d]
            if tuple(int(round(float(a[i]) * 1000)) for i in range(1, 5)) != tuple(int(round(float(b[i]) * 1000)) for i in range(1, 5)):
                conflicts.add(d)
        merged: dict[str, tuple] = {}
        for d in sorted(set(em_map) | set(sina_map)):
            if d in conflicts:
                continue
            merged[d] = em_map.get(d) or sina_map[d]
        meta = {
            "em_rows": len(em), "sina_rows": len(sina), "conflicts": sorted(conflicts)[:50], "n_conflicts": len(conflicts),
            "has_em": bool(em), "has_sina": bool(sina), "both": bool(em and sina),
            "em_only_days": len(set(em_map) - set(sina_map)), "sina_only_days": len(set(sina_map) - set(em_map)),
            "latest": max(merged) if merged else None,
        }
        return [merged[d] for d in sorted(merged)], meta

    # ---------------- CSV / Parquet 导入 ----------------
    _COLS = {
        "date": ["date", "日期", "trade_date", "交易日期", "time"],
        "open": ["open", "开盘", "开盘价"],
        "high": ["high", "最高", "最高价"],
        "low": ["low", "最低", "最低价"],
        "close": ["close", "收盘", "收盘价"],
        "volume": ["volume", "vol", "成交量"],
        "amount": ["amount", "成交额", "turnover"],
        "code": ["code", "代码", "ts_code", "symbol", "证券代码"],
    }

    def import_market_file(self, data: bytes, filename: str, code_hint: str | None = None) -> dict[str, Any]:
        import pandas as pd

        name = filename or "upload"
        if len(data) > 20 * 1024 * 1024:
            raise DataUnavailableError("文件超过 20MB 上限", "file_too_large")
        ext = Path(name).suffix.lower()
        try:
            if ext == ".parquet":
                df = pd.read_parquet(io.BytesIO(data))
            else:
                try:
                    df = pd.read_csv(io.BytesIO(data), encoding="utf-8-sig")
                except UnicodeDecodeError:
                    df = pd.read_csv(io.BytesIO(data), encoding="gbk")
        except Exception as exc:  # noqa: BLE001
            raise DataUnavailableError(f"无法解析文件（CSV/Parquet）：{type(exc).__name__}: {str(exc)[:160]}", "parse_error") from exc
        if df is None or len(df) == 0:
            raise DataUnavailableError("文件为空", "empty")
        if len(df) > 50000:
            raise DataUnavailableError("行数超过 50000 上限，请拆分后导入", "too_many_rows")
        colmap: dict[str, str] = {}
        lower_cols = {str(c).strip().lower(): c for c in df.columns}
        for key, aliases in self._COLS.items():
            for a in aliases:
                if a.lower() in lower_cols:
                    colmap[key] = lower_cols[a.lower()]
                    break
        for req in ("date", "open", "high", "low", "close"):
            if req not in colmap:
                raise DataUnavailableError(f"缺少必需列：{req}（支持列名 date/日期、open/开盘、high/最高、low/最低、close/收盘）", "missing_column")
        hint = _normalize_code(code_hint) if code_hint else ""
        if "code" not in colmap and not hint:
            raise DataUnavailableError("文件缺少 code/代码 列，请在“代码”输入框填写 6 位 ETF 代码后重试", "missing_code")
        errors: list[str] = []
        grouped: dict[str, list[tuple]] = {}
        for i, row in df.iterrows():
            line_no = int(i) + 2
            try:
                code = _normalize_code(row[colmap["code"]]) if "code" in colmap else hint
                if not code:
                    raise ValueError("缺少 6 位代码")
                raw_d = str(row[colmap["date"]]).strip()
                if re.match(r"^\d{8}$", raw_d):
                    d = datetime.strptime(raw_d, "%Y%m%d").strftime("%Y-%m-%d")
                else:
                    d = raw_d[:10]
                    if not re.match(r"^\d{4}-\d{2}-\d{2}$", d):
                        raise ValueError(f"日期格式非法：{raw_d}")
                    datetime.strptime(d, "%Y-%m-%d")
                o, h, l, c = float(row[colmap["open"]]), float(row[colmap["high"]]), float(row[colmap["low"]]), float(row[colmap["close"]])
                if not all(x > 0 and x == x and abs(x) < 1e9 for x in (o, h, l, c)):
                    raise ValueError("OHLC 必须为正有限数")
                if h < max(o, c) - 1e-9 or l > min(o, c) + 1e-9:
                    raise ValueError("OHLC 关系非法（最高 ≥ max(开,收)、最低 ≤ min(开,收)）")
                v_raw = float(row[colmap["volume"]]) if "volume" in colmap and str(row[colmap["volume"]]) not in ("", "nan", "None") else None
                a_raw = float(row[colmap["amount"]]) if "amount" in colmap and str(row[colmap["amount"]]) not in ("", "nan", "None") else None
                if v_raw is not None and (v_raw < 0 or v_raw != v_raw):
                    raise ValueError("成交量不能为负")
                grouped.setdefault(code, []).append((d, round(o, 3), round(h, 3), round(l, 3), round(c, 3), v_raw, a_raw))
            except Exception as exc:  # noqa: BLE001
                if len(errors) < 8:
                    errors.append(f"第 {line_no} 行：{exc}")
        if errors:
            raise DataUnavailableError("CSV/Parquet 校验失败：" + "；".join(errors), "invalid_rows")
        summary: list[dict[str, Any]] = []
        for code, rows in grouped.items():
            # 同年/同券同日期去重（保留最后）
            dedup = {r[0]: r for r in rows}
            st = self._store_rows("csv", code, [dedup[k] for k in sorted(dedup)], action="import_csv")
            with self._lock, self._conn() as c:
                c.execute("UPDATE code_meta SET name=? WHERE code=? AND (name IS NULL OR name=? OR grp='导入')", (code, code, code))
            summary.append({"code": code, **st})
        self._set_meta("csv_last_import", _now_iso())
        return {
            "ok": True, "filename": name, "sha256": hashlib.sha256(data).hexdigest(), "rows": int(len(df)),
            "codes": [x["code"] for x in summary], "summary": summary,
            "start": min(x["start"] for x in summary if x["start"]), "end": max(x["end"] for x in summary if x["end"]),
        }

    # ---------------- 读取：构建 MarketData ----------------
    def code_meta(self, code: str) -> dict[str, Any]:
        info = ETF_META.get(code)
        if info:
            return dict(info)
        with self._conn() as c:
            row = c.execute("SELECT * FROM code_meta WHERE code=?", (code,)).fetchone()
            if row:
                return {"name": row["name"] or code, "group": row["grp"] or "导入", "is_qdii": bool(row["is_qdii"]), "is_t0": bool(row["is_t0"]), "exchange": "SH" if code.startswith(("5", "6")) else "SZ"}
        return {"name": code, "group": "导入", "is_qdii": False, "is_t0": False, "exchange": "SH"}

    def available_codes(self, source: str) -> list[str]:
        with self._conn() as c:
            if source == "public":
                rows = c.execute("SELECT DISTINCT code FROM bar_sources WHERE source IN ('em','sina') AND rows > 0 ORDER BY code").fetchall()
            else:
                rows = c.execute("SELECT code FROM bar_sources WHERE source=? AND rows > 0 ORDER BY code", (source,)).fetchall()
            return [r["code"] for r in rows]

    def load_events(self, source: str, code: str) -> list[dict[str, Any]]:
        with self._conn() as c:
            row = c.execute("SELECT data FROM events WHERE source=? AND code=?", (source, code)).fetchone()
        if not row:
            return []
        try:
            return json.loads(row["data"])
        except Exception:  # noqa: BLE001
            return []

    def build_market_data(self, data_source: str, preset_id: str | None, kind: str = "preset") -> MarketData:
        if data_source == "synthetic":
            self.ensure_synthetic()
        avail = self.available_codes(data_source)
        if data_source == "public":
            avail = [c for c in avail if self.load_source_bars("em", c) or self.load_source_bars("sina", c)]
        if not avail:
            raise DataUnavailableError(
                {"public": "尚无公开行情缓存：请先点击「一键更新公开行情」拉取所选策略所需 ETF，或改用内置合成行情 / 导入 CSV。",
                 "csv": "尚无导入的 CSV/Parquet 行情：请先在上方导入行情文件。"}.get(data_source, "当前数据源无可用行情"),
                "no_data",
            )
        if preset_id and kind == "preset":
            pool = PRESET_UNIVERSES.get(preset_id, [])
            codes = [c for c in pool if c in avail]
            missing = [c for c in pool if c not in avail]
            # R12：公开缓存预设回测必须标的池完整，禁止用残缺缓存静默跑出失真结果
            if data_source == "public" and pool and missing:
                covered = len(pool) - len(missing)
                raise DataUnavailableError(
                    f"公开缓存仅覆盖 {preset_id} 标的池 {covered}/{len(pool)} 只（缺 {len(missing)} 只：{'、'.join(missing)}），"
                    "请先点击「一键更新公开行情」补齐，或改用内置合成行情",
                    "missing_preset_codes",
                )
            if len(codes) < 1:
                raise DataUnavailableError(f"数据源 {data_source} 未覆盖预设 {preset_id} 的标的池，请先更新/导入对应 ETF 行情。", "missing_preset_codes")
        else:
            codes = list(avail)
        raw: dict[str, list[tuple]] = {}
        events: dict[str, list[dict[str, Any]]] = {}
        meta: dict[str, dict[str, Any]] = {}
        conflict_total = 0
        single_codes = 0
        dual_codes = 0
        partial_single_days = 0
        for code in codes:
            if data_source == "public":
                rows, mi = self.public_merged_bars(code)
                if not rows:
                    continue
                raw[code] = rows
                conflict_total += int(mi["n_conflicts"])
                partial_single_days += int(mi.get("em_only_days", 0)) + int(mi.get("sina_only_days", 0))
                if mi["both"] and mi["n_conflicts"] == 0:
                    dual_codes += 1
                else:
                    single_codes += 1
                events[code] = self.load_events("public", code)
            else:
                rows = self.load_source_bars(data_source, code)
                if not rows:
                    continue
                raw[code] = rows
                events[code] = self.load_events(data_source, code)
            meta[code] = self.code_meta(code)
        if not raw:
            raise DataUnavailableError("当前数据源没有有效行情行。", "no_data")
        codes_used = [c for c in codes if c in raw]
        if data_source == "synthetic":
            source_label, quality = "内置合成离线示例行情（非真实行情）", "synthetic"
        elif data_source == "public":
            if conflict_total > 0:
                source_label, quality = f"公开行情缓存（东方财富/新浪）· 冲突日隔离 {conflict_total} 天", "public_conflict_isolated"
            elif single_codes == 0 and dual_codes == len(codes_used) and partial_single_days == 0:
                source_label, quality = "公开行情缓存（东方财富 + 新浪双源一致）", "public_dual_verified"
            elif single_codes == 0 and dual_codes == len(codes_used):
                source_label, quality = f"公开行情缓存（重叠区间双源一致；另有 {partial_single_days} 个单源日）", "public_single_source"
            else:
                source_label, quality = "公开行情缓存（公开源，含单源待验标的）", "public_single_source"
        else:
            source_label, quality = "离线导入行情（CSV/Parquet）", "csv_imported"
        md = MarketData(codes=codes_used, meta=meta, raw=raw, events=events, source=data_source, source_label=source_label, quality=quality)
        md.coverage["_meta"] = {"dual_codes": dual_codes, "single_or_conflict_codes": single_codes if data_source == "public" else 0, "conflict_days_removed": conflict_total if data_source == "public" else 0}
        return md

    # ---------------- 数据状态（给运行台展示） ----------------
    def data_status(self) -> dict[str, Any]:
        self.ensure_synthetic()
        with self._conn() as c:
            syn = c.execute("SELECT COALESCE(SUM(rows),0) AS rows, MIN(start) AS start, MAX(end) AS end, COUNT(*) AS codes FROM bar_sources WHERE source='synthetic'").fetchone()
            pub_rows = c.execute("SELECT code, source, rows, start, end, updated_at FROM bar_sources WHERE source IN ('em','sina') ORDER BY code, source").fetchall()
            dual = c.execute("SELECT * FROM dual_validation ORDER BY code").fetchall()
            csv_rows = c.execute("SELECT code, rows, start, end FROM bar_sources WHERE source='csv' ORDER BY code").fetchall()
        by_code: dict[str, dict[str, Any]] = {}
        for r in pub_rows:
            ent = by_code.setdefault(r["code"], {"code": r["code"], "em_rows": 0, "sina_rows": 0, "em_end": None, "sina_end": None})
            if r["source"] == "em":
                ent["em_rows"] = r["rows"]; ent["em_end"] = r["end"]
            else:
                ent["sina_rows"] = r["rows"]; ent["sina_end"] = r["end"]
        dual_list = [dict(r) for r in dual]
        dual_map = {d["code"]: d for d in dual_list}
        for code, ent in by_code.items():
            v = dual_map.get(code) or {}
            ent["status"] = v.get("status", "single_source" if not (ent["em_rows"] and ent["sina_rows"]) else "unvalidated")
            label_map = {
                "dual_consistent": "双源一致（OHLC 按 0.001 元逐项一致）",
                "conflict_isolated": f"冲突隔离（{v.get('conflict_days', 0)} 个冲突日已剔除）",
                "single_source": "单源待验（仅一个公开源可用）",
                "none": "无缓存", "unvalidated": "待校验",
            }
            ent["status_label"] = label_map.get(ent["status"], "待校验")
            ent["conflict_days"] = v.get("conflict_days", 0)
            ent["latest"] = max([x for x in (ent["em_end"], ent["sina_end"]) if x] or [None]) if (ent["em_end"] or ent["sina_end"]) else None
        public_available = bool(by_code)
        public_latest = max([e["latest"] for e in by_code.values() if e.get("latest")] or [None]) if by_code else None
        # R12：各预设标的池覆盖统计（供运行台实时显示 已覆盖 X/N 只 / 缺 M 只，并与 build_market_data 的完整性拦截同口径）
        covered_set = {c for c, e in by_code.items() if int(e.get("em_rows") or 0) > 0 or int(e.get("sina_rows") or 0) > 0}
        preset_coverage: dict[str, dict[str, Any]] = {}
        for pid, pool in PRESET_UNIVERSES.items():
            miss = [c for c in pool if c not in covered_set]
            cov_n = len(pool) - len(miss)
            latest_p = max([by_code[c]["latest"] for c in pool if c in covered_set and by_code[c].get("latest")] or [None], default=None)
            preset_coverage[pid] = {
                "covered": cov_n,
                "total": len(pool),
                "missing": miss,
                "missing_count": len(miss),
                "complete": len(miss) == 0,
                "latest": latest_p,
                "codes": list(pool),
            }
        return {
            "synthetic": {"available": True, "codes": int(syn["codes"]), "rows": int(syn["rows"]), "start": syn["start"], "end": syn["end"], "label": "内置合成离线示例行情（非真实行情）"},
            "public": {
                "available": public_available, "latest": public_latest, "codes": len(by_code),
                "dual_consistent": sum(1 for e in by_code.values() if e["status"] == "dual_consistent"),
                "single_source": sum(1 for e in by_code.values() if e["status"] == "single_source"),
                "conflict": sum(1 for e in by_code.values() if e["status"] == "conflict_isolated"),
                "items": [by_code[k] for k in sorted(by_code)],
                "presets": preset_coverage,
                "last_update": self._get_meta("public_last_update"),
            },
            "csv": {"available": bool(csv_rows), "codes": [r["code"] for r in csv_rows], "rows": sum(r["rows"] for r in csv_rows),
                    "start": min([r["start"] for r in csv_rows if r["start"]] or [None]) if csv_rows else None,
                    "end": max([r["end"] for r in csv_rows if r["end"]] or [None]) if csv_rows else None,
                    "last_import": self._get_meta("csv_last_import")},
        }
