"""公开隔离版内置策略：仅 1 个纯教学示例 DEMO_MA（MA5 / MA20 双均线演示）。

本文件不包含任何实战策略实现、参数或代码；公开版暂存构建会将其内容作为 engine/presets.py 写入。
"""
from __future__ import annotations

from typing import Any

from .sdk import Intent, SDK_VERSION

DEMO_MA_META: dict[str, Any] = {
    "id": "DEMO_MA",
    "name": "DEMO_MA · 双均线示例",
    "version": "v1.0.0",
    "short": "DEMO_MA 双均线",
    "desc": "纯教学示例：在 510300（沪深300ETF）与 518880（黄金ETF）之间按 MA5 / MA20 双均线切换，仅用于演示 Strategy SDK v1 接口；不构成投资建议。",
    "universe": ["510300", "518880"],
    "warmup": 25,
    "cadence": "日频（收盘信号，次日开盘执行）",
    "color": "#2dd4a7",
    "group": "DEMO_MA",
}

PRESET_META: list[dict[str, Any]] = [DEMO_MA_META]
PRESET_BY_ID: dict[str, dict[str, Any]] = {p["id"]: p for p in PRESET_META}


def _sma(bars: tuple, n: int) -> float | None:
    if len(bars) < n or n <= 0:
        return None
    return sum(b.c for b in bars[-n:]) / n


class DemoMaStrategy:
    """纯教学双均线示例：金叉风险资产、死叉防御资产，均线同弱则空仓。"""

    meta = DEMO_MA_META

    def __init__(self) -> None:
        self.target: dict[str, float] | None = None

    def on_close(self, ctx) -> list[Intent]:
        risk = ctx.history("510300", 20, "signal")
        gold = ctx.history("518880", 20, "signal")
        if len(risk) < 20 or len(gold) < 20:
            return []
        r_fast = _sma(risk, 5)
        r_slow = _sma(risk, 20)
        g_fast = _sma(gold, 5)
        g_slow = _sma(gold, 20)
        if r_fast is not None and r_slow is not None and r_fast > r_slow:
            self.target = {"510300": 0.90}
            return [
                ctx.target_weight("510300", 0.90, reason="demo_ma_on", reason_label="示例：510300 MA5 位于 MA20 上方"),
                ctx.target_weight("518880", 0.0, reason="demo_ma_on", reason_label="示例：切换至宽基示例资产"),
            ]
        if g_fast is not None and g_slow is not None and g_fast >= g_slow:
            self.target = {"518880": 0.85}
            return [
                ctx.target_weight("510300", 0.0, reason="demo_ma_off", reason_label="示例：510300 MA5 跌破 MA20"),
                ctx.target_weight("518880", 0.85, reason="demo_ma_off", reason_label="示例：切换至黄金示例防御资产"),
            ]
        self.target = {}
        return [
            ctx.target_weight("510300", 0.0, reason="demo_ma_flat", reason_label="示例：双均线走弱观望"),
            ctx.target_weight("518880", 0.0, reason="demo_ma_flat", reason_label="示例：空仓等待"),
        ]


PRESET_CLASSES: dict[str, type] = {"DEMO_MA": DemoMaStrategy}


def make_preset(strategy_id: str):
    cls = PRESET_CLASSES.get(strategy_id)
    if cls is None:
        raise KeyError(f"未知内置示例策略：{strategy_id}")
    return cls()


PY_TEMPLATE = '''# -*- coding: utf-8 -*-
"""ETF Quant Lab 桌面版 · Strategy SDK v1 纯教学示例模板（公开隔离版）。

说明：
- 单文件 UTF-8；顶层必须声明 SDK_VERSION = 1 并定义 on_close(ctx)。
- 仅用于演示 Strategy SDK v1 接口（MA5 / MA20 双均线），不构成投资建议。
"""
SDK_VERSION = 1

FAST = 5
SLOW = 20
RISK = "510300"     # 沪深300ETF
DEFENSE = "518880"  # 黄金ETF


def on_close(ctx):
    risk = ctx.history(RISK, SLOW, basis="signal")
    gold = ctx.history(DEFENSE, SLOW, basis="signal")
    if len(risk) < SLOW or len(gold) < SLOW:
        return []
    r_fast = sum(b.close for b in risk[-FAST:]) / FAST
    r_slow = sum(b.close for b in risk[-SLOW:]) / SLOW
    g_fast = sum(b.close for b in gold[-FAST:]) / FAST
    g_slow = sum(b.close for b in gold[-SLOW:]) / SLOW
    if r_fast > r_slow:
        return [
            ctx.target_weight(RISK, 0.90, reason="demo_ma_on", reason_label="示例：MA5 位于 MA20 上方"),
            ctx.target_weight(DEFENSE, 0.0, reason="demo_ma_on", reason_label="示例：切换至宽基示例资产"),
        ]
    if g_fast >= g_slow:
        return [
            ctx.target_weight(RISK, 0.0, reason="demo_ma_off", reason_label="示例：MA5 跌破 MA20"),
            ctx.target_weight(DEFENSE, 0.85, reason="demo_ma_off", reason_label="示例：切换至防御示例资产"),
        ]
    return [
        ctx.target_weight(RISK, 0.0, reason="demo_ma_flat", reason_label="示例：观望"),
        ctx.target_weight(DEFENSE, 0.0, reason="demo_ma_flat", reason_label="示例：空仓"),
    ]
'''
