"""Probes for: Stop must cancel a Responses request still waiting for headers."""
from __future__ import annotations

import asyncio
import threading
import time

import pytest

from eidos_runtime.db.storage import SessionStore
from eidos_runtime.model.client import ModelProfileSnapshot, ModelRequestError, ModelRequestFailure
from eidos_runtime.model.config import ModelProfileSpec
from eidos_runtime.model.native_custom import OpenAIResponsesModelClient
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel
from eidos_runtime.runtime.engine import RuntimeEngine


@pytest.fixture
def runtime(tmp_path, monkeypatch):
    monkeypatch.setattr("eidos_runtime.runtime.sampling.select_retry_delay", lambda *_: 0)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = SessionStore(tmp_path / "data")
    store.initialize()
    session = store.create_session(str(workspace))
    try:
        yield store, session["id"]
    finally:
        store.close()


def _client(fake, kernel):
    common = dict(provider_id="custom", model_id="gpt-test", wire_api="openai_responses",
                  context_window_tokens=8_192, max_output_tokens=512, request_timeout_seconds=120.0)
    return OpenAIResponsesModelClient(
        ModelProfileSpec(**common),
        openai_client=fake,
        retry_transport=None,
        profile_snapshot=ModelProfileSnapshot(**common, supports_tools=True,
                                              supports_json_schema_output=False, supports_reasoning=False),
        async_kernel=kernel,
    )


def _complete_in_thread(model, cancel):
    outcome: list[BaseException] = []

    def request() -> None:
        try:
            model.complete((), cancel, lambda _delta: None, instructions="instructions")
        except BaseException as error:  # noqa: BLE001
            outcome.append(error)

    worker = threading.Thread(target=request)
    worker.start()
    return worker, outcome


def _hung(entered: threading.Event, closed: threading.Event):
    class HungResponses:
        async def create(self, **_kwargs):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                closed.set()

    class FakeClient:
        responses = HungResponses()

    return FakeClient()


def test_cancel_while_waiting_for_headers_stops_the_request() -> None:
    entered, closed = threading.Event(), threading.Event()
    kernel = RuntimeAsyncKernel()
    kernel.start()
    model = _client(_hung(entered, closed), kernel)
    cancel = threading.Event()
    worker, outcome = _complete_in_thread(model, cancel)
    try:
        assert entered.wait(2)
        canceled_at = time.monotonic()
        cancel.set()
        worker.join(2)
        assert not worker.is_alive()
        assert time.monotonic() - canceled_at < 1
    finally:
        cancel.set()
        worker.join(2)
        model.close()
        kernel.close()
    assert len(outcome) == 1 and isinstance(outcome[0], ModelRequestError)
    assert outcome[0].failure.code == "sampling_canceled"
    assert closed.is_set()


def test_repeated_header_wait_cancels_on_one_kernel() -> None:
    kernel = RuntimeAsyncKernel()
    kernel.start()
    try:
        for _ in range(5):
            entered, closed = threading.Event(), threading.Event()
            model = _client(_hung(entered, closed), kernel)
            cancel = threading.Event()
            worker, outcome = _complete_in_thread(model, cancel)
            try:
                assert entered.wait(2)
                cancel.set()
                worker.join(2)
                assert not worker.is_alive()
            finally:
                cancel.set()
                worker.join(2)
                model.close()
            assert outcome and isinstance(outcome[0], ModelRequestError)
            assert outcome[0].failure.code == "sampling_canceled"
            assert closed.wait(1)
    finally:
        kernel.close()


def test_stream_that_opens_with_the_cancel_is_closed_unread() -> None:
    class OpenedStream:
        closed = False
        read = False

        def __aiter__(self):
            return self

        async def __anext__(self):
            OpenedStream.read = True
            raise StopAsyncIteration

        async def aclose(self):
            OpenedStream.closed = True

        async def close(self):
            OpenedStream.closed = True

    cancel = threading.Event()

    class Responses:
        async def create(self, **_kwargs):
            cancel.set()
            return OpenedStream()

    class FakeClient:
        responses = Responses()

    kernel = RuntimeAsyncKernel()
    kernel.start()
    model = _client(FakeClient(), kernel)
    worker, outcome = _complete_in_thread(model, cancel)
    try:
        worker.join(3)
        assert not worker.is_alive()
    finally:
        model.close()
        kernel.close()
    assert outcome and isinstance(outcome[0], ModelRequestError)
    assert outcome[0].failure.code == "sampling_canceled"
    assert OpenedStream.closed


def test_request_error_without_cancel_is_not_reported_as_cancel() -> None:
    class Responses:
        async def create(self, **_kwargs):
            raise ConnectionError("provider reset")

    class FakeClient:
        responses = Responses()

    kernel = RuntimeAsyncKernel()
    kernel.start()
    model = _client(FakeClient(), kernel)
    worker, outcome = _complete_in_thread(model, threading.Event())
    try:
        worker.join(5)
        assert not worker.is_alive()
    finally:
        model.close()
        kernel.close()
    assert outcome, "the request error must surface"
    error = outcome[0]
    code = error.failure.code if isinstance(error, ModelRequestError) else type(error).__name__
    assert code != "sampling_canceled"


def _failing_model(after_cancel: bool, entered: threading.Event, cancel: threading.Event):
    class Fails:
        calls = 0

        def complete(self, context, cancel_event, on_text_delta, **options):
            self.calls += 1
            entered.set()
            if after_cancel:
                assert cancel_event.wait(5)
            raise ModelRequestError(ModelRequestFailure(
                code="provider_timeout", reason="retry_window_exhausted", retryable=True))

    return Fails()


def test_failure_after_cancel_request_ends_run_canceled(runtime) -> None:
    store, session = runtime
    run, _ = store.create_run(session, "late failure")
    entered, cancel = threading.Event(), threading.Event()
    model = _failing_model(True, entered, cancel)
    worker = threading.Thread(target=RuntimeEngine(store, model, lambda _: None).run, args=(run["id"], cancel))
    worker.start()
    try:
        assert entered.wait(5)
        cancel.set()
        worker.join(5)
        assert not worker.is_alive()
        assert model.calls == 1
        current = store.read_run(run["id"])
        assert current["status"] == "canceled"
        assert current.get("errorCode") is None
        attempt = store.read_model_attempts(run["id"])[-1]
        assert attempt["errorCode"] == "provider_timeout"
        assert attempt["retryDecision"]["reason"] == "retry_window_exhausted"
    finally:
        cancel.set()
        worker.join(5)


def test_failure_without_cancel_still_fails_the_run(runtime) -> None:
    store, session = runtime
    run, _ = store.create_run(session, "plain failure")
    entered, cancel = threading.Event(), threading.Event()

    class NonRetryable:
        calls = 0

        def complete(self, context, cancel_event, on_text_delta, **options):
            self.calls += 1
            raise ModelRequestError(ModelRequestFailure(
                code="provider_auth_failed", reason="unauthorized", retryable=False))

    model = NonRetryable()
    worker = threading.Thread(target=RuntimeEngine(store, model, lambda _: None).run, args=(run["id"], cancel))
    worker.start()
    worker.join(10)
    assert not worker.is_alive()
    current = store.read_run(run["id"])
    assert current["status"] == "failed"
