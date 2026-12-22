"""桌面版本机服务编排：任务队列（独立子进程 worker）、运行历史、数据源、元信息与对比构建。

- 仅通过标准输入输出或本机回环通信；不触碰本地研究快照。
- 每次回测在独立 Python 子进程 worker 中运行；默认串行；支持进度 NDJSON、取消（杀进程组）、超时、
  错误行号定位；成功后先校验清单再原子提交到数据根目录 runs/<run_id>/（由 --data-dir 指定）。
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import queue
import re
import secrets
import shutil
import signal
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import ENGINE_VERSION, SDK_VERSION
from . import edition_features
from .edition import EDITION
from .bundle import verify_run_dir_manifest
from .market_data import ALL_CODES, ETF_META, PRESET_UNIVERSES, MarketData
from .market_store import DataUnavailableError, MarketStore, get_cache_dir
from .presets import PRESET_BY_ID, PRESET_META, PY_TEMPLATE

LAB_ROOT = Path(__file__).resolve().parent.parent
RUN_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{4,80}$")
JOB_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{4,80}$")
CODE_RE = re.compile(r"^\d{6}$")
SHA_RE = re.compile(r"^[0-9a-f]{64}$")
SCRIPT_TIMEOUT_SEC = 60.0
PRESET_TIMEOUT_SEC = 120.0


def _now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _json_load(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _clean_env() -> dict[str, str]:
    """清理继承环境与凭据：只保留运行 Python 所需的最小变量。"""
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
        "PYTHONIOENCODING": "utf-8",
        "PYTHONUNBUFFERED": "1",
        "LC_ALL": "en_US.UTF-8",
        "LANG": "en_US.UTF-8",
    }
    if os.environ.get("TMPDIR"):
        env["TMPDIR"] = os.environ["TMPDIR"]
    return env


def _kill_tree(proc: subprocess.Popen) -> None:
    try:
        pgid = os.getpgid(proc.pid)
        try:
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(pgid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    except Exception:  # noqa: BLE001
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass


class DesktopService:
    def __init__(self, root: Path | str | None = None) -> None:
        self.store = MarketStore(Path(root) if root else get_cache_dir())
        self.jobs: dict[str, dict[str, Any]] = {}
        self._jobs_lock = threading.RLock()
        self._queue: "queue.Queue[str]" = queue.Queue()
        self._current_proc: subprocess.Popen | None = None
        self._shutdown = False
        self._cleanup_stale_tmp()
        self._rebuild_runs_index()
        self._thread = threading.Thread(target=self._worker_loop, name="eql-desktop-jobs", daemon=True)
        self._thread.start()

    # ---------------- 启动清理 / 运行索引 ----------------
    def _cleanup_stale_tmp(self) -> None:
        try:
            for p in list(self.store.tmp_root.iterdir()):
                if p.is_dir():
                    shutil.rmtree(p, ignore_errors=True)
                else:
                    try:
                        p.unlink()
                    except OSError:
                        pass
        except Exception:  # noqa: BLE001
            pass

    def _rebuild_runs_index(self) -> None:
        runs_root = self.store.runs_root
        if not runs_root.exists():
            return
        for d in sorted(runs_root.iterdir()):
            if not d.is_dir():
                continue
            mp = d / "manifest.json"
            sp = d / "summary.json"
            if not mp.exists() or not sp.exists():
                continue
            try:
                manifest = _json_load(mp)
                summary = _json_load(sp)
                run = summary.get("run", {})
                h = summary.get("headline", {})
                with self.store._lock, self.store._conn() as c:  # noqa: SLF001
                    c.execute(
                        "INSERT OR REPLACE INTO runs(run_id,created_at,strategy_id,strategy_name,version,kind,data_source,data_version,status,final_equity,cagr,mdd,n_filled,n_closed,script_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        (
                            run.get("run_id", d.name), run.get("created_at") or manifest.get("created_at") or _now_iso(),
                            run.get("strategy_id"), run.get("strategy_name"), run.get("strategy_version"),
                            manifest.get("strategy", {}).get("kind", run.get("strategy_kind", "preset")),
                            manifest.get("data", {}).get("source"), manifest.get("data", {}).get("data_version"),
                            "completed", h.get("final_equity"), h.get("cagr"), h.get("mdd"),
                            h.get("n_filled"), h.get("n_closed"), manifest.get("strategy", {}).get("script_sha256"),
                        ),
                    )
            except Exception:  # noqa: BLE001
                continue

    # ---------------- 脚本暂存（只存字节，不执行不导入） ----------------
    def stage_script(self, data: bytes, filename: str) -> dict[str, Any]:
        name = Path(filename or "user_strategy.py").name
        if not name.lower().endswith(".py"):
            raise ValueError("仅支持 .py 策略文件")
        if len(data) == 0:
            raise ValueError("文件为空")
        if len(data) > 256 * 1024:
            raise ValueError("策略文件超过 256KB 上限")
        try:
            data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("策略文件必须为 UTF-8 编码") from exc
        sha = hashlib.sha256(data).hexdigest()
        dest = self.store.staged_root / f"{sha}.py"
        tmp = dest.with_suffix(".py.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, dest)
        # 仅记录暂存元数据，不执行、不导入
        try:
            with self.store._lock, self.store._conn() as c:  # noqa: SLF001
                c.execute(
                    "INSERT OR REPLACE INTO market_meta(key,value) VALUES(?,?)",
                    (f"staged:{sha}", json.dumps({"filename": name, "size": len(data), "staged_at": _now_iso()}, ensure_ascii=False)),
                )
        except Exception:  # noqa: BLE001
            pass
        return {"ok": True, "filename": name, "size": len(data), "sha256": sha, "staged": True}

    # ---------------- 任务创建 ----------------
    def _validate_params(self, params: dict[str, Any]) -> dict[str, Any]:
        p = params or {}
        try:
            capital = float(p.get("capital", 200000))
        except Exception as exc:  # noqa: BLE001
            raise ValueError("本金必须为数字") from exc
        if not math.isfinite(capital) or capital < 10000 or capital > 100_000_000:
            raise ValueError("本金需在 10,000 ~ 100,000,000 元之间")
        start = p.get("start")
        end = p.get("end")
        for k, v in (("start", start), ("end", end)):
            if v is not None and not re.match(r"^\d{4}-\d{2}-\d{2}$", str(v)):
                raise ValueError(f"{k} 日期格式应为 YYYY-MM-DD")
        if start and end and str(start) > str(end):
            raise ValueError("开始日期不能晚于结束日期")
        try:
            commission = float(p.get("commission", 0.30))
        except Exception as exc:  # noqa: BLE001
            raise ValueError("佣金必须为数字") from exc
        if abs(commission - 0.30) > 1e-9:
            raise ValueError("桌面统一口径佣金固定为 0.30 元/笔")
        try:
            bp = float(p.get("slippage_bp", 10))
        except Exception as exc:  # noqa: BLE001
            raise ValueError("滑点必须为数字（bp）") from exc
        if bp not in (10.0, 20.0):
            raise ValueError("单边滑点仅支持 10bp 或 20bp")
        return {
            "capital": capital, "start": str(start) if start else None, "end": str(end) if end else None,
            "commission": 0.30, "slippage": bp / 10000.0, "slippage_bp": bp, "price_limit": 0.10,
        }

    def create_job(self, payload: dict[str, Any]) -> dict[str, Any]:
        kind = str(payload.get("kind") or "preset")
        extra_info: dict[str, Any] | None = None
        if kind not in ("preset", "script"):
            extra_info = edition_features.extra_kind_info(kind, payload, self.store)
            if extra_info is None:
                raise ValueError("kind 仅支持 preset 或 script")
        params = self._validate_params(payload.get("params") or {})
        data_source = str(payload.get("data_source") or "synthetic")
        if data_source not in ("synthetic", "public", "csv"):
            raise ValueError("data_source 仅支持 synthetic / public / csv")
        strategy_id: str | None = None
        script_info: dict[str, Any] | None = None
        if kind == "preset":
            strategy_id = str(payload.get("strategy_id") or "")
            if strategy_id not in PRESET_BY_ID:
                raise ValueError(f"未知预设策略：{strategy_id}（可选 {' / '.join(PRESET_BY_ID.keys())}）")
        elif kind == "script":
            # 外部脚本：必须明确确认 + SHA-256；服务端重新核验暂存字节哈希
            if payload.get("confirmed") is not True:
                raise ValueError("运行外部 Python 策略前必须明确确认信任（confirmed=true）")
            sha = str(payload.get("script_sha256") or "").lower()
            if not SHA_RE.match(sha):
                raise ValueError("缺少合法的 script_sha256")
            staged = self.store.staged_root / f"{sha}.py"
            if not staged.exists():
                raise ValueError("未找到已暂存的策略文件，请重新选择文件并确认")
            actual = hashlib.sha256(staged.read_bytes()).hexdigest()
            if actual != sha:
                raise PermissionError("策略文件内容已变化（哈希不一致），请重新选择并确认")
            meta_raw = None
            try:
                with self.store._conn() as c:  # noqa: SLF001
                    row = c.execute("SELECT value FROM market_meta WHERE key=?", (f"staged:{sha}",)).fetchone()
                    meta_raw = json.loads(row["value"]) if row else None
            except Exception:  # noqa: BLE001
                meta_raw = None
            fname = str(payload.get("script_filename") or (meta_raw or {}).get("filename") or "user_strategy.py")
            fname = Path(fname).name
            if not fname.lower().endswith(".py"):
                fname = fname + ".py"
            # 若前端提交的哈希与实际暂存文件不一致，拒绝
            if payload.get("client_sha256") and str(payload.get("client_sha256")).lower() != sha:
                raise PermissionError("文件内容与前端确认的 SHA-256 不一致，请重新确认")
            script_info = {"sha256": sha, "filename": fname, "staged_path": staged}
        else:
            # 可选受管策略（由 edition_features 解析并核验本地 SHA-256）
            strategy_id = str(extra_info.get("strategy_id") or "")
            sha = str(extra_info.get("sha256") or "").lower()
            if not SHA_RE.match(sha):
                raise ValueError("受管策略缺少合法的 SHA-256 记录")
            src_path = Path(str(extra_info.get("script_source_path") or ""))
            if not src_path.is_file():
                raise ValueError("未找到受管策略文件，请先完成同步")
            actual = hashlib.sha256(src_path.read_bytes()).hexdigest()
            if actual != sha:
                raise PermissionError("受管策略本地文件哈希与清单不一致，请重新同步后再运行")
            script_info = {"sha256": sha, "filename": str(extra_info.get("filename") or "strategy.py"), "staged_path": src_path}
        # 准备数据快照
        md = self.store.build_market_data(data_source, strategy_id if kind == "preset" else None, kind)
        if len(md.calendar) < 5:
            raise DataUnavailableError("行情数据不足（少于 5 个交易日），无法回测", "too_few_bars")
        # 默认区间：合成/公开缓存使用 2022-01-04 起（若数据更晚则取数据起点）；数据最后一日
        if params["start"] is None:
            default_start = "2022-01-04" if md.calendar[0] <= "2022-01-04" else md.calendar[0]
            params["start"] = default_start if "2022-01-04" in md.calendar or md.calendar[0] >= "2022-01-04" else md.calendar[0]
        if params["end"] is None:
            params["end"] = md.calendar[-1]
        if params["start"] > md.calendar[-1] or params["end"] < md.calendar[0]:
            raise ValueError(f"所选区间 {params['start']} ~ {params['end']} 超出数据覆盖范围 {md.calendar[0]} ~ {md.calendar[-1]}")
        # 生成唯一 run_id / job_id
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        if kind == "preset":
            sid_tag = strategy_id or "PRESET"
        elif extra_info:
            sid_tag = str(extra_info.get("sid_tag") or strategy_id or "MANAGED")[:28]
        else:
            sid_tag = "USER"
        for _ in range(10):
            run_id = f"DESK-{sid_tag}-{stamp}-{secrets.token_hex(2).upper()}"
            if not (self.store.runs_root / run_id).exists():
                break
        job_id = f"job_{int(time.time() * 1000)}_{secrets.token_hex(3)}"
        job_dir = self.store.tmp_root / job_id
        out_dir = job_dir / "out"
        job_dir.mkdir(parents=True, exist_ok=False)
        out_dir.mkdir(parents=True, exist_ok=True)
        dataset_path = job_dir / "dataset.json"
        dataset_path.write_text(json.dumps(md.to_transport(), ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        script_path = None
        if script_info:
            # 不可变任务副本（执行前 worker 重新核对哈希）
            script_path = job_dir / ("user_strategy.py" if kind == "script" else "strategy.py")
            shutil.copyfile(script_info["staged_path"], script_path)
            os.chmod(script_path, 0o444)
            if hashlib.sha256(script_path.read_bytes()).hexdigest() != script_info["sha256"]:
                shutil.rmtree(job_dir, ignore_errors=True)
                raise ValueError("任务副本哈希校验失败")
        if kind == "preset":
            strategy_name = PRESET_BY_ID[strategy_id]["name"]
            strategy_version = PRESET_BY_ID[strategy_id]["version"]
        elif extra_info:
            strategy_name = str(extra_info.get("strategy_name") or strategy_id)
            strategy_version = str(extra_info.get("strategy_version") or "")
        else:
            strategy_name = f"用户脚本 · {script_info['filename']}"
            strategy_version = "user-script"
        job = {
            "protocol": "eql-ipc", "version": 1, "job_id": job_id, "run_id": run_id, "kind": kind,
            "strategy_id": strategy_id or "USER", "strategy_name": strategy_name, "strategy_version": strategy_version,
            "kind_label": extra_info.get("kind_label") if extra_info else None,
            "extra_id": extra_info.get("extra_id") if extra_info else None,
            "extra_version": extra_info.get("extra_version") if extra_info else None,
            "extra_name": extra_info.get("extra_name") if extra_info else None,
            "extra_label": extra_info.get("kind_label") if extra_info else None,
            "data_source": data_source,
            "params": {"capital": params["capital"], "start": params["start"], "end": params["end"],
                       "commission": params["commission"], "slippage": params["slippage"], "price_limit": params["price_limit"]},
            "dataset_path": str(dataset_path.resolve()), "out_dir": str(out_dir.resolve()),
            "script_path": str(script_path.resolve()) if script_path else None,
            "script_sha256": script_info["sha256"] if script_info else None,
            "script_filename": script_info["filename"] if script_info else None,
            "timeout_sec": (float(os.environ.get("EQL_SCRIPT_TIMEOUT_SEC", SCRIPT_TIMEOUT_SEC)) if (kind == "script" or extra_info) else PRESET_TIMEOUT_SEC),
            "created_at": _now_iso(),
        }
        (job_dir / "job.json").write_text(json.dumps(job, ensure_ascii=False), encoding="utf-8")
        state = {
            "job_id": job_id, "run_id": run_id, "status": "queued", "kind": kind, "strategy_id": job["strategy_id"],
            "strategy_name": strategy_name, "strategy_version": strategy_version, "data_source": data_source,
            "kind_label": job.get("kind_label"),
            "extra_id": job.get("extra_id"), "extra_version": job.get("extra_version"),
            "params": job["params"], "progress": {"pct": 0.0, "day": 0, "total": 0, "date": ""},
            "error": None, "error_line": None, "error_file": None, "created_at": job["created_at"], "finished_at": None,
            "cancel_requested": False, "job_dir": str(job_dir), "script_sha256": job["script_sha256"],
            "engine_version": ENGINE_VERSION, "sdk_version": SDK_VERSION, "result": None,
        }
        with self._jobs_lock:
            self.jobs[job_id] = state
        self._queue.put(job_id)
        return self._public_job(state)

    def _public_job(self, st: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in st.items() if k not in ("job_dir", "cancel_requested")}

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        if not JOB_ID_RE.match(job_id):
            return None
        with self._jobs_lock:
            st = self.jobs.get(job_id)
            return self._public_job(st) if st else None

    def cancel_job(self, job_id: str) -> dict[str, Any] | None:
        if not JOB_ID_RE.match(job_id):
            return None
        with self._jobs_lock:
            st = self.jobs.get(job_id)
            if not st:
                return None
            st["cancel_requested"] = True
            if st["status"] == "queued":
                st["status"] = "cancelled"
                st["worker_pid"] = None
                st["finished_at"] = _now_iso()
                shutil.rmtree(st["job_dir"], ignore_errors=True)
                return self._public_job(st)
        return self._public_job(st)

    # ---------------- 队列 worker ----------------
    def _worker_loop(self) -> None:
        while not self._shutdown:
            try:
                job_id = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            with self._jobs_lock:
                st = self.jobs.get(job_id)
            if not st or st["status"] != "queued":
                continue
            try:
                self._execute_job(st)
            except Exception as exc:  # noqa: BLE001
                self._finish_failed(st, f"调度错误：{type(exc).__name__}: {exc}", None, None)
            finally:
                self._queue.task_done()

    def _finish_failed(self, st: dict[str, Any], error: str, line: int | None, file: str | None) -> None:
        with self._jobs_lock:
            st["status"] = "failed"
            st["error"] = error[:2000]
            st["error_line"] = line
            st["error_file"] = file
            st["worker_pid"] = None
            st["finished_at"] = _now_iso()
        shutil.rmtree(st["job_dir"], ignore_errors=True)

    def _execute_job(self, st: dict[str, Any]) -> None:
        job_dir = Path(st["job_dir"])
        job_json = job_dir / "job.json"
        if not job_json.exists():
            self._finish_failed(st, "任务文件缺失", None, None)
            return
        job = _json_load(job_json)
        with self._jobs_lock:
            if st.get("cancel_requested"):
                st["status"] = "cancelled"
                st["worker_pid"] = None
                st["finished_at"] = _now_iso()
                shutil.rmtree(job_dir, ignore_errors=True)
                return
            st["status"] = "running"
            st["started_at"] = _now_iso()
        # 冻结（PyInstaller onedir Sidecar）模式下以同一可执行文件 --worker-job 启动独立 worker 子进程；
        # 开发/venv 模式保持 python -m engine.worker。
        if getattr(sys, "frozen", False):
            cmd = [sys.executable, "--worker-job", str(job_json)]
        else:
            cmd = [sys.executable, "-m", "engine.worker", "--job", str(job_json)]
        proc: subprocess.Popen | None = None
        stdout_q: "queue.Queue[str | None]" = queue.Queue()
        err_buf: list[str] = []
        try:
            proc = subprocess.Popen(
                cmd, cwd=str(LAB_ROOT), stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                text=True, encoding="utf-8", errors="replace", bufsize=1, start_new_session=True, env=_clean_env(),
            )
            self._current_proc = proc
            with self._jobs_lock:
                st["worker_pid"] = proc.pid

            def read_out() -> None:
                try:
                    assert proc.stdout is not None
                    for line in proc.stdout:
                        stdout_q.put(line)
                finally:
                    stdout_q.put(None)

            def read_err() -> None:
                try:
                    assert proc.stderr is not None
                    for line in proc.stderr:
                        if len(err_buf) < 80:
                            err_buf.append(line[-400:])
                except Exception:  # noqa: BLE001
                    pass

            threading.Thread(target=read_out, daemon=True).start()
            threading.Thread(target=read_err, daemon=True).start()
            completed_payload: dict[str, Any] | None = None
            failed_payload: dict[str, Any] | None = None
            deadline = time.time() + float(job.get("timeout_sec") or 120)
            last_progress_emit = 0.0
            eof = False
            while not eof:
                with self._jobs_lock:
                    cancelled = bool(st.get("cancel_requested"))
                if cancelled:
                    _kill_tree(proc)
                    with self._jobs_lock:
                        st["status"] = "cancelled"
                        st["worker_pid"] = None
                        st["finished_at"] = _now_iso()
                    shutil.rmtree(job_dir, ignore_errors=True)
                    return
                if time.time() > deadline:
                    _kill_tree(proc)
                    self._finish_failed(st, f"任务超时（>{job.get('timeout_sec')} 秒），已终止子进程树", None, None)
                    return
                try:
                    line = stdout_q.get(timeout=0.1)
                except queue.Empty:
                    continue
                if line is None:
                    eof = True
                    break
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:  # noqa: BLE001
                    continue
                if msg.get("protocol") != "eql-ipc" or msg.get("job_id") != job["job_id"]:
                    continue
                typ = msg.get("type")
                payload = msg.get("payload") or {}
                if typ == "progress":
                    now = time.time()
                    if now - last_progress_emit >= 0.08 or float(payload.get("pct", 0)) >= 1.0:
                        last_progress_emit = now
                        with self._jobs_lock:
                            st["progress"] = {"pct": float(payload.get("pct", 0.0)), "day": int(payload.get("day", 0)), "total": int(payload.get("total", 0)), "date": str(payload.get("date", ""))}
                elif typ == "completed":
                    completed_payload = payload
                elif typ == "failed":
                    failed_payload = payload
            try:
                rc = proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                _kill_tree(proc)
                rc = -9
            if failed_payload is not None:
                self._finish_failed(st, str(failed_payload.get("error") or "策略执行失败"), failed_payload.get("line"), failed_payload.get("file"))
                return
            if rc != 0 or completed_payload is None:
                tail = "".join(err_buf)[-600:]
                self._finish_failed(st, f"worker 异常退出（code={rc}）{('：' + tail) if tail else ''}", None, None)
                return
            out_dir = Path(job["out_dir"])
            v = verify_run_dir_manifest(out_dir)
            if not v.get("ok"):
                self._finish_failed(st, f"结果清单校验失败：{v.get('reason') or v.get('bad')}", None, None)
                return
            final_dir = self.store.runs_root / job["run_id"]
            if final_dir.exists():
                self._finish_failed(st, "运行目录已存在（run_id 冲突）", None, None)
                return
            os.replace(out_dir, final_dir)
            summary = _json_load(final_dir / "summary.json")
            manifest = _json_load(final_dir / "manifest.json")
            run = summary.get("run", {})
            h = summary.get("headline", {})
            with self.store._lock, self.store._conn() as c:  # noqa: SLF001
                c.execute(
                    "INSERT OR REPLACE INTO runs(run_id,created_at,strategy_id,strategy_name,version,kind,data_source,data_version,status,final_equity,cagr,mdd,n_filled,n_closed,script_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (
                        job["run_id"], run.get("created_at") or _now_iso(), run.get("strategy_id"), run.get("strategy_name"),
                        run.get("strategy_version"), job.get("kind"), manifest.get("data", {}).get("source"),
                        manifest.get("data", {}).get("data_version"), "completed", h.get("final_equity"), h.get("cagr"),
                        h.get("mdd"), h.get("n_filled"), h.get("n_closed"), manifest.get("strategy", {}).get("script_sha256"),
                    ),
                )
            with self._jobs_lock:
                st["status"] = "completed"
                st["worker_pid"] = None
                st["progress"] = {"pct": 1.0, "day": st["progress"].get("total", 0), "total": st["progress"].get("total", 0), "date": job["params"]["end"]}
                st["finished_at"] = _now_iso()
                st["result"] = {
                    "run_id": job["run_id"], "final_equity": h.get("final_equity"), "cagr": h.get("cagr"), "mdd": h.get("mdd"),
                    "n_filled": h.get("n_filled"), "n_closed": h.get("n_closed"), "ledger_passed": summary.get("ledger", {}).get("passed"),
                    "elapsed_sec": manifest.get("elapsed_sec"),
                }
            shutil.rmtree(job_dir, ignore_errors=True)
        except Exception as exc:  # noqa: BLE001
            if proc is not None and proc.poll() is None:
                _kill_tree(proc)
            self._finish_failed(st, f"任务异常：{type(exc).__name__}: {exc}", None, None)
        finally:
            self._current_proc = None

    # ---------------- 数据接口 ----------------
    def update_public_data(self, codes: list[str] | None = None, preset_id: str | None = None) -> dict[str, Any]:
        if preset_id and preset_id in PRESET_UNIVERSES:
            codes = PRESET_UNIVERSES[preset_id]
        if codes is not None:
            codes = [c for c in codes if isinstance(c, str) and CODE_RE.match(c)]
        return self.store.update_public(codes)

    def data_status(self) -> dict[str, Any]:
        return self.store.data_status()

    def catalog(self) -> dict[str, Any]:
        status = self.store.data_status()
        presets = []
        for p in PRESET_META:
            codes = p["universe"]
            presets.append({
                **{k: p[k] for k in ("id", "name", "version", "short", "desc", "warmup", "cadence", "color", "group")},
                "universe": codes,
                "universe_names": {c: ETF_META.get(c, {}).get("name", c) for c in codes},
            })
        return {
            "app": {"name": "ETF Quant Lab", "version": "0.1.0", "desktop_version": ENGINE_VERSION, "sdk_version": SDK_VERSION},
            "presets": presets, "data_status": status,
            "defaults": {"capital": 200000, "start": "2022-01-04", "end": status["synthetic"]["end"], "slippage_bp": 10, "commission": 0.30},
            "sources": [
                {"id": "synthetic", "label": "内置合成离线示例行情（断网可用，非真实行情）"},
                {"id": "public", "label": "公开 ETF 日线缓存（东方财富主源 + 新浪备源）"},
                {"id": "csv", "label": "离线导入 CSV / Parquet 行情"},
            ],
            "template": {"filename": "etf_quant_sdk_v1_template.py", "sdk_version": SDK_VERSION},
            "runs": self.list_runs(limit=30),
            "logs": self.store.recent_logs(limit=20),
            **edition_features.catalog_extra(self),
        }

    def list_runs(self, limit: int = 100) -> list[dict[str, Any]]:
        with self.store._conn() as c:  # noqa: SLF001
            rows = c.execute("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            if not (self.store.runs_root / d["run_id"] / "summary.json").exists():
                continue
            try:
                d["kind_label"] = edition_features.run_kind_label(str(d.get("kind") or ""), d.get("version"), d.get("script_sha256"))
            except Exception:  # noqa: BLE001
                d["kind_label"] = None
            out.append(d)
        return out

    def _run_order(self) -> list[str]:
        with self.store._conn() as c:  # noqa: SLF001
            rows = c.execute("SELECT run_id FROM runs ORDER BY created_at DESC").fetchall()
        return [r["run_id"] for r in rows if (self.store.runs_root / r["run_id"] / "summary.json").exists()]

    def _latest_summaries(self) -> list[tuple[str, dict[str, Any]]]:
        out = []
        for rid in self._run_order():
            try:
                out.append((rid, _json_load(self.store.runs_root / rid / "summary.json")))
            except Exception:  # noqa: BLE001
                continue
        return out

    # ---------------- 兼容 /api 接口 ----------------
    def build_meta(self) -> dict[str, Any]:
        summaries = self._latest_summaries()
        runs: list[dict[str, Any]] = []
        ledger_list: list[dict[str, Any]] = []
        for rid, s in summaries:
            run = dict(s.get("run", {}))
            run.setdefault("headline", s.get("headline"))
            run.setdefault("target", s.get("target"))
            # 确保扁平字段存在（Shell/Overview/Versions 读取）
            for k in ("final_equity", "total_return", "cagr", "mdd", "sharpe", "win_rate", "avg_position", "calmar"):
                if k not in run and s.get("headline"):
                    run[k] = s["headline"].get(k)
            runs.append(run)
            L = s.get("ledger", {})
            ledger_list.append({
                "run_id": rid, "engine": run.get("engine_label", ""), "engine_label": run.get("engine_label", ""),
                "window": run.get("window", ""), "window_label": run.get("window_label", ""),
                "passed": bool(L.get("passed")), "rows_checked": int(L.get("rows_checked") or 0),
                "max_eq_err": float(L.get("max_eq_err") or 0.0), "max_cash_err": float(L.get("max_cash_err") or 0.0),
                "max_rec_err": float(L.get("max_rec_err") or 0.0), "share_mismatch_days": int(L.get("share_mismatch_days") or 0),
                "first_bad": L.get("first_bad"), "commission_rule_ok": bool(L.get("commission_rule_ok")),
                "commission_violations": int(L.get("commission_violations") or 0), "lot_violations": int(L.get("lot_violations") or 0),
                "price_rule_violations": int(L.get("price_rule_violations") or 0),
                "missing_price_event_count": int(L.get("missing_price_event_count") or 0),
                "metric_recompute": L.get("metric_recompute"),
                "dual_engine": L.get("dual_engine") or {"status": "待核", "label": "桌面版：单引擎独立账本已核验", "note": ""},
            })
        st = self.store.data_status()
        all_pass = bool(ledger_list) and all(x["passed"] for x in ledger_list)
        market = {
            "label": "桌面版行情：内置合成示例 / 公开缓存（双源校验）/ 离线导入 CSV；非冻结研究行情",
            "dual_source_passed": False, "overlap_security_days": 0, "overlap_consistent_security_days": 0, "overlap_conflicts": 0,
            "patched_security_days": 0, "patched_pending": 0, "known_defects": 0,
        }
        audit = {
            "ledger": ledger_list, "market": market,
            "recompute": {"label": "桌面版：独立引擎由逐日结果直接计算指标（不适用 Pandas/DuckDB 复算）", "status": "—"},
            "dual_engine": {"status": "待核", "label": "桌面版：单引擎独立账本已核验，未接入第二引擎", "note": "独立账本由成交流水与原始行情重算；双引擎逐单对账待后续版本。"},
            "intraday": {"files": 0, "available": 0, "tf_30m_available": 0, "tf_5m_available": 0, "note": "桌面版未接入分钟行情；选择 30m/5m 时将明确提示缺数据，不伪造分钟线。"},
        }
        strategies = [
            {"id": p["id"], "name": f"{p['name']}（桌面统一口径）", "version": p["version"], "status": "桌面统一口径 · 可一键回测",
             "execution": p["cadence"], "summary": p["desc"], "decision": "桌面版独立实现，非原版复现；与冻结研究审计结论分离"}
            for p in PRESET_META
        ]
        meta: dict[str, Any] = {
            "app": {
                "name": "ETF Quant Lab", "version": "0.2.0-desktop", "build_mode": "desktop", "data_mode": "desktop_cache",
                "edition": EDITION,
                "generated_at": _now_iso(), "api_base": "", "title": "ETF Quant Lab · 本机桌面直跑版",
                "subtitle": f"本机独立引擎 · 内置 {len(PRESET_META)} 套预置策略 + 可信 .py 策略 · 仅本机通信",
            },
            "targets": {"cagr": 0.3, "mdd": 0.2, "calmar": 1.5},
            "cost_model": {"commission_per_fill": 0.30, "slippage_one_way": 0.001, "cash_rate": 0.0},
            "conventions": {
                "execution": "T 日收盘意图 → 次日开盘原价撮合；不预支同开盘卖款；买入 100 份整手",
                "cost": "佣金 0.30 元/笔；滑点单边默认 10bp（可选 20bp）；有效价仅展示",
                "caliber": "桌面统一口径；用户脚本结果标注未独立验证",
            },
            "strategies": strategies, "runs": runs,
            "verification_summary": {"market": market, "ledger": ledger_list, "dual_engine": audit["dual_engine"]},
            "summary_windows": [],
            "notices": [
                "本机桌面版：全部计算在本机独立引擎中完成（桌面引擎不监听任何网络端口，仅使用本机标准输入输出通信）；不连接券商、无实盘操作。",
                "内置合成示例行情为程序生成的非真实行情；公开行情来自免费公开源，首次使用需手动拉取；不构成投资建议。",
                "内置预设标注“桌面统一口径”，不替代冻结研究审计结论；外部 .py 脚本由用户确认信任后运行，标注“用户脚本，未独立验证”。",
            ],
            "data_sources": [
                {"name": "内置合成离线示例行情", "path": "desktop://data/synthetic"},
                {"name": "公开缓存行情（东方财富/新浪）", "path": "desktop://data/public"},
                {"name": "离线导入 CSV/Parquet", "path": "desktop://data/csv"},
            ],
            "run_count": len(runs), "audit": audit,
            "etf_codes": list(ALL_CODES),
            "etf_names": {c: ETF_META[c]["name"] for c in ALL_CODES},
            "etf_groups": {c: ETF_META[c]["group"] for c in ALL_CODES},
            "desktop": {"data_status": st, "all_ledger_passed": all_pass, "engine_version": ENGINE_VERSION, "sdk_version": SDK_VERSION},
        }
        # CSV/自定义代码补充名称
        for code in st.get("csv", {}).get("codes", []):
            if code not in meta["etf_names"]:
                cm = self.store.code_meta(code)
                meta["etf_names"][code] = cm.get("name", code)
                meta["etf_groups"][code] = cm.get("group", "导入")
                if code not in meta["etf_codes"]:
                    meta["etf_codes"].append(code)
        return meta

    def build_verification(self) -> dict[str, Any]:
        st = self.store.data_status()
        etf_checks = []
        for code in st["public"]["items"]:
            cm = self.store.code_meta(code["code"])
            etf_checks.append({
                "code": code["code"], "name": cm["name"], "group": cm["group"], "is_qdii": bool(cm.get("is_qdii")), "is_t0": bool(cm.get("is_t0")),
                "source_file": "desktop://public/em+sina", "orig_start": "—", "orig_end": code.get("latest") or "—", "orig_days": code.get("em_rows", 0),
                "merged_start": "—", "merged_end": code.get("latest") or "—", "merged_days": max(code.get("em_rows", 0), code.get("sina_rows", 0)),
                "patch_added_days": [], "duplicates": 0, "missing_count": 0, "missing_days": [], "ohlc_violations": 0,
                "nonpositive_prices": 0, "zero_volume_days": 0, "amount_coverage": 0.0, "volume_coverage": 0.0,
                "field_coverage": {"open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 1.0, "amount": 1.0},
                "amount_volume_unit_status": "已统一（成交量份额；成交额元）", "amount_volume_ratio_median": None,
                "extreme_moves": [], "extreme_moves_count": 0, "splits": 0, "dividends": 0,
                "adj_check": {"hfq_file": None, "jump_days_gt_0_1pct": None, "status": code.get("status_label", "待校验")},
                "qdii": None, "status": code.get("status_label", "待校验"),
            })
        return {
            "generated_at": _now_iso(),
            "summary": {
                "n_etfs": len(etf_checks), "n_patch_files": 0, "overlap_security_days": 0, "overlap_consistent_security_days": 0,
                "overlap_conflicts": 0, "patched_security_days": 0, "patched_pending_verification": 0, "dual_source_passed": False,
                "dual_source_label": "桌面版独立数据缓存：合成示例 / 公开源（按券日 OHLC 0.001 元比对）/ CSV 导入；与本地研究冻结核验分离",
                "calendar_start": st["synthetic"].get("start") or "", "calendar_end": st["synthetic"].get("end") or "",
                "calendar_days": st["synthetic"].get("rows", 0) // max(1, st["synthetic"].get("codes", 1)), "tolerance": 0.001,
                "fields_compared": ["open", "high", "low", "close"],
            },
            "patch_checks": [], "etf_checks": etf_checks, "known_defects": [], "indicator_diffs": [],
            "sources": [
                {"name": "内置合成离线示例行情", "path": "desktop://data/synthetic", "independence": "程序生成非真实行情"},
                {"name": "东方财富 ETF 日线（push2his kline JSON 不复权；同 AKShare fund_etf_hist_em 源）", "path": "desktop://data/public/em", "independence": "公开免费数据源（主源，轻量 requests 直连）"},
                {"name": "新浪 ETF 日线（KLineData JSON 不复权；同 AKShare fund_etf_hist_sina 源）", "path": "desktop://data/public/sina", "independence": "公开免费数据源（备源，轻量 requests 直连；底层来源可能相同）"},
                {"name": "离线导入 CSV/Parquet", "path": "desktop://data/csv", "independence": "用户提供（需自行确认来源与口径）"},
            ],
        }

    def build_intraday_verification(self) -> dict[str, Any]:
        return {
            "generated_at": _now_iso(),
            "summary": {"files": 0, "available": 0, "tf_30m_available": 0, "tf_5m_available": 0,
                        "note": "桌面版未接入分钟行情：30m/5m 明确提示缺数据，不使用日线模拟分钟线，不伪造分钟成交时刻。"},
            "items": [], "not_available": [{"code": "*", "note": "桌面直跑版仅接入日线行情；分钟数据留待后续版本接入。"}],
        }

    def build_comparison(self) -> dict[str, Any]:
        summaries = self._latest_summaries()
        latest_by_key: dict[str, tuple[str, dict[str, Any]]] = {}
        for rid, s in summaries:
            run = s.get("run", {})
            sk = str(run.get("strategy_kind", "preset"))
            if sk in ("preset", "user_script"):
                key = f"{sk}:{run.get('strategy_id', 'X')}"
            else:
                key = f"{sk}:{run.get('strategy_id', 'X')}@{run.get('strategy_version', '')}"
            if key not in latest_by_key:
                latest_by_key[key] = (rid, s)
        palette = ["#2dd4a7", "#ff9d6b", "#6f9cf5", "#a78bfa", "#f08c5a", "#5fb3ff", "#c084fc", "#e0a93b"]
        series: list[dict[str, Any]] = []
        rets: dict[str, dict[str, float]] = {}
        for rid, s in sorted(latest_by_key.values(), key=lambda x: x[1].get("run", {}).get("created_at", "")):
            run = s.get("run", {})
            h = s.get("headline", {})
            daily = _json_load(self.store.runs_root / rid / "daily.json")
            sid = run.get("strategy_id", "USER")
            sk = str(run.get("strategy_kind", "preset"))
            pm = PRESET_BY_ID.get(sid) if sk == "preset" else None
            if pm:
                short = f"{sid} {pm['short'].split(' ', 1)[-1]}" if " " in pm["short"] else pm["short"]
                color = pm["color"]; group = sid; caliber = "桌面统一口径"
            elif sk == "user_script":
                short = "用户脚本"; color = "#2dd4a7"; group = "USER"; caliber = "用户脚本，未独立验证"
            else:
                short = f"{run.get('strategy_name', sid)} {run.get('strategy_version', '')}".strip()
                color = palette[int(hashlib.sha1(f"{sid}@{run.get('strategy_version', '')}".encode()).hexdigest()[:8], 16) % len(palette)]
                group = sid; caliber = str(run.get("audit_status") or "受管策略")
            daily_nav = [{"d": r["d"], "nav": float(r["nav"]), "dd": float(r["dd"])} for r in daily]
            series.append({
                "id": rid, "name": f"{run.get('strategy_name', sid)} · {rid[-6:]}", "short": short, "series": group,
                "version": run.get("strategy_version", ""), "caliber": caliber, "color": color, "group": group,
                "cost": f"{float(run.get('cost_model', {}).get('commission_per_fill', 0.3)):.2f} 元/笔 + {float(run.get('cost_model', {}).get('slippage_one_way', 0.001)) * 10000:.0f}bp",
                "data": s.get("data_source", {}).get("label", "桌面缓存"), "status": run.get("audit_status", caliber), "run_id": rid,
                "source_file": f"desktop://runs/{rid}", "sha256": run.get("input_hash", ""),
                "start": run.get("start"), "end": run.get("end"), "capital": float(run.get("capital", 200000)), "n_days": int(run.get("n_days", len(daily))),
                "daily": daily_nav,
                "metrics": {
                    "final_equity": h.get("final_equity"), "total_return": h.get("total_return"), "cagr": h.get("cagr"),
                    "mdd": h.get("mdd"), "sharpe": h.get("sharpe"), "sortino": h.get("sortino"), "calmar": h.get("calmar"),
                    "vol": h.get("vol"), "win_rate": h.get("win_rate"), "avg_position": h.get("avg_position"), "n_filled": h.get("n_filled"),
                },
            })
            # 日收益
            rr: dict[str, float] = {}
            prev: float | None = None
            for r in daily:
                nav = float(r["nav"])
                if prev is not None and prev > 0:
                    rr[r["d"]] = nav / prev - 1.0
                prev = nav
            rets[rid] = rr
        # 相关系数矩阵（按日收益日期交集）
        ids = [x["id"] for x in series]
        matrix: list[list[float | None]] = []
        n_days = 0
        if len(ids) >= 2:
            common = set.intersection(*[set(rets[i].keys()) for i in ids]) if ids else set()
            common_sorted = sorted(common)
            n_days = len(common_sorted)
            for a in ids:
                row: list[float | None] = []
                for b in ids:
                    if a == b:
                        row.append(1.0)
                        continue
                    if n_days < 2:
                        row.append(None)
                        continue
                    xa = [rets[a][d] for d in common_sorted]; xb = [rets[b][d] for d in common_sorted]
                    ma = sum(xa) / n_days; mb = sum(xb) / n_days
                    num = sum((u - ma) * (v - mb) for u, v in zip(xa, xb))
                    da = math.sqrt(sum((u - ma) ** 2 for u in xa)); db = math.sqrt(sum((v - mb) ** 2 for v in xb))
                    row.append(round(num / (da * db), 4) if da > 0 and db > 0 else None)
                matrix.append(row)
        else:
            matrix = [[1.0]] if ids else []
        if series:
            start = min(x["start"] for x in series if x["start"])
            end = max(x["end"] for x in series if x["end"])
            capital = series[0]["capital"]
        else:
            start = end = ""
            capital = 200000
        return {
            "generated_at": _now_iso(), "window": {"start": start, "end": end, "capital": capital},
            "series": series,
            "correlation": {"ids": ids, "names": {x["id"]: x["short"] for x in series}, "matrix": matrix, "n_days": n_days} if series else None,
            "summary_only": [],
            "notes": [
                "桌面版本机运行之间对比：每套策略/脚本取最新一次完成运行；不同日期区间或不同本金可能不可直接比较。",
                "预设标注“桌面统一口径”，用户脚本标注“用户脚本，未独立验证”；桌面统一口径不等于原版复现。",
                "相关系数按日收益日期交集计算；样本不足时显示缺数据。",
            ],
        }

    def build_divergence(self) -> dict[str, Any]:
        return {}

    def get_run_part(self, run_id: str, part: str) -> Any:
        if not RUN_ID_RE.match(run_id) or part not in ("summary", "daily", "orders", "closed", "rounds"):
            return None
        p = self.store.runs_root / run_id / f"{part}.json"
        if not p.exists():
            return None
        return _json_load(p)

    def get_manifest(self, run_id: str) -> dict[str, Any] | None:
        if not RUN_ID_RE.match(run_id):
            return None
        p = self.store.runs_root / run_id / "manifest.json"
        return _json_load(p) if p.exists() else None

    def get_bars(self, code: str, run_id: str | None = None) -> dict[str, Any] | None:
        if not re.match(r"^\d{6}$", code):
            return None
        if run_id:
            if not RUN_ID_RE.match(run_id):
                return None
            p = self.store.runs_root / run_id / "bars" / f"{code}.json"
            if p.exists():
                return _json_load(p)
        # 回退：从最新运行的快照读取；没有运行则从合成示例缓存构建
        for rid in self._run_order():
            p = self.store.runs_root / rid / "bars" / f"{code}.json"
            if p.exists():
                return _json_load(p)
        try:
            from .market_data import MarketData as _MD  # noqa: F401
            self.store.ensure_synthetic()
            rows = self.store.load_source_bars("synthetic", code)
            if not rows:
                return None
            md = MarketData(codes=[code], meta={code: self.store.code_meta(code)}, raw={code: rows}, events={code: self.store.load_events("synthetic", code)}, source="synthetic", source_label="内置合成离线示例行情（非真实行情）", quality="synthetic")
            return md.barfile_json(code)
        except Exception:  # noqa: BLE001
            return None

    def template_text(self) -> str:
        return PY_TEMPLATE

    def shutdown(self) -> None:
        self._shutdown = True
        proc = self._current_proc
        if proc is not None and proc.poll() is None:
            _kill_tree(proc)
        with self._jobs_lock:
            for st in self.jobs.values():
                if st["status"] in ("queued", "running"):
                    st["cancel_requested"] = True
