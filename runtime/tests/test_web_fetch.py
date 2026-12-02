from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
from threading import Event

import anyio
import httpx2 as httpx
import pytest

from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.approval_policy import ApprovalReview
from eidos_runtime.extensions.plugins import PluginCatalog
from eidos_runtime.extensions.skills import SkillCatalog, deploy_system_skills
from eidos_runtime.infrastructure import web_fetch
from eidos_runtime.model.client import ModelResponse, ModelToolCall, ScriptedModel
from eidos_runtime.runtime.approval import ApprovalDecision
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel
from eidos_runtime.runtime.engine import RuntimeEngine
from eidos_runtime.runtime.tool_execution import ToolExecutionController


PAGE_URL = "https://example.com/article"
PUBLIC_ADDRESS = "93.184.215.14"


def _dns_answer(address):
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    return (family, socket.SOCK_STREAM, 6, "", (address, 443))


@pytest.fixture
def dns(monkeypatch):
    calls = []

    async def lookup(host, port, *, type):
        calls.append((host, port))
        return [_dns_answer(PUBLIC_ADDRESS)]

    monkeypatch.setattr(web_fetch.anyio, "getaddrinfo", lookup)
    return calls


def _response(status=200, body=b"Page text", *, headers=None):
    return httpx.Response(
        status,
        headers={"Content-Type": "text/plain", **(headers or {})},
        stream=httpx.ByteStream(body),
    )


def _fetch(handler, url=PAGE_URL):
    async def run():
        return await web_fetch.fetch_page(
            web_fetch.public_page_url(url),
            transport=httpx.MockTransport(handler),
        )

    return anyio.run(run)


@pytest.mark.parametrize(
    "url,code",
    [
        ("file:///document.txt", "web_fetch_invalid_url"),
        ("example.com/article", "web_fetch_invalid_url"),
        ("https://user@example.com", "web_fetch_invalid_url"),
        ("https://example.com:8443", "web_fetch_invalid_url"),
        ("https://example.com/\ntext", "web_fetch_invalid_url"),
        ("https://example.com/" + "a" * 2048, "web_fetch_invalid_url"),
        ("https://localhost", "web_fetch_blocked_target"),
        ("https://site.home.arpa", "web_fetch_blocked_target"),
        ("https://127.0.0.1", "web_fetch_blocked_target"),
        ("http://10.0.0.1", "web_fetch_blocked_target"),
        ("http://169.254.0.1", "web_fetch_blocked_target"),
        ("http://198.18.0.1", "web_fetch_blocked_target"),
        ("http://224.0.0.1", "web_fetch_blocked_target"),
        ("https://[::1]", "web_fetch_blocked_target"),
        ("https://[fd00::1]", "web_fetch_blocked_target"),
    ],
)
def test_url_policy_rejects_unsupported_and_nonpublic_targets(url, code):
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        web_fetch.public_page_url(url)
    assert error.value.code == code


def test_https_request_pins_each_hop_and_extracts_text(dns, monkeypatch):
    hosts = []
    addresses = iter((PUBLIC_ADDRESS, "2606:4700::1111"))

    async def lookup(host, port, *, type):
        dns.append((host, port))
        return [_dns_answer(next(addresses))]

    def serve(request):
        hosts.append(request.url.host)
        assert request.method == "GET"
        assert request.headers["host"] == "example.com"
        assert request.extensions["sni_hostname"] == "example.com"
        assert request.headers["accept-encoding"] == "identity"
        assert "cookie" not in request.headers
        assert "authorization" not in request.headers
        if len(hosts) == 1:
            assert request.url.raw_path == b"/article"
            return _response(
                302,
                headers={"Location": "/read?lang=fr#top", "Set-Cookie": "sample=one"},
            )
        assert request.url.raw_path == b"/read?lang=fr"
        body = (
            "<!doctype html><head><title>Café &amp; thé</title><style>excluded</style></head>"
            "<body><h1>Salut</h1><script>excluded</script><div hidden><div>excluded</div></div>"
            "<p>Café &lt; 5 €</p><iframe>excluded</iframe></body>"
        )
        return _response(
            body=body.encode("cp1252"),
            headers={"Content-Type": "text/html; charset=windows-1252"},
        )

    monkeypatch.setattr(web_fetch.anyio, "getaddrinfo", lookup)
    page = _fetch(serve, "https://EXAMPLE.COM.:443/article#intro")
    assert dns == [("example.com.", 443), ("example.com.", 443)]
    assert hosts == [PUBLIC_ADDRESS, "2606:4700::1111"]
    assert page.url == "https://example.com/read?lang=fr"
    assert page.title == "Café & thé"
    assert "Salut" in page.text and "Café < 5 €" in page.text
    assert "excluded" not in page.text
    assert not page.truncated


