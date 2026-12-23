import threading
import time

import anyio
import pytest

from eidos_runtime.application import personal_search
from eidos_runtime.application.personal_search import PersonalSearch
from eidos_runtime.domain.web_search import (
    SearchCredentialRefs,
    StoredWebSearchSettings,
    WebAccessSettings,
    WebSearchConfig,
)
from eidos_runtime.infrastructure.secret_files import SecretFiles
from eidos_runtime.infrastructure.web_search import SearchFailure, SearchHit, SearchPage


def hit(n, url=None, excerpt="摘要"):
    return SearchHit(title=f"结果{n}", url=url or f"https://example.com/{n}", excerpt=excerpt, content_kind="snippet")


def page(*hits):
    return SearchPage(results=list(hits), truncated=False, retrieved_at="2026-12-22T00:00:00Z")


class Database:
    def __init__(self, directory):
        self.data_directory = directory


@pytest.fixture
def configured(tmp_path, monkeypatch):
    """A saved provider and key, as the settings page stores them."""
    reference = SecretFiles(tmp_path / "web-search-secrets").write("key-1")
    state = {"settings": StoredWebSearchSettings(
        revision=1,
        config=WebSearchConfig(default_provider="langsearch"),
        credentials=SearchCredentialRefs(langsearch=reference),
    )}

    class Repository:
        def __init__(self, _database):
            pass

        def read(self):
            return state["settings"]

    monkeypatch.setattr(personal_search, "WebSearchRepository", Repository)
    return Database(tmp_path), state


def searcher(database, answers):
    calls = []

    async def run(snapshot, key, query, count):
        calls.append((snapshot.provider, key, query, count))
        answer = answers[query]
        if isinstance(answer, Exception):
            raise answer
        if answer == "slow":
            await anyio.sleep(60)
        return answer

    return PersonalSearch(database, run), calls


def test_search_needs_a_saved_key_and_automatic_web_access(configured):
    database, state = configured
    assert PersonalSearch(database).available()
    state["settings"] = state["settings"].model_copy(update={
        "web_access": WebAccessSettings(revision=1, automatic=False),
    })
    assert not PersonalSearch(database).available()
    state["settings"] = StoredWebSearchSettings(config=WebSearchConfig(default_provider="langsearch"))
    assert not PersonalSearch(database).available()
    state["settings"] = StoredWebSearchSettings(
        config=WebSearchConfig(default_provider="langsearch"),
        credentials=SearchCredentialRefs(langsearch="00000000-0000-0000-0000-000000000000"),
    )
    assert not PersonalSearch(database).available()  # The key file is gone.


def test_results_are_interleaved_without_repeats_or_unsafe_links(configured):
    database, _ = configured
    search, calls = searcher(database, {
        "a": page(hit(1), hit(2), hit(3, url="javascript:alert(1)")),
        "b": page(hit(1), hit(4, url="https://example.com/a b"), hit(5)),
    })
    sources, usage = search.sources(["a", "b"], threading.Event())
    assert [item["url"] for item in sources] == [
        "https://example.com/1", "https://example.com/2", "https://example.com/5",
    ]
    assert [item["n"] for item in sources] == [1, 2, 3]
    assert sorted(call[2] for call in calls) == ["a", "b"] and calls[0][1] == "key-1"
    assert usage == {"provider": "langsearch", "queries": 2, "answered": 2}


def test_sources_stay_within_eight_items_and_the_size_budget(configured):
    database, _ = configured
    long = "字" * 2000
    search, _ = searcher(database, {"a": page(*(hit(n, excerpt=long) for n in range(10)))})
    sources, _ = search.sources(["a"], threading.Event())
    assert len(sources) <= 8
    assert sum(len(item["excerpt"]) for item in sources) <= 6000


def test_one_failed_query_keeps_the_others_and_all_failing_raises(configured):
    database, _ = configured
    failure = SearchFailure("web_search_timeout", "timeout", sent=True)
    search, _ = searcher(database, {"a": failure, "b": page(hit(1))})
    sources, usage = search.sources(["a", "b"], threading.Event())
    assert len(sources) == 1 and usage["answered"] == 1
    search, _ = searcher(database, {"a": failure})
    with pytest.raises(SearchFailure):
        search.sources(["a"], threading.Event())


def test_a_slow_provider_is_abandoned_after_the_time_limit(configured, monkeypatch):
    database, _ = configured
    monkeypatch.setattr(personal_search, "SEARCH_SECONDS", 0.2)
    search, _ = searcher(database, {"a": "slow", "b": page(hit(1))})
    start = time.monotonic()
    sources, usage = search.sources(["a", "b"], threading.Event())
    assert time.monotonic() - start < 2
    assert len(sources) == 1 and usage["answered"] == 1


def test_stop_ends_the_search_at_once_with_nothing(configured):
    database, _ = configured
    search, _ = searcher(database, {"a": "slow"})
    stop = threading.Event()
    threading.Timer(0.1, stop.set).start()
    start = time.monotonic()
    assert search.sources(["a"], stop) is None
    assert time.monotonic() - start < 2
