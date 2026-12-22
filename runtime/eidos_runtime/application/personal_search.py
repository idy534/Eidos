"""Live answers: the assistant searches with the user's saved search settings, outside any run."""

from __future__ import annotations

from collections.abc import Callable
import threading

import anyio

from eidos_runtime.domain.web_search import RunWebSearchSnapshot
from eidos_runtime.infrastructure.secret_files import SecretFiles
from eidos_runtime.infrastructure.web_search import SearchFailure, SearchHit, SearchPage, search
from eidos_runtime.persistence.web_search import WebSearchRepository

SEARCH_SECONDS = 10.0
_PER_QUERY = 5
_SOURCES = 8
_SOURCE_CHARS = 6000


class PersonalSearch:
    def __init__(self, database, run: Callable[..., object] = search) -> None:
        self.database, self.run = database, run

    def _ready(self) -> tuple[RunWebSearchSnapshot, str] | None:
        """The saved provider and key, or None when search is off, unconfigured or needs approval each time."""
        settings = WebSearchRepository(self.database).read()
        provider = settings.config.default_provider
        reference = settings.credentials.get(provider) if provider else None
        directory = self.database.data_directory
        if not (provider and reference and directory is not None and settings.web_access.automatic):
            return None
        try:
            key = SecretFiles(directory / "web-search-secrets").read(reference)
        except (OSError, ValueError):
            return None
        snapshot = RunWebSearchSnapshot(
            revision=settings.revision, provider=provider, config=settings.config, credential_ref=reference
        )
        return snapshot, key

    def available(self) -> bool:
        return self._ready() is not None

    def sources(self, queries: list[str], stop: threading.Event) -> tuple[list[dict[str, object]], dict] | None:
        """Up to 8 distinct results for the queries, found within 10 seconds, with usage for the record.

        None when stop is set first. Raises SearchFailure when every query failed.
        """
        ready = self._ready()
        if ready is None:
            raise SearchFailure("web_search_unavailable", "search is not configured")
        snapshot, key = ready
        pages: dict[int, SearchPage] = {}
        errors: list[SearchFailure] = []

        async def one(index: int, query: str) -> None:
            try:
                pages[index] = await self.run(snapshot, key, query, _PER_QUERY)
            except SearchFailure as error:
                errors.append(error)

        async def gather() -> None:
            async with anyio.create_task_group() as outer:
                async def watch() -> None:
                    while not stop.is_set():
                        await anyio.sleep(0.05)
                    outer.cancel_scope.cancel()

                outer.start_soon(watch)
                with anyio.move_on_after(SEARCH_SECONDS):
                    async with anyio.create_task_group() as inner:
                        for index, query in enumerate(queries):
                            inner.start_soon(one, index, query)
                outer.cancel_scope.cancel()

        anyio.run(gather)
        if stop.is_set():
            return None
        if not pages and errors:
            raise errors[0]
        usage = {"provider": snapshot.provider, "queries": len(queries), "answered": len(pages)}
        return _merge([pages[index].results for index in sorted(pages)]), usage


def _merge(results: list[list[SearchHit]]) -> list[dict[str, object]]:
    """Take results in turn from each query, without repeats, within the size budget."""
    found, seen, budget = [], set(), _SOURCE_CHARS
    for rank in range(max((len(items) for items in results), default=0)):
        for items in results:
            if rank >= len(items) or len(found) >= _SOURCES:
                continue
            hit = items[rank]
            # The answer links to each source, so keep only plain web addresses.
            if (hit.url in seen or not hit.url.startswith(("https://", "http://"))
                    or any(char in hit.url for char in " <>\n") or not (hit.title.strip() or hit.excerpt.strip())):
                continue
            excerpt = hit.excerpt.strip()[: min(900, budget)]
            if not excerpt and budget <= 0:
                continue
            seen.add(hit.url)
            budget -= len(excerpt)
            found.append({
                "n": len(found) + 1, "title": hit.title.strip()[:200], "url": hit.url,
                **({"date": hit.published_at} if hit.published_at else {}), "excerpt": excerpt,
            })
    return found
