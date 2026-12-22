"""Desktop build edition marker: public | friends (default friends; public stage bakes public)."""
from __future__ import annotations

_DEFAULT_EDITION = "public"
EDITION: str = _DEFAULT_EDITION
IS_PUBLIC: bool = EDITION == "public"
IS_FRIENDS: bool = EDITION == "friends"
