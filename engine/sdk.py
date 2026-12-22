"""Strategy SDK v1（桌面版）。

内置预设与外部受信任脚本共用同一接口：SDK_VERSION = 1 / on_close(ctx)。
ctx 仅暴露截至 T 日收盘的只读历史窗口与账户状态，不暴露任何全量行情或未来索引。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, NamedTuple

SDK_VERSION = 1
MAX_HISTORY_N = 1000


class Bar(NamedTuple):
    """单根日线（只读）。同时提供短字段 o/h/l/c/v 与可读别名 open/high/low/close/volume。"""

    d: str
    o: float
    h: float
    l: float
    c: float
    v: float | None

    @property
    def date(self) -> str:
        return self.d

    @property
    def open(self) -> float:
        return self.o

    @property
    def high(self) -> float:
        return self.h

    @property
    def low(self) -> float:
        return self.l

    @property
    def close(self) -> float:
        return self.c

    @property
    def volume(self) -> float | None:
        return self.v


@dataclass(frozen=True)
class Intent:
    """策略意图：目标权重或目标份额。由引擎在下一交易日开盘统一撮合。"""

    kind: str  # 'target_weight' | 'target_shares'
    code: str
    value: float
    reason: str = "target"
    reason_label: str = "目标权重"
    rank_sig: float | None = None
    rsi_sig: float | None = None
    batch: int | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "code": self.code,
            "value": self.value,
            "reason": self.reason,
            "reason_label": self.reason_label,
            "rank_sig": self.rank_sig,
            "rsi_sig": self.rsi_sig,
            "batch": self.batch,
        }


class Context:
    """传给 on_close(ctx) 的只读上下文。所有可变容器均为副本。"""

    __slots__ = (
        "_date", "_calendar_flags", "_calendar", "_universe", "_equity", "_cash_available",
        "_positions", "_pending", "_fills_today", "_hist", "_target_weight", "_target_shares",
    )

    def __init__(
        self,
        date: str,
        calendar_flags: dict[str, bool],
        calendar: Iterable[str],
        universe: Iterable[str],
        equity: float,
        cash_available: float,
        positions: dict[str, int],
        pending: Iterable[dict[str, Any]],
        fills_today: Iterable[dict[str, Any]],
        history_fn,
    ) -> None:
        self._date = date
        self._calendar_flags = dict(calendar_flags)
        self._calendar = tuple(calendar)
        self._universe = tuple(universe)
        self._equity = float(equity)
        self._cash_available = float(cash_available)
        self._positions = {k: int(v) for k, v in positions.items() if int(v) > 0}
        self._pending = tuple(dict(x) for x in pending)
        self._fills_today = tuple(dict(x) for x in fills_today)
        self._hist = history_fn
        self._target_weight = lambda code, weight, reason="target", reason_label="目标权重", **kw: Intent(
            "target_weight", str(code), float(weight), str(reason), str(reason_label), kw.get("rank_sig"), kw.get("rsi_sig"), kw.get("batch")
        )
        self._target_shares = lambda code, shares, reason="target", reason_label="目标份额", **kw: Intent(
            "target_shares", str(code), float(shares), str(reason), str(reason_label), kw.get("rank_sig"), kw.get("rsi_sig"), kw.get("batch")
        )

    # ---- 只读属性 ----
    @property
    def date(self) -> str:
        return self._date

    @property
    def calendar_flags(self) -> dict[str, bool]:
        return dict(self._calendar_flags)

    @property
    def calendar(self) -> tuple[str, ...]:
        return self._calendar

    @property
    def universe(self) -> tuple[str, ...]:
        return self._universe

    @property
    def equity(self) -> float:
        return self._equity

    @property
    def cash_available(self) -> float:
        return self._cash_available

    @property
    def positions(self) -> dict[str, int]:
        return dict(self._positions)

    @property
    def pending(self) -> tuple[dict[str, Any], ...]:
        return self._pending

    @property
    def fills_today(self) -> tuple[dict[str, Any], ...]:
        return self._fills_today

    # ---- 方法 ----
    def history(self, code: str, n: int, basis: str = "signal") -> tuple[Bar, ...]:
        try:
            n_i = int(n)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("history(n) 必须为整数") from exc
        if basis not in ("signal", "raw"):
            raise ValueError("history(basis) 仅支持 'signal' 或 'raw'")
        if n_i <= 0:
            return ()
        n_i = min(n_i, MAX_HISTORY_N)
        return self._hist(self._date, str(code), n_i, basis)

    def target_weight(self, code: str, weight: float, reason: str = "target", reason_label: str = "目标权重", **kw: Any) -> Intent:
        return self._target_weight(code, weight, reason, reason_label, **kw)

    def target_shares(self, code: str, shares: float, reason: str = "target", reason_label: str = "目标份额", **kw: Any) -> Intent:
        return self._target_shares(code, shares, reason, reason_label, **kw)
