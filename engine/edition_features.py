"""Public edition capability hooks: no optional extensions are compiled in."""

from __future__ import annotations

from typing import Any

from .edition import EDITION


def catalog_extra(svc: Any) -> dict[str, Any]:
    _ = svc
    return {"edition": EDITION, "features": []}


def handle_extra(svc: Any, cmd: str, payload: dict[str, Any]):
    _ = (svc, cmd, payload)
    return None, None, "", False


def extra_kind_info(kind: str, payload: dict[str, Any], store: Any) -> dict[str, Any] | None:
    _ = (kind, payload, store)
    return None


def extra_run_meta(job: dict[str, Any]) -> dict[str, Any] | None:
    _ = job
    return None


def run_kind_label(kind: str, version: str | None, sha256: str | None) -> str | None:
    _ = (kind, version, sha256)
    return None
