"""Public web access, independent of browser credentials and process networking."""
from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING
from urllib.parse import unquote, urlsplit

from eidos_runtime.domain.web_search import WebAccessSettings
from eidos_runtime.persistence.web_search import WebSearchRepository
from eidos_runtime.sandbox.sensitive import default_scanner

if TYPE_CHECKING:
    import httpx2 as httpx
    from eidos_runtime.db.storage import SessionStore


def web_access(store: SessionStore, run_id: str) -> WebAccessSettings | None:
    """None preserves the old policy for runs without a desktop grant."""
    policy = json.loads(store.read_run_resolution_snapshot(run_id).sandbox_policy_json)
    if "webAccess" not in policy:
        return None
    current = WebSearchRepository(store.database).read().web_access
    if not current.automatic:
        return current
    frozen = WebAccessSettings.model_validate(policy["webAccess"])
    if frozen.revision != current.revision:
        # Turning access back on must not broaden an existing task.
        return current.model_copy(update={"automatic": False})
    return frozen


def supplied_page(store: SessionStore, run_id: str, address: str, url: httpx.URL) -> bool:
    """Whether the user, a search result or an earlier page gave exactly this address.

    An address the model put together itself can carry local data to any site, so it
    keeps the approval of the Run's own mode.
    """
    host = url.raw_host.decode("ascii")
    hosts = {host, urlsplit(address).hostname or host}
    known = {
        value.partition("#")[0].partition("://")[2].rstrip("/")
        for value in (address.strip(), str(url), unquote(str(url)))
    } - {""}
    return any(
        value in text
        for text in WebSearchRepository(store.database).page_sources(run_id, hosts)
        for value in known
    )


_ACTION = re.compile(
    r"(?i)(?:^|[/_.?&=-])(?:unsubscribe|logout|delete|remove|confirm|verify|activate|reset|"
    r"approve|redeem|oauth|token|checkout|payment|upload)(?:$|[/_.?&=-])"
)

_OPAQUE = re.compile(r"/(?:(?=[^/]*\d)[\w.~=]{16,}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})(?:/|$)")


def ordinary_page(url: httpx.URL) -> bool:
    # Public origin validation and DNS pinning still run in the fetch adapter.
    # Keep signed links and action URLs outside the reusable host permission.
    if any(key.lower() not in {"page", "lang", "locale", "hl", "id", "v"} for key in url.params):
        return False
    return not _ACTION.search(unquote(str(url))) and not action_page(url)


def acts_for_user(url: httpx.URL) -> bool:
    """An action link identifies whom it acts for, in its query or in an opaque path segment.

    A plain path such as /docs/oauth/token is documentation.
    """
    return bool(_ACTION.search(unquote(str(url))) and (url.query or _OPAQUE.search(unquote(url.path))))


def action_page(url: httpx.URL) -> bool:
    """A link that may act for the user or carry a secret. Only the user can open it."""
    decoded = unquote(str(url))
    # A recognized secret is a reason to ask the user, not a failure of the call.
    scanned = default_scanner().scan_text(decoded, reject_denied=False)
    return acts_for_user(url) or scanned.text != decoded or bool(scanned.audited_rule_ids)
