"""Public web access, independent of browser credentials and process networking."""
from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING
from urllib.parse import unquote

from eidos_runtime.domain.web_search import WebAccessSettings
from eidos_runtime.persistence.web_search import WebSearchRepository
from eidos_runtime.sandbox.sensitive import default_scanner

if TYPE_CHECKING:
    import httpx2 as httpx
    from eidos_runtime.db.storage import SessionStore


def web_access(store: SessionStore, run_id: str) -> WebAccessSettings | None:
    """None preserves the old policy for runs without a desktop grant."""
    current = WebSearchRepository(store.database).read().web_access
    if not current.automatic:
        return current
    policy = json.loads(store.read_run_resolution_snapshot(run_id).sandbox_policy_json)
    if "webAccess" not in policy:
        return None
    frozen = WebAccessSettings.model_validate(policy["webAccess"])
    if frozen.revision != current.revision:
        # Turning access back on must not broaden an existing task.
        return current.model_copy(update={"automatic": False})
    return frozen


def ordinary_page(url: httpx.URL) -> bool:
    # Public origin validation and DNS pinning still run in the fetch adapter.
    # Keep signed links and action URLs outside the reusable host permission.
    if any(key.lower() not in {"page", "lang", "locale", "hl", "id", "v"} for key in url.params):
        return False
    return not action_page(url)


def action_page(url: httpx.URL) -> bool:
    """A link that may act for the user or carry a secret. Only the user can open it."""
    decoded = unquote(str(url))
    if re.search(
        r"(?i)(?:^|[/_.?&=-])(?:unsubscribe|logout|delete|remove|confirm|verify|activate|reset|"
        r"approve|redeem|oauth|token|checkout|payment|upload)(?:$|[/_.?&=-])",
        decoded,
    ):
        return True
    scanned = default_scanner().scan_text(decoded)
    return scanned.text != decoded or bool(scanned.audited_rule_ids)