@pytest.mark.parametrize(
    "location,code,redirect",
    [
        (
            "https://www.example.com/next",
            "web_fetch_cross_origin_redirect",
            "https://www.example.com/next",
        ),
        (
            "http://example.com/next",
            "web_fetch_cross_origin_redirect",
            "http://example.com/next",
        ),
        ("http://localhost", "web_fetch_blocked_target", None),
        ("", "web_fetch_invalid_redirect", None),
    ],
)
def test_redirect_never_contacts_another_origin(dns, location, code, redirect):
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        _fetch(lambda request: _response(302, headers={"Location": location}))
    assert dns == [("example.com.", 443)]
    assert error.value.code == code
    assert error.value.redirect_url == redirect
    assert error.value.request_attempted


def test_mixed_public_and_private_dns_is_blocked_before_connect(monkeypatch):
    async def lookup(*_args, **_kwargs):
        return [_dns_answer(PUBLIC_ADDRESS), _dns_answer("10.0.0.1")]

    monkeypatch.setattr(web_fetch.anyio, "getaddrinfo", lookup)
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        _fetch(
            lambda request: pytest.fail("Blocked DNS answer must never be contacted")
        )
    assert error.value.code == "web_fetch_blocked_target"
    assert not error.value.request_attempted


def test_redirect_limit_is_shared_by_the_call(dns):
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        _fetch(lambda request: _response(307, headers={"Location": "/article"}))
    assert error.value.code == "web_fetch_too_many_redirects"
    assert len(dns) == web_fetch.MAX_REDIRECTS + 1


@pytest.mark.parametrize(
    "status,body,headers,code",
    [
        (403, b"Remote error detail", {}, "web_fetch_http_error"),
        (429, b"Remote error detail", {}, "web_fetch_http_error"),
        (206, b"Partial content", {}, "web_fetch_http_error"),
        (
            200,
            b"binary",
            {"Content-Type": "application/pdf"},
            "web_fetch_unsupported_type",
        ),
        (
            200,
            b"encoded",
            {"Content-Encoding": "gzip"},
            "web_fetch_unsupported_encoding",
        ),
        (200, b" \t\n ", {}, "web_fetch_no_text"),
    ],
)
def test_unreadable_response_returns_a_stable_error(dns, status, body, headers, code):
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        _fetch(lambda request: _response(status, body, headers=headers))
    assert error.value.code == code
    assert error.value.status_code == status
    assert body.decode() not in str(error.value)
    assert len(dns) == 1


