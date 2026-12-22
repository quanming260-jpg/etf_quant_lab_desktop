# Strategy SDK v1（桌面版契约）

本契约是 ETF Quant Lab 桌面版内置预设与外部受信任 `.py` 策略共用的唯一策略接口。
引擎与 SDK 独立实现，不引用外部研究脚本、路径或注释。

## 1. 模块要求

- 单文件 UTF-8 Python，顶层必须声明 `SDK_VERSION = 1`，并定义 `on_close(ctx)` 可调用对象。
- 只有用户明确确认信任后，策略文件才会被复制到不可变任务副本，并在**独立 Python 子进程 worker** 中执行。
- worker 不把策略所在目录加入 `sys.path`，不会自动导入同目录模块，不执行 `pip`。
- 每次回测都在全新空状态开始；策略可以在本次 worker 进程内保留内部状态。

```python
SDK_VERSION = 1

def on_close(ctx):
    bars = ctx.history("510300", 60, basis="signal")
    if len(bars) < 60:
        return []
    ma = sum(b.close for b in bars) / len(bars)
    return [ctx.target_weight("510300", 0.5 if bars[-1].close >= ma else 0.0)]
```

## 2. ctx 字段（均为只读副本或纯函数返回值）

| 字段 | 类型 | 说明 |
|---|---|---|
| `date` | `str` | 当前交易日 T（YYYY-MM-DD） |
| `calendar_flags` | `dict[str,bool]` | `is_trading_day` / `is_week_start` / `is_week_end` / `is_month_end` / `is_month_start`。由完整交易所日历（数据快照内的交易日并集）判断；若日历中没有下一交易日，则不把最后一日当作周末/月末（禁止把回测末日当月末） |
| `calendar` | `tuple[str, ...]` | 截至 T 的交易日历（升序，只读） |
| `universe` | `tuple[str, ...]` | 当前回测可用标的池（本次数据快照中存在的预设标的） |
| `equity` | `float` | T 日收盘账户权益（已按原始价估值，含应收分红） |
| `cash_available` | `float` | T 日收盘已结算现金（可用于下一交易日开盘买入预算；不包含尚未发生的卖出） |
| `positions` | `dict[str,int]` | 只读副本：T 日收盘持仓份额（仅含 > 0） |
| `pending` | `tuple[dict,...]` | 当前尚未完成的委托（收盘回调时上一日委托均已处理，通常为空） |
| `fills_today` | `tuple[dict,...]` | 当日已发生的成交/拒单记录（只读副本） |

## 3. ctx 方法

- `ctx.history(code, n, basis="signal") -> tuple[Bar, ...]`
  - 返回截至 T 日收盘、按日期升序的最后 `n` 根 Bar（`d, o, h, l, c, v`）。
  - 未上市、停牌或缺失的日期不补价格；不提供未来数据（严格 `d <= ctx.date`）。
  - `basis="signal"`：因果总回报价（仅使用截至当日已知的拆分/分红事件前向递推，不含未来事件）；`basis="raw"`：原始不复权价。
  - `n` 会被钳制到 `0..1000`；`n <= 0` 返回空元组。
- `ctx.target_weight(code, weight, reason="target", reason_label="目标权重") -> Intent`
  - 目标权重（0 表示清仓）。非有限、负值、>1、重复代码、标的池外、合计权重 > 1（隐含杠杆）均会被记录并拒绝；不会静默缩放。
- `ctx.target_shares(code, shares, reason="target", reason_label="目标份额") -> Intent`
  - 目标份额（0 表示清仓）。买入须为 100 份整数倍，减仓/清仓可含零股；隐含市值超过权益（杠杆）会被拒绝。

## 4. 返回意图列表语义

未出现的证券维持原仓；0 表示清仓。T 日收盘计算意图并定量，**下一交易日开盘**按原始开盘价撮合：
顺序 `SELL / REDUCE → ADD → BUY`；买入按 100 份整手；减仓/清仓允许零股；不预支同一开盘卖出所得款项；
默认 T+1（`is_t0` 标的除外），停牌/涨跌停/现金不足/整手不符等以未成交拒单行记录（佣金 0）。

## 5. 撮合与费用（桌面统一口径）

- 本金默认 200,000 元（可自定义）；每笔实际成交固定佣金 0.30 元，拒单 0；单边滑点默认 10 bp（可选 20 bp）；现金零息、无杠杆。
- 原价成交额 = 原始开盘价 × 数量；滑点成本 = 原价成交额 × 滑点率；买入扣本金及两项成本，卖出入账本金减两项成本。
- 有效成交价仅用于展示，不重复扣滑点。
- 公司行为：拆分在除权日开盘前同步调整份额、成本与在途数量；分红登记日收盘锁权 → 除权日计应收 → 派息日转现金。
- 逐日 `eq = cash + rec + mv`，`pnl = gross + div - comm - slip + resid`；由独立账本模块逐日复算现金/应收/份额/权益。
