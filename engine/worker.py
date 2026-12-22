"""独立策略 worker（每次回测一个独立 Python 子进程）。

用法：python -m engine.worker --job /path/job.json
协议：stdout 输出 UTF-8 NDJSON：hello / progress / completed / failed；字段含 protocol/version/job_id/seq/type/payload。
- 预设与外部受信任脚本共用 Strategy SDK v1。
- 外部脚本：执行前校验不可变任务副本的 SHA-256；不把脚本目录加入 sys.path。
- 错误输出含源码行号（外部脚本为 user_strategy.py:N）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
import traceback
from pathlib import Path
from typing import Any

LAB_ROOT = Path(__file__).resolve().parent.parent
if str(LAB_ROOT) not in sys.path:
    sys.path.insert(0, str(LAB_ROOT))

from engine import ENGINE_VERSION, SDK_VERSION  # noqa: E402
from engine import edition_features  # noqa: E402
from engine.backtest import BacktestConfig, StrategyError, run_backtest  # noqa: E402
from engine.bundle import build_bundle, write_run_dir  # noqa: E402
from engine.market_data import MarketData  # noqa: E402
from engine.presets import PRESET_BY_ID, make_preset  # noqa: E402

PROTOCOL = "eql-ipc"
IPC_VERSION = 1


class Emitter:
    def __init__(self, job_id: str) -> None:
        self.job_id = job_id
        self.seq = 0

    def emit(self, typ: str, payload: dict[str, Any]) -> None:
        self.seq += 1
        msg = {"protocol": PROTOCOL, "version": IPC_VERSION, "job_id": self.job_id, "seq": self.seq, "type": typ, "payload": payload}
        sys.stdout.write(json.dumps(msg, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n")
        sys.stdout.flush()


def _sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _load_script(path: Path, expected_sha: str | None, job_id: str) -> Any:
    if not path.exists():
        raise StrategyError("任务副本中的策略文件不存在")
    actual = _sha256_file(path)
    if expected_sha and actual != expected_sha:
        raise StrategyError("策略文件 SHA-256 与确认时不一致（内容已变化），已拒绝执行")
    source = path.read_text(encoding="utf-8")
    filename = "user_strategy.py"
    try:
        code = compile(source, filename, "exec")
    except SyntaxError as exc:
        raise StrategyError(f"策略文件语法错误（第 {exc.lineno} 行）：{exc.msg}") from exc
    ns: dict[str, Any] = {
        "__name__": "user_strategy",
        "__file__": str(path),
        "__builtins__": __builtins__,
        "__package__": None,
    }
    try:
        exec(code, ns, ns)  # noqa: S102 - 仅执行用户明确确认信任的策略文件（无 OS 级沙箱）
    except SyntaxError as exc:
        raise StrategyError(f"策略文件语法错误（第 {exc.lineno} 行）：{exc.msg}") from exc
    if ns.get("SDK_VERSION") != SDK_VERSION:
        raise StrategyError(f"策略文件必须声明 SDK_VERSION = {SDK_VERSION}（当前：{ns.get('SDK_VERSION')!r}）")
    fn = ns.get("on_close")
    if not callable(fn):
        raise StrategyError("策略文件必须定义可调用函数 on_close(ctx)")
    _ = job_id
    return fn


def _find_user_line(tb_text: str) -> int | None:
    lines = [ln.strip() for ln in tb_text.splitlines() if ln.strip()]
    for ln in reversed(lines):
        if 'File "user_strategy.py"' in ln and "line " in ln:
            try:
                return int(ln.split("line ")[1].split(",")[0])
            except Exception:  # noqa: BLE001
                return None
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--job", required=True)
    args = ap.parse_args()
    job_path = Path(args.job)
    job: dict[str, Any] = json.loads(job_path.read_text(encoding="utf-8"))
    job_id = str(job["job_id"])
    run_id = str(job["run_id"])
    em = Emitter(job_id)
    em.emit("hello", {"engine_version": ENGINE_VERSION, "sdk_version": SDK_VERSION, "run_id": run_id, "pid": os.getpid()})
    try:
        started = time.time()
        md = MarketData.from_transport(json.loads(Path(job["dataset_path"]).read_text(encoding="utf-8")))
        p = job.get("params", {})
        cfg = BacktestConfig(
            capital=float(p.get("capital", 200000)),
            commission=float(p.get("commission", 0.30)),
            slippage=float(p.get("slippage", 0.001)),
            lot=100,
            start=p.get("start"), end=p.get("end"),
            price_limit=float(p.get("price_limit", 0.10)),
        )
        kind = str(job.get("kind", "preset"))
        extra_meta: dict[str, Any] | None = None
        if kind == "script":
            script_path = Path(str(job.get("script_path", "")))
            expected_sha = job.get("script_sha256")
            on_close = _load_script(script_path, expected_sha, job_id)
        elif kind == "preset":
            sid = str(job.get("strategy_id", ""))
            if sid not in PRESET_BY_ID:
                raise StrategyError(f"未知预设策略：{sid}")
            on_close = make_preset(sid).on_close
        else:
            extra_meta = edition_features.extra_run_meta(job)
            if extra_meta is None:
                raise StrategyError(f"未知任务类型：{kind}")
            script_path = Path(str(job.get("script_path", "")))
            expected_sha = job.get("script_sha256")
            on_close = _load_script(script_path, expected_sha, job_id)

        def progress(payload: dict[str, Any]) -> None:
            em.emit("progress", payload)

        res = run_backtest(md, on_close, cfg, progress=progress)
        # 组装元信息
        if extra_meta is not None:
            meta = dict(extra_meta)
            meta["run_id"] = run_id
        elif kind == "preset":
            pm = PRESET_BY_ID[str(job["strategy_id"])]
            meta = {
                "run_id": run_id, "kind": "preset", "preset_id": pm["id"], "strategy_id": pm["id"],
                "strategy_name": pm["name"], "strategy_version": pm["version"],
                "execution": f"{pm['cadence']} · 桌面统一口径",
                "engine_code": f"DESKTOP_{pm['id']}",
                "engine_label": f"桌面统一口径 · {pm['name']}",
                "engine_status": "桌面统一口径 · 独立账本已核验",
                "audit_status": "桌面统一口径",
                "notes": [f"预设 {pm['id']}（{pm['version']}）由桌面版独立引擎按公开规则实现，标注桌面统一口径，非原版复现。", pm["desc"]],
                "warnings": [],
            }
        else:
            fname = str(job.get("script_filename") or "user_strategy.py")
            meta = {
                "run_id": run_id, "kind": "user_script", "preset_id": None, "strategy_id": "USER",
                "strategy_name": f"用户脚本 · {fname}", "strategy_version": "user-script",
                "execution": "用户脚本 · 独立 worker · 次日开盘执行",
                "engine_code": "DESKTOP_USER",
                "engine_label": f"用户脚本，未独立验证 · {fname}",
                "engine_status": "用户脚本，未独立验证 · 独立账本已核验",
                "audit_status": "用户脚本，未独立验证",
                "script_sha256": job.get("script_sha256"), "script_filename": fname,
                "notes": [f"用户脚本 {fname}（SHA-256 {str(job.get('script_sha256'))[:16]}…）由用户确认信任后在本机独立 worker 中执行。"],
                "warnings": ["用户脚本，未独立验证：结果不代表冻结研究结论；程序未提供操作系统级沙箱。"],
            }
        bundle, manifest = build_bundle(md, cfg, res, meta)
        manifest["elapsed_sec"] = round(time.time() - started, 3)
        info = write_run_dir(Path(job["out_dir"]), md, bundle, manifest)
        summary = bundle["summary"]
        em.emit("completed", {
            "run_id": run_id, "final_equity": summary["headline"]["final_equity"], "cagr": summary["headline"]["cagr"],
            "mdd": summary["headline"]["mdd"], "n_filled": summary["headline"]["n_filled"], "n_closed": len(bundle["closed"]),
            "ledger_passed": summary["ledger"]["passed"], "files": [f["path"] for f in info["files"]],
            "elapsed_sec": manifest["elapsed_sec"],
        })
        return 0
    except StrategyError as exc:
        tb = traceback.format_exc(limit=12)
        line = _find_user_line(tb)
        if line is None:
            m = re.search(r"第\s*(\d+)\s*行", str(exc))
            if m:
                line = int(m.group(1))
        em.emit("failed", {"error": str(exc), "line": line, "file": "user_strategy.py" if line else None, "traceback": tb[-2000:]})
        return 1
    except Exception as exc:  # noqa: BLE001
        tb = traceback.format_exc(limit=12)
        line = _find_user_line(tb)
        em.emit("failed", {"error": f"{type(exc).__name__}: {exc}", "line": line, "file": "user_strategy.py" if line else None, "traceback": tb[-2000:]})
        return 1


if __name__ == "__main__":
    sys.exit(main())