def test_body_is_bounded_while_streaming_and_response_is_closed(dns):
    class TooMuchData(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            yield b"a" * web_fetch.MAX_RESPONSE_BYTES
            yield b"b"
            pytest.fail("The body stream should stop at its limit")

        async def aclose(self):
            self.closed = True

    body = TooMuchData()
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        _fetch(
            lambda request: httpx.Response(
                200, headers={"Content-Type": "text/plain"}, stream=body
            )
        )
    assert error.value.code == "web_fetch_response_too_large"
    assert body.closed


def test_text_limit_preserves_utf8(dns):
    page = _fetch(
        lambda request: _response(body=("网" * web_fetch.MAX_TEXT_BYTES).encode())
    )
    assert page.truncated
    assert len(page.text.encode()) == web_fetch.MAX_TEXT_BYTES - 1
    assert set(page.text) == {"网"}


def test_network_deadline_includes_body_and_closes_response(dns, monkeypatch):
    class SlowBody(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            yield b"partial"
            await anyio.sleep_forever()

        async def aclose(self):
            self.closed = True

    body = SlowBody()
    monkeypatch.setattr(web_fetch, "FETCH_TIMEOUT_SECONDS", 0.05)
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        _fetch(
            lambda request: httpx.Response(
                200, headers={"Content-Type": "text/plain"}, stream=body
            )
        )
    assert error.value.code == "web_fetch_timeout"
    assert error.value.request_attempted and error.value.uncertain
    assert body.closed


def test_tls_timeout_releases_stream_before_connection_ownership(dns, monkeypatch):
    class OpeningStream:
        closed = False

        async def aclose(self):
            await anyio.sleep(0)
            self.closed = True

    opening_stream = OpeningStream()

    async def connect(request):
        await request.extensions["trace"](
            "connection.connect_tcp.complete",
            {"return_value": opening_stream},
        )
        await anyio.sleep_forever()

    monkeypatch.setattr(web_fetch, "FETCH_TIMEOUT_SECONDS", 0.05)
    with pytest.raises(web_fetch.WebFetchFailure) as error:
        _fetch(connect)
    assert error.value.code == "web_fetch_timeout"
    assert opening_stream.closed


@pytest.fixture
def runtime(tmp_path: Path):
    store = SessionStore(tmp_path / "data")
    store.initialize()
    deploy_system_skills(store.data_directory)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    session = store.create_session(str(workspace))
    kernel = RuntimeAsyncKernel()
    kernel.start()
    try:
        yield store, session["id"], kernel
    finally:
        kernel.close()
        store.close()


def _model(url=PAGE_URL):
    return ScriptedModel(
        [
            ModelResponse(
                tool_calls=(ModelToolCall("fetch-call", "web_fetch", {"url": url}),)
            ),
            ModelResponse(text="Done."),
        ]
    )


def _create_run(store, session_id, mode="manual"):
    run, _ = store.create_run(
        session_id,
        "Read the public article.",
        approval_mode=mode,
        extension_snapshot=SkillCatalog(PluginCatalog(store)).extension_snapshot(),
    )
    return run


def _mock_fetch(monkeypatch, handler):
    async def fetch(url):
        return await web_fetch.fetch_page(url, transport=httpx.MockTransport(handler))

    monkeypatch.setattr("eidos_runtime.tools.web_fetch.fetch_page", fetch)


@pytest.mark.parametrize(
    "mode,allowed",
    [
        ("manual", True),
        ("manual", False),
        ("auto_review", True),
        ("auto_review", False),
        ("full_access", True),
    ],
)
def test_run_authorizes_fetch_before_dns_and_keeps_shell_grants_separate(
    runtime, monkeypatch, dns, mode, allowed
):
    store, session_id, kernel = runtime
    run = _create_run(store, session_id, mode)
    run_id = run["id"]
    requests = []
    reviews = []

    def serve(request):
        intent = store.connection.execute(
            "SELECT status, preconditions_json FROM durable_intents WHERE run_id=?",
            (run_id,),
        ).fetchone()
        assert intent["status"] == "running"
        assert json.loads(intent["preconditions_json"]) == {
            "url": PAGE_URL,
            "method": "GET",
        }
        return _response(
            body=b"Opening paragraph.\n" + b"body " * 5000 + b"Final evidence"
        )

    def approve(request, _cancel):
        assert not dns
        requests.append(request)
        return ApprovalDecision("approve" if allowed else "reject")

    def review(_model, evidence, _cancel, **kwargs):
        assert not dns
        reviews.append(evidence)
        return ApprovalReview(
            source="model",
            decision="approve" if allowed else "reject",
            risk="low",
            reason_code="auto_review_approved" if allowed else "auto_review_rejected",
            rationale="Fixture decision.",
        )

    _mock_fetch(monkeypatch, serve)
    monkeypatch.setattr("eidos_runtime.runtime.approval.review_approval", review)
    model = _model()
    RuntimeEngine(store, model, lambda _: None, approve, async_kernel=kernel).run(
        run_id, Event()
    )
    completed = store.read_run(run_id)
    assert completed["status"] == "succeeded", completed.get("termination")
    definitions = {definition.name for definition in model.tool_definitions_history[0]}
    assert "web_fetch" in definitions
    assert "web_search" not in definitions
    assert len(requests) == (mode == "manual")
    assert len(reviews) == (mode == "auto_review")
    if requests:
        assert requests[0]["kind"] == "network_access"
        assert requests[0]["hosts"] == ["example.com"]
        assert requests[0]["target"] == PAGE_URL
        assert "grantScope" not in requests[0]
    assert store.run_permission_grants(run_id).network is None
    assert len(dns) == allowed
    row = store.connection.execute(
        "SELECT item_id, result_json, model_result_json FROM tool_calls WHERE tool_name='web_fetch'",
    ).fetchone()
    result = json.loads(row["result_json"])
    if allowed:
        assert result["outcome"] == "success"
        assert result["data"]["url"] == PAGE_URL
        assert result["data"]["text"].endswith("Final evidence")
        assert "untrusted" in result["summary"]
        model_result = json.loads(row["model_result_json"])
        assert len(model_result["data"]["text"].encode()) == 16 * 1024
        assert model_result["data"]["textTruncated"] is False
        assert model_result["readBack"]["stream"] == "result"
        page = store.read_tool_output(
            run_id,
            tool_call_id="fetch-call",
            item_id=row["item_id"],
            stream="result",
            offset_bytes=0,
            max_bytes=1024,
            from_end=True,
        )
        assert "Final evidence" in page.content
        assert len(dns) == 1
    else:
        assert result["outcome"] == "declined"
        assert not store.connection.execute("SELECT 1 FROM durable_intents").fetchone()


def test_invalid_destination_skips_approval_and_intent(runtime, dns):
    store, session_id, kernel = runtime
    run = _create_run(store, session_id)
    model = _model("https://localhost")
    RuntimeEngine(
        store,
        model,
        lambda _: None,
        lambda *_: pytest.fail("Invalid URL must not request approval"),
        async_kernel=kernel,
    ).run(run["id"], Event())
    result = store.connection.execute("SELECT result_json FROM tool_calls").fetchone()[
        0
    ]
    assert json.loads(result)["code"] == "web_fetch_blocked_target"
    assert not dns
    assert not store.connection.execute("SELECT 1 FROM durable_intents").fetchone()


def test_cancel_during_fetch_closes_owned_task_and_drops_late_success(
    runtime, monkeypatch
):
    store, session_id, kernel = runtime
    run = _create_run(store, session_id)
    started, closed, cancel = Event(), Event(), Event()

    async def slow_fetch(url):
        started.set()
        try:
            await anyio.sleep_forever()
        except anyio.get_cancelled_exc_class():
            return web_fetch.FetchedPage(
                str(url), 200, "text/plain", "", "Late text", False
            )
        finally:
            closed.set()

    monkeypatch.setattr("eidos_runtime.tools.web_fetch.fetch_page", slow_fetch)
    engine = RuntimeEngine(
        store,
        _model(),
        lambda _: None,
        lambda *_: ApprovalDecision("approve"),
        async_kernel=kernel,
    )
    with ThreadPoolExecutor(max_workers=1) as worker:
        running = worker.submit(engine.run, run["id"], cancel)
        try:
            assert started.wait(5)
        finally:
            cancel.set()
        running.result(10)
    assert closed.is_set()
    assert store.read_run(run["id"])["status"] == "canceled"
    result = json.loads(
        store.connection.execute("SELECT result_json FROM tool_calls").fetchone()[0]
    )
    assert result["code"] == "TOOL_CANCELED"
    assert result["reconciliationRequired"] is True
    assert "Late text" not in json.dumps(result)
    assert not any(task.state == "running" for task in kernel.recent_task_diagnostics())


class _Restart(BaseException):
    pass


def test_undecided_network_approval_resumes_with_original_target(
    runtime, monkeypatch, dns
):
    store, session_id, kernel = runtime
    run = _create_run(store, session_id)

    def stop_at_approval(*_args):
        raise _Restart

    with pytest.raises(_Restart):
        RuntimeEngine(
            store, _model(), lambda _: None, stop_at_approval, async_kernel=kernel
        ).run(run["id"], Event())
    pending = store.typed_runtime_repository().read_pending_approval(run["id"])
    assert pending is not None
    assert not dns
    _mock_fetch(monkeypatch, lambda request: _response())
    store.close()
    reopened = SessionStore(store.data_directory)
    try:
        reopened.initialize()
        requests = []

        def approve(request, _cancel):
            requests.append(request)
            return ApprovalDecision("approve")

        model = ScriptedModel([ModelResponse(text="Done.")])
        RuntimeEngine(
            reopened, model, lambda _: None, approve, async_kernel=kernel
        ).run(run["id"], Event())
        assert reopened.read_run(run["id"])["status"] == "succeeded"
        assert [request["target"] for request in requests] == [PAGE_URL]
        assert (
            reopened.connection.execute("SELECT id FROM approvals").fetchone()[0]
            == pending.id
        )
        assert len(dns) == 1
    finally:
        reopened.close()


def test_restart_does_not_replay_a_fetch_with_an_open_intent(runtime, monkeypatch, dns):
    store, session_id, kernel = runtime
    run = _create_run(store, session_id)

    def stop_after_intent(*_args):
        raise _Restart

    monkeypatch.setattr(
        ToolExecutionController, "run_async_side_effect", stop_after_intent
    )
    with pytest.raises(_Restart):
        RuntimeEngine(
            store,
            _model(),
            lambda _: None,
            lambda *_: ApprovalDecision("approve"),
            async_kernel=kernel,
        ).run(run["id"], Event())
    assert (
        store.connection.execute("SELECT status FROM durable_intents").fetchone()[0]
        == "running"
    )
    store.close()
    reopened = SessionStore(store.data_directory)
    try:
        reopened.initialize()
        assert reopened.read_run(run["id"])["status"] == "interrupted"
        assert reopened.read_run(run["id"])["reconciliationRequired"] is True
        assert (
            reopened.connection.execute(
                "SELECT status FROM durable_intents"
            ).fetchone()[0]
            == "interrupted"
        )
        assert not dns
    finally:
        reopened.close()
