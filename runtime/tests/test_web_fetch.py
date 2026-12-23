from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import socket
from threading import Event
import zlib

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
        assert request.headers["accept-encoding"] == "gzip, deflate"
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
            {"Content-Encoding": "br"},
            "web_fetch_unsupported_encoding",
        ),
        (
            200,
            b"encoded",
            {"Content-Encoding": "gzip"},
            "web_fetch_invalid_encoding",
        ),
        (
            200,
            b"data: tick",
            {"Content-Type": "text/event-stream"},
            "web_fetch_unsupported_type",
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


def test_body_is_cut_at_its_limit_and_response_is_closed(dns):
    class TooMuchData(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            yield b"a" * web_fetch.MAX_RESPONSE_BYTES
            yield b"b"
            pytest.fail("The body stream should stop at its limit")

        async def aclose(self):
            self.closed = True

    body = TooMuchData()
    page = _fetch(
        lambda request: httpx.Response(
            200, headers={"Content-Type": "text/plain"}, stream=body
        )
    )
    assert page.truncated
    assert page.text == "a" * web_fetch.MAX_TEXT_BYTES
    assert body.closed


def test_large_html_keeps_the_text_read_before_the_limit(dns):
    head = b"<html><head><title>Long page</title></head><body><p>Opening evidence</p>"
    filler = b"<script>" + b"x" * web_fetch.MAX_RESPONSE_BYTES + b"</script>"
    page = _fetch(
        lambda request: _response(
            body=head + filler + b"<p>after the limit</p>",
            headers={"Content-Type": "text/html; charset=utf-8"},
        )
    )
    assert page.truncated
    assert page.title == "Long page"
    assert page.text == "Opening evidence"


@pytest.mark.parametrize("wbits", [zlib.MAX_WBITS | 16, zlib.MAX_WBITS])
def test_gzip_and_deflate_bodies_are_decoded(dns, wbits):
    packer = zlib.compressobj(wbits=wbits)
    encoded = packer.compress("压缩正文".encode()) + packer.flush()
    coding = "gzip" if wbits & 16 else "deflate"
    page = _fetch(
        lambda request: _response(
            body=encoded,
            headers={"Content-Type": "text/plain; charset=utf-8", "Content-Encoding": coding},
        )
    )
    assert page.text == "压缩正文"
    assert not page.truncated


def test_inflated_body_stops_at_the_download_limit(dns):
    packer = zlib.compressobj(wbits=zlib.MAX_WBITS | 16)
    encoded = packer.compress(b"z" * (web_fetch.MAX_RESPONSE_BYTES * 8)) + packer.flush()
    assert len(encoded) < web_fetch.MAX_RESPONSE_BYTES // 64
    page = _fetch(
        lambda request: _response(
            body=encoded, headers={"Content-Encoding": "gzip"}
        )
    )
    assert page.truncated
    assert page.text == "z" * web_fetch.MAX_TEXT_BYTES


@pytest.mark.parametrize(
    "content_type,body",
    [
        ("application/json", b'{"ok": true}'),
        ("application/problem+json", b'{"title": "Missing"}'),
        ("application/rss+xml", b"<rss><channel><title>Feed</title></channel></rss>"),
        ("text/csv", b"name,value\nalpha,1"),
    ],
)
def test_structured_text_types_return_their_source(dns, content_type, body):
    page = _fetch(
        lambda request: _response(body=body, headers={"Content-Type": content_type})
    )
    assert page.content_type == content_type
    assert page.text == body.decode()
    assert page.title == ""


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
    assert error.value.request_attempted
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
    async def fetch(url, **kwargs):
        return await web_fetch.fetch_page(url, transport=httpx.MockTransport(handler), **kwargs)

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
        assert requests[0]["grantScope"] == "run"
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

    async def slow_fetch(url, **kwargs):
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


@pytest.mark.parametrize("change_setting", [False, True])
def test_undecided_network_approval_resumes_with_original_target(
    runtime, monkeypatch, dns, change_setting
):
    from eidos_runtime.persistence.web_search import WebSearchRepository

    store, session_id, kernel = runtime
    if change_setting:
        WebSearchRepository(store.database).save_access(False, 0)
        run, _ = store.create_run(
            session_id, "Read the public article.", interactive_web=True, approval_mode="auto_review",
            extension_snapshot=SkillCatalog(PluginCatalog(store)).extension_snapshot(),
        )
    else:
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
    if change_setting:
        WebSearchRepository(store.database).save_access(True, 1)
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



def _html(markup, *, content_type="text/html; charset=utf-8", url=PAGE_URL):
    body = markup if isinstance(markup, bytes) else markup.encode()
    return _fetch(
        lambda request: _response(body=body, headers={"Content-Type": content_type}),
        url,
    )


@pytest.mark.parametrize(
    "markup,visible,hidden",
    [
        ("<p hidden>skip<p>first visible<p>second visible", ["first visible", "second visible"], "skip"),
        ('<ul><li aria-hidden="true">skip<li>first item<li>second item</ul><p>after', ["- first item", "- second item", "after"], "skip"),
        ("<ul><li hidden>skip<ul><li>nested hidden</ul><li>shown</ul>", ["- shown"], "nested hidden"),
        ("<div><p hidden>skip</div><p>after the container", ["after the container"], "skip"),
        ("<table><tr hidden><td>skip<tr><td>left<td>right</table>", ["left | right"], "skip"),
        ('<div style="display: none"><p>skip</p></div><p>shown', ["shown"], "skip"),
        ("<div hidden><p>skip<span>more</div><p>after", ["after"], "skip"),
    ],
)
def test_hidden_elements_with_omitted_end_tags_end_where_browsers_end_them(dns, markup, visible, hidden):
    page = _html(f"<body>{markup}</body>")
    for text in visible:
        assert text in page.text
    assert hidden not in page.text


def test_html_text_keeps_structure_links_and_code(dns):
    page = _html(
        "<html><head><title>Guide</title><base href='/docs/'></head><body>\n"
        "  <nav>\n    <a href='#main'>Skip</a>\n  </nav>\n"
        "  <h2>Install   the\n   tool</h2>\n"
        "  <p>Read <a href='setup?step=1#top'>the setup page</a> or\n"
        "     <a href='https://other.example.org/x'> the [mirror] </a>, not <a href='javascript:void(0)'>this</a>.</p>\n"
        "  <a href='/cards/one'><h3>Card title</h3><p>Card text</p></a>\n"
        "  <pre>\ndef main():\n    return 1\n</pre>\n"
        "  <p>Bare <a href='https://example.com/plain'>https://example.com/plain</a></p>\n"
        "</body></html>"
    )
    assert page.title == "Guide"
    assert page.text == (
        "Skip\n\n"
        "## Install the tool\n\n"
        "Read [the setup page](https://example.com/docs/setup?step=1) or "
        "[the \\[mirror\\]](https://other.example.org/x) , not this.\n\n"
        "### Card title\n\nCard text\n\n<https://example.com/cards/one>\n\n"
        "```\ndef main():\n    return 1\n```\n\n"
        "Bare https://example.com/plain"
    )


def test_text_after_a_head_without_body_tag_is_kept(dns):
    page = _html("<html><head><title>Short</title><p>Body without a body tag</p></html>")
    assert page.title == "Short"
    assert page.text == "Body without a body tag"


@pytest.mark.parametrize(
    "body,content_type",
    [
        ('<meta charset="gbk"><title>中文标题</title><p>你好，世界</p>'.encode("gbk"), "text/html"),
        (
            '<meta http-equiv="Content-Type" content="text/html; charset=gb2312">'
            "<title>中文标题</title><p>你好，世界</p>".encode("gb18030"),
            "text/html",
        ),
        ("<title>中文标题</title><p>你好，世界</p>".encode("utf-8-sig"), "text/html; charset=gbk"),
        (
            "<title>中文标题</title><p>你好，世界。这是一段没有声明编码的简体中文网页正文，用来检查编码识别。</p>".encode("gb18030"),
            "text/html",
        ),
    ],
)
def test_page_encoding_follows_bom_header_meta_then_detection(dns, body, content_type):
    page = _html(body, content_type=content_type)
    assert page.title == "中文标题"
    assert page.text.startswith("你好，世界")


def test_http_upgrades_to_https_on_the_same_host(dns):
    schemes = []

    def serve(request):
        schemes.append(request.url.scheme)
        if request.url.scheme == "http":
            return _response(301, headers={"Location": "https://example.com/article"})
        return _response(body=b"Secure page")

    page = _fetch(serve, "http://example.com/article")
    assert schemes == ["http", "https"]
    assert page.url == "https://example.com/article"
    assert page.text == "Secure page"


def test_failed_fetch_after_sending_needs_no_reconciliation():
    from eidos_runtime.tools.web_fetch import _failed_result

    result = _failed_result(
        web_fetch.WebFetchFailure(
            "web_fetch_timeout", "The web fetch timed out.", request_attempted=True
        )
    )
    assert result["sideEffectsMayExist"] is True
    assert result["reconciliationRequired"] is False


def _fetch_model(urls):
    return ScriptedModel(
        [
            *(
                ModelResponse(
                    tool_calls=(ModelToolCall(f"fetch-{index}", "web_fetch", {"url": url}),)
                )
                for index, url in enumerate(urls)
            ),
            ModelResponse(text="Done."),
        ]
    )


@pytest.mark.parametrize("mode", ["manual", "auto_review"])
def test_manual_approval_of_a_host_covers_later_reads_in_the_run(
    runtime, monkeypatch, dns, mode
):
    store, session_id, kernel = runtime
    other = "https://docs.example.org/page"
    urls = [PAGE_URL, "https://example.com/second", other, "https://example.com/third"]
    targets = []
    reviews = []

    def approve(request, _cancel):
        targets.append(request["target"])
        return ApprovalDecision("approve")

    def review(_model, evidence, _cancel, **kwargs):
        reviews.append(evidence)
        return ApprovalReview(
            source="model", decision="approve", risk="low",
            reason_code="auto_review_approved", rationale="Fixture decision.",
        )

    _mock_fetch(monkeypatch, lambda request: _response(body=b"Page"))
    monkeypatch.setattr("eidos_runtime.runtime.approval.review_approval", review)
    run = _create_run(store, session_id, mode)
    RuntimeEngine(store, _fetch_model(urls), lambda _: None, approve, async_kernel=kernel).run(
        run["id"], Event()
    )
    assert store.read_run(run["id"])["status"] == "succeeded"
    results = [
        json.loads(row[0])
        for row in store.connection.execute(
            "SELECT result_json FROM tool_calls WHERE tool_name='web_fetch' ORDER BY rowid"
        )
    ]
    assert [result["outcome"] for result in results] == ["success"] * 4
    if mode == "manual":
        assert targets == [PAGE_URL, other]
        intents = [
            json.loads(row[0])
            for row in store.connection.execute(
                "SELECT preconditions_json FROM durable_intents ORDER BY rowid"
            )
        ]
        assert [intent.get("authorization") for intent in intents] == [
            None, "run_host_grant", None, "run_host_grant",
        ]
        # The grant ends with its Run.
        assert store.run_network_host_granted(run["id"], "web_fetch", "example.com") is False
    else:
        assert targets == []
        assert len(reviews) == 4

    targets.clear()
    reviews.clear()
    second = _create_run(store, session_id, mode)
    RuntimeEngine(store, _fetch_model([PAGE_URL]), lambda _: None, approve, async_kernel=kernel).run(
        second["id"], Event()
    )
    assert len(targets) + len(reviews) == 1


@pytest.mark.parametrize("mode", ["manual", "auto_review"])
@pytest.mark.parametrize("automatic", [True, False])
def test_general_web_access_applies_only_to_public_reads(runtime, monkeypatch, dns, mode, automatic):
    from eidos_runtime.persistence.web_search import WebSearchRepository

    store, session_id, kernel = runtime
    if not automatic:
        WebSearchRepository(store.database).save_access(False, 0)
    requested = []
    urls = [PAGE_URL, "https://example.com/second", "https://docs.example.org/guide",
            "https://example.com/confirm?code=1"]
    run, _ = store.create_run(
        session_id, "Read " + " ".join(urls), interactive_web=True, approval_mode=mode,
        extension_snapshot=SkillCatalog(PluginCatalog(store)).extension_snapshot(),
    )

    def approve(request, _cancel):
        requested.append((request["target"], request.get("grantScope")))
        return ApprovalDecision("approve")

    _mock_fetch(monkeypatch, lambda _: _response(body=b"page"))
    RuntimeEngine(store, _fetch_model(urls), lambda _: None, approve, async_kernel=kernel).run(run["id"], Event())
    expected = [] if automatic else [(PAGE_URL, "run"), (urls[2], "run")]
    assert requested == [*expected, (urls[3], None)]
    assert store.read_run(run["id"])["status"] == "succeeded"
    assert store.run_permission_grants(run["id"]).network is None
    intents = [json.loads(row[0]) for row in store.connection.execute(
        "SELECT preconditions_json FROM durable_intents WHERE run_id=? ORDER BY rowid", (run["id"],)
    )]
    assert len(intents) == len(urls)
    assert intents[1]["authorization"] == ("public_web_access" if automatic else "run_host_grant")


@pytest.mark.parametrize("mode", ["manual", "auto_review"])
def test_query_page_is_reviewed_like_other_reads_and_action_links_ask_the_user(runtime, monkeypatch, dns, mode):
    store, session_id, kernel = runtime
    run, _ = store.create_run(
        session_id, "查上海天气", interactive_web=True, approval_mode=mode,
        extension_snapshot=SkillCatalog(PluginCatalog(store)).extension_snapshot(),
    )
    weather, action = "https://example.com/weather?format=j1", "https://example.com/confirm?format=j1"
    asked, reviewed = [], []

    def approve(request, _cancel):
        asked.append((request["target"], request.get("grantScope"), "reviewFallback" in request))
        return ApprovalDecision("approve")

    def review(_model, evidence, _cancel, **kwargs):
        reviewed.append(json.loads(evidence)["arguments"])
        return ApprovalReview(source="model", decision="approve", risk="low",
                              reason_code="auto_review_approved", rationale="Fixture decision.")

    _mock_fetch(monkeypatch, lambda _: _response(body=b"page"))
    monkeypatch.setattr("eidos_runtime.runtime.approval.review_approval", review)
    RuntimeEngine(store, _fetch_model([weather, action]), lambda _: None, approve, async_kernel=kernel).run(
        run["id"], Event()
    )
    assert store.read_run(run["id"])["status"] == "succeeded"
    if mode == "manual":
        # Neither page grants its host for the rest of the run.
        assert asked == [(weather, None, False), (action, None, False)] and reviewed == []
    else:
        # A page that only adds a query is still a read: the review decides, not the user.
        assert len(reviewed) == 1 and weather in json.dumps(reviewed[0])
        assert asked == [(action, None, True)]


def test_tightening_web_access_during_authorization_prevents_connection(runtime, monkeypatch, dns):
    from eidos_runtime.persistence.web_search import WebSearchRepository

    store, session_id, kernel = runtime
    run, _ = store.create_run(session_id, f"Read {PAGE_URL}", interactive_web=True,
                              extension_snapshot=SkillCatalog(PluginCatalog(store)).extension_snapshot())
    original = ToolExecutionController.authorize_workspace_side_effect
    changed = []

    def tighten(controller, *, item, prepared):
        changed.append(WebSearchRepository(store.database).save_access(False, 0))
        return original(controller, item=item, prepared=prepared)

    monkeypatch.setattr(ToolExecutionController, "authorize_workspace_side_effect", tighten)
    _mock_fetch(monkeypatch, lambda _: pytest.fail("network request after revocation"))
    RuntimeEngine(store, _fetch_model([PAGE_URL]), lambda _: None, lambda *_: pytest.fail("unexpected approval"),
                  async_kernel=kernel).run(run["id"], Event())
    assert changed and not dns
    assert not store.connection.execute("SELECT 1 FROM durable_intents WHERE run_id=?", (run["id"],)).fetchone()


@pytest.mark.parametrize("automatic", [True, False])
def test_redirect_rechecks_each_hop_before_dns(runtime, monkeypatch, dns, automatic):
    from eidos_runtime.persistence.web_search import WebSearchRepository

    store, session_id, kernel = runtime
    if not automatic:
        WebSearchRepository(store.database).save_access(False, 0)
    run, _ = store.create_run(
        session_id, f"Read {PAGE_URL}", interactive_web=True, approval_mode="auto_review",
        extension_snapshot=SkillCatalog(PluginCatalog(store)).extension_snapshot(),
    )
    visited, approvals = [], []
    target = "https://example.com/confirm?code=1"

    def serve(request):
        visited.append(request.url.path)
        location = "/read?format=j1" if request.url.path == "/article" else "/confirm?code=1"
        return _response(302, headers={"Location": location})

    def approve(request, _cancel):
        approvals.append((request["target"], request.get("grantScope")))
        return ApprovalDecision("reject" if request["target"] == target else "approve")

    _mock_fetch(monkeypatch, serve)
    RuntimeEngine(store, _fetch_model([PAGE_URL, target]), lambda _: None, approve, async_kernel=kernel).run(
        run["id"], Event()
    )
    assert visited == ["/article", "/read"]
    assert len(dns) == 2
    assert approvals == ([] if automatic else [(PAGE_URL, "run")]) + [(target, None)]
    result = json.loads(store.connection.execute(
        "SELECT result_json FROM tool_calls ORDER BY rowid LIMIT 1"
    ).fetchone()[0])
    assert result["code"] == "web_fetch_redirect_requires_approval"
    assert result["data"]["redirectUrl"] == target


def _granted_run(store, session_id, text, mode="manual", **kwargs):
    run, _ = store.create_run(session_id, text, interactive_web=True, approval_mode=mode,
                              extension_snapshot=SkillCatalog(PluginCatalog(store)).extension_snapshot(), **kwargs)
    return run["id"]


@pytest.mark.parametrize("mode", ["manual", "auto_review"])
def test_an_address_the_model_built_keeps_its_approval(runtime, monkeypatch, dns, mode):
    """Only an address the user or the web gave opens on its own. Any other could carry local data out."""
    store, session_id, kernel = runtime
    linked = "https://docs.example.org/guide"
    leak = "https://docs.example.org/guide/c2VjcmV0"
    run = _granted_run(store, session_id, f"请看 {PAGE_URL}。", mode)
    judged = []

    def approve(request, _cancel):
        judged.append(request["target"])
        return ApprovalDecision("reject")

    def review(_model, evidence, _cancel, **kwargs):
        judged.append(json.loads(json.loads(evidence)["arguments"])["url"])
        return ApprovalReview(source="model", decision="reject", risk="high",
                              reason_code="auto_review_rejected", rationale="Fixture decision.")

    opened = []

    def serve(request):
        opened.append(str(request.url.path))
        return _response(body=f"See {linked}, then open {linked}/<file>".encode())

    _mock_fetch(monkeypatch, serve)
    monkeypatch.setattr("eidos_runtime.runtime.approval.review_approval", review)
    RuntimeEngine(store, _fetch_model([PAGE_URL, linked, leak]), lambda _: None, approve, async_kernel=kernel).run(
        run, Event()
    )
    assert judged == [leak]
    assert opened == ["/article", "/guide"]


def test_access_switch_does_not_change_runs_without_a_grant(runtime):
    """Scheduled, goal and agent Runs keep their own approval mode whether or not the switch is on."""
    from eidos_runtime.persistence.web_search import WebSearchRepository
    from eidos_runtime.runtime.web_access import web_access

    store, session_id, _ = runtime
    ungranted = _create_run(store, session_id, "auto_review")["id"]
    granted = _granted_run(store, session_id, "Read", "auto_review", queued=True)
    assert web_access(store, ungranted) is None and web_access(store, granted).automatic
    WebSearchRepository(store.database).save_access(False, 0)
    assert web_access(store, ungranted) is None and not web_access(store, granted).automatic


@pytest.mark.parametrize("path,target", [
    ("/weather?format=j1", "/weather/?format=j1"),
    ("/visa", "/forms/ds-160-online-nonimmigrant-visa-application.html"),
])
def test_ordinary_redirects_of_an_approved_page_are_followed(runtime, monkeypatch, dns, path, target):
    store, session_id, kernel = runtime
    run = _granted_run(store, session_id, "Read the page")
    asked = []

    def serve(request):
        if str(request.url.raw_path.decode()) == path:
            return _response(301, headers={"Location": target})
        return _response(body=b"Page")

    _mock_fetch(monkeypatch, serve)
    RuntimeEngine(store, _fetch_model(["https://example.com" + path]), lambda _: None,
                  lambda request, _: asked.append(request["target"]) or ApprovalDecision("approve"),
                  async_kernel=kernel).run(run, Event())
    result = json.loads(store.connection.execute("SELECT result_json FROM tool_calls").fetchone()[0])
    assert (result["outcome"], result["data"]["text"]) == ("success", "Page")
    assert asked == ["https://example.com" + path]
    assert not result["reconciliationRequired"]


def test_action_words_in_a_plain_path_are_documentation():
    from eidos_runtime.runtime.web_access import action_page, ordinary_page

    guide = httpx.URL("https://docs.example.org/en/rest/oauth/token")
    assert not action_page(guide) and not ordinary_page(guide)  # Judged by the Run's own mode.
    for link in ("https://example.com/unsubscribe?u=1", "https://example.com/verify/a81bc81bdead4e5dabff90865d1e13b1",
                 "https://example.com/reset/a81bc81b-dead-4e5d-abff-90865d1e13b1",
                 "https://example.com/files?key=sk-abcdefghijklmnopqrstuvwxyz012345"):
        assert action_page(httpx.URL(link)), link
