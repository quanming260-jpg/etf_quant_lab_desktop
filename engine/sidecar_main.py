"""ETF Quant Lab 桌面版固定 Sidecar 引擎入口（PyInstaller onedir；不监听任何本机 HTTP 端口）。

协议：stdin/stdout UTF-8 NDJSON（protocol=eql-ipc, version=1）。
请求：{"protocol":"eql-ipc","version":1,"id":<int>,"command":"<name>","payload":{...}}
响应：{"protocol":"eql-ipc","version":1,"id":<int>,"type":"result"|"error","payload":{...}}
任务事件（无 id）：{"protocol":"eql-ipc","version":1,"type":"event","event":"job","payload":{...job...}}

支持命令：hello / meta / list_runs / get_run / get_bars / market_status / market_refresh / market_import /
stage_script / start_run / cancel_run / job_status / export_csv / export_template / shutdown。

持久化数据根目录由 --data-dir 指定（Tauri 桌面态指向 appLocalDataDir；彻底脱离项目开发目录）。
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import signal
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Any

LAB_ROOT = Path(__file__).resolve().parent.parent
if str(LAB_ROOT) not in sys.path:
    sys.path.insert(0, str(LAB_ROOT))

from engine import ENGINE_VERSION, SDK_VERSION  # noqa: E402
from engine import edition_features  # noqa: E402
from engine.desktop_service import DesktopService  # noqa: E402
from engine.edition import EDITION  # noqa: E402
from engine.market_store import DataUnavailableError, get_cache_dir  # noqa: E402
from engine.presets import PRESET_BY_ID, PY_TEMPLATE  # noqa: E402

PROTOCOL = "eql-ipc"
IPC_VERSION = 1


def _configure_bundled_ca() -> str | None:
    """进程启动最早期：显式把 SSL 证书路径指向随包 certifi（防 macOS .app 从 Finder 启动找不到 CA）。"""
    try:
        import certifi
        ca = certifi.where()
    except Exception:  # noqa: BLE001
        return None
    try:
        if ca and os.path.isfile(ca):
            os.environ["SSL_CERT_FILE"] = ca
            os.environ["REQUESTS_CA_BUNDLE"] = ca
            return ca
    except Exception:  # noqa: BLE001
        pass
    return None


def _csv_cell(v: Any) -> str:
    s = "" if v is None else str(v)
    if s[:1] in ("=", "+", "-", "@", "\t", "\r"):
        s = "'" + s
    if any(c in s for c in (",", '"', "\n", "\r")):
        s = '"' + s.replace('"', '""') + '"'
    return s


class Sidecar:
    def __init__(self, data_dir: Path) -> None:
        # 保护协议输出：引擎/第三方库的任何 print 重定向到 stderr，不污染 stdout NDJSON
        self._proto_out = sys.stdout
        sys.stdout = sys.stderr
        self._out_lock = threading.Lock()
        self._stop = threading.Event()
        self.data_dir = data_dir
        self.svc = DesktopService(data_dir)
        self._last_emit: dict[str, str] = {}
        self._terminal_emitted: set[str] = set()
        self._events_thread = threading.Thread(target=self._event_loop, name="eql-sidecar-events", daemon=True)
        self._events_thread.start()

    # ---------- 输出 ----------
    def send(self, obj: dict[str, Any]) -> None:
        line = json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"
        with self._out_lock:
            try:
                self._proto_out.write(line)
                self._proto_out.flush()
            except Exception:  # noqa: BLE001
                pass

    def reply(self, req_id: Any, payload: Any, typ: str = "result") -> None:
        self.send({"protocol": PROTOCOL, "version": IPC_VERSION, "id": req_id, "type": typ, "payload": payload})

    def reply_error(self, req_id: Any, message: str, code: str = "error") -> None:
        self.send({"protocol": PROTOCOL, "version": IPC_VERSION, "id": req_id, "type": "error", "payload": {"error": message, "code": code}})

    def emit_event(self, event: str, payload: Any) -> None:
        self.send({"protocol": PROTOCOL, "version": IPC_VERSION, "type": "event", "event": event, "payload": payload})

    # ---------- 任务事件 ----------
    def _event_loop(self) -> None:
        while not self._stop.is_set():
            try:
                with self.svc._jobs_lock:  # noqa: SLF001
                    snapshot = [(st["job_id"], self.svc._public_job(st)) for st in self.svc.jobs.values()]  # noqa: SLF001
                for jid, st in snapshot:
                    if jid in self._terminal_emitted:
                        continue
                    pr = st.get("progress") or {}
                    sig = f"{st.get('status')}|{pr.get('day')}|{pr.get('total')}|{round(float(pr.get('pct') or 0), 4)}|{st.get('finished_at')}"
                    if self._last_emit.get(jid) != sig:
                        self._last_emit[jid] = sig
                        self.emit_event("job", st)
                    if st.get("status") in ("completed", "failed", "cancelled"):
                        self._terminal_emitted.add(jid)
            except Exception:  # noqa: BLE001
                pass
            self._stop.wait(0.08)

    # ---------- 命令处理 ----------
    def handle(self, cmd: str, payload: dict[str, Any]) -> tuple[Any, str | None, str]:
        """返回 (payload, error, error_code)。"""
        svc = self.svc
        if cmd == "hello":
            return {
                "protocol": PROTOCOL, "version": IPC_VERSION, "engine_version": ENGINE_VERSION, "sdk_version": SDK_VERSION,
                "pid": os.getpid(), "data_dir": str(self.data_dir), "http_ports": [],
                "edition": EDITION,
            }, None, ""
        if cmd == "meta":
            return {
                "meta": svc.build_meta(), "verification": svc.build_verification(),
                "intraday_verification": svc.build_intraday_verification(),
                "comparison": svc.build_comparison(), "divergence": svc.build_divergence(),
            }, None, ""
        if cmd == "list_runs":
            limit = int(payload.get("limit") or 100)
            return {"runs": svc.list_runs(limit=max(1, min(200, limit)))}, None, ""
        if cmd == "catalog":
            cat = svc.catalog()
            cat.update(edition_features.catalog_extra(svc))
            return cat, None, ""
        if cmd == "get_run":
            run_id = str(payload.get("run_id") or "")
            part = payload.get("part")
            if part is not None:
                data = svc.get_run_part(run_id, str(part))
                if data is None:
                    return None, "未知运行或数据段", "not_found"
                return {"part": str(part), "data": data}, None, ""
            bundle: dict[str, Any] = {}
            for p in ("summary", "daily", "orders", "closed", "rounds"):
                data = svc.get_run_part(run_id, p)
                if data is None:
                    return None, "未知运行或数据段", "not_found"
                bundle[p] = data
            return bundle, None, ""
        if cmd == "get_bars":
            code = str(payload.get("code") or "")
            run_id = payload.get("run_id")
            data = svc.get_bars(code, str(run_id) if run_id else None)
            if data is None:
                return None, "无该标的行情", "not_found"
            return data, None, ""
        if cmd == "market_status":
            return svc.data_status(), None, ""
        if cmd == "market_refresh":
            preset_id = payload.get("preset_id")
            codes = payload.get("codes")
            if preset_id is not None and str(preset_id) not in PRESET_BY_ID:
                return None, "未知预设策略", "bad_request"
            if codes is not None and not isinstance(codes, list):
                return None, "codes 必须为数组", "bad_request"
            return svc.update_public_data(codes=codes, preset_id=str(preset_id) if preset_id else None), None, ""
        if cmd == "market_import":
            try:
                raw = base64.b64decode(str(payload.get("content_b64") or ""), validate=True)
            except Exception:  # noqa: BLE001
                return None, "content_b64 解码失败", "bad_request"
            try:
                res = svc.store.import_market_file(raw, str(payload.get("filename") or "upload.csv"), code_hint=payload.get("code"))
                return res, None, ""
            except DataUnavailableError as exc:
                return None, str(exc), exc.code
            except ValueError as exc:
                return None, str(exc), "bad_request"
        if cmd == "stage_script":
            try:
                raw = base64.b64decode(str(payload.get("content_b64") or ""), validate=True)
            except Exception:  # noqa: BLE001
                return None, "content_b64 解码失败", "bad_request"
            try:
                return svc.stage_script(raw, str(payload.get("filename") or "user_strategy.py")), None, ""
            except ValueError as exc:
                return None, str(exc), "bad_request"
        if cmd == "start_run":
            try:
                job = svc.create_job(payload if isinstance(payload, dict) else {})
                return job, None, ""
            except PermissionError as exc:
                return None, str(exc), "hash_mismatch"
            except DataUnavailableError as exc:
                return None, str(exc), exc.code
            except ValueError as exc:
                return None, str(exc), "bad_request"
        if cmd == "cancel_run":
            st = svc.cancel_job(str(payload.get("job_id") or ""))
            if st is None:
                return None, "未知任务", "not_found"
            return st, None, ""
        if cmd == "job_status":
            st = svc.get_job(str(payload.get("job_id") or ""))
            if st is None:
                return None, "未知任务", "not_found"
            return st, None, ""
        if cmd == "export_csv":
            run_id = str(payload.get("run_id") or "")
            orders = svc.get_run_part(run_id, "orders")
            if orders is None:
                return None, "未知运行", "not_found"
            cols = ["seq", "sig_date", "exec_date", "code", "name", "side", "action", "kind", "shares", "filled", "reason_label", "open_px", "exec_px", "notional", "comm", "slip_cost", "pre_shares", "post_shares"]
            lines = [",".join(cols)]
            for o in orders:
                lines.append(",".join(_csv_cell(o.get(k)) for k in cols))
            return {"filename": f"etf_quant_trades_{run_id}.csv", "content": "\n".join(lines) + "\n", "rows": len(orders)}, None, ""
        if cmd == "export_template":
            return {"filename": "etf_quant_sdk_v1_template.py", "content": PY_TEMPLATE}, None, ""
        if cmd == "shutdown":
            return {"ok": True}, None, ""
        res, err, code, handled = edition_features.handle_extra(svc, cmd, payload)
        if handled:
            return res, err, code
        return None, f"未知命令：{cmd}", "unknown_command"

    def shutdown(self) -> None:
        self._stop.set()
        try:
            with self.svc._jobs_lock:  # noqa: SLF001
                for jid, st in self.svc.jobs.items():
                    if st.get("status") in ("queued", "running"):
                        try:
                            self.svc.cancel_job(jid)
                        except Exception:  # noqa: BLE001
                            pass
            self.svc.shutdown()
        except Exception:  # noqa: BLE001
            pass

    def serve(self) -> int:
        stream = sys.stdin
        while True:
            try:
                line = stream.readline()
            except Exception:  # noqa: BLE001
                break
            if not line:
                break  # 父进程关闭 stdin：退出并清理所有子进程
            line = line.strip()
            if not line:
                continue
            req_id: Any = None
            try:
                try:
                    req = json.loads(line)
                except Exception:  # noqa: BLE001
                    self.reply_error(None, "请求不是合法 JSON", "bad_json")
                    continue
                if not isinstance(req, dict) or req.get("protocol") != PROTOCOL or req.get("version") != IPC_VERSION:
                    self.reply_error(req.get("id") if isinstance(req, dict) else None, "协议或版本不匹配（需 protocol=eql-ipc, version=1）", "bad_protocol")
                    continue
                req_id = req.get("id")
                cmd = str(req.get("command") or "")
                payload = req.get("payload")
                if payload is None:
                    payload = {}
                if not isinstance(payload, dict):
                    self.reply_error(req_id, "payload 必须为对象", "bad_request")
                    continue
                res, err, code = self.handle(cmd, payload)
                if err is not None:
                    self.reply_error(req_id, err, code or "error")
                else:
                    self.reply(req_id, res)
                if cmd == "shutdown":
                    break
            except Exception as exc:  # noqa: BLE001
                tb = traceback.format_exc(limit=6)
                sys.stderr.write(tb)
                self.reply_error(req_id, f"{type(exc).__name__}: {exc}", "internal_error")
        self.shutdown()
        return 0


def main() -> int:
    # 必须在任何网络请求/第三方库加载前配置随包 CA 证书路径
    _configure_bundled_ca()
    # 冻结（PyInstaller）模式下 worker 通过同一 Sidecar 可执行文件以独立子进程方式启动：
    # etf-sidecar --worker-job <job.json>  →  复用 engine.worker（stdout 保持 NDJSON 协议输出）
    if "--worker-job" in sys.argv:
        idx = sys.argv.index("--worker-job")
        job_path = sys.argv[idx + 1] if idx + 1 < len(sys.argv) else ""
        from engine.worker import main as worker_main

        sys.argv = ["etf-sidecar-worker", "--job", job_path]
        return int(worker_main())
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default=None, help="持久化数据根目录（桌面态由 Tauri appLocalDataDir 传入）")
    args = ap.parse_args()
    data_dir = Path(args.data_dir).expanduser().resolve() if args.data_dir else get_cache_dir()
    data_dir.mkdir(parents=True, exist_ok=True)
    side = Sidecar(data_dir)

    def _on_signal(signum, frame):  # noqa: ANN001, ARG001
        side.shutdown()
        os._exit(0)

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _on_signal)
        except Exception:  # noqa: BLE001
            pass
    try:
        return side.serve()
    finally:
        side.shutdown()


if __name__ == "__main__":
    sys.exit(main())
