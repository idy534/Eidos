from __future__ import annotations

import asyncio
from dataclasses import dataclass
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
from tempfile import TemporaryDirectory
from threading import Event
import time
from uuid import uuid4

import anyio
import asyncssh
import pytest

from eidos_runtime.application import remote_connections as connection_application
from eidos_runtime.application.sessions import SessionApplication
from eidos_runtime.db.database import DATABASE_NAME
from eidos_runtime.db.remote_connections_migration import migrate_remote_connections
from eidos_runtime.db.schema import SCHEMA_VERSION, V58_SCHEMA_SQL
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.remote_connections import RemoteConnection, RemoteConnectionInput
from eidos_runtime.infrastructure.remote_ssh import SSHCommandResult, run_remote_command
from eidos_runtime.model.client import ModelResponse, ModelToolCall, ScriptedModel
from eidos_runtime.persistence.remote_connections import RemoteConnectionRepository
from eidos_runtime.protocol.methods import SessionCreateRequestDto
from eidos_runtime.protocol.remote_connections import RemoteConnectionAddRequest, RemoteConnectionsResponse
from eidos_runtime.protocol.server import RuntimeServer
from eidos_runtime.runtime.approval import ApprovalDecision
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel
from eidos_runtime.runtime.engine import RuntimeEngine


@dataclass(frozen=True)
class SSHFixture:
    kernel: RuntimeAsyncKernel
    root: Path
    config: RemoteConnectionInput
    dispatched: list[str]

    def target(self) -> RemoteConnection:
        return RemoteConnection(id=str(uuid4()), **self.config.model_dump())


@pytest.fixture
def ssh(tmp_path, monkeypatch):
    ssh_agent = shutil.which("ssh-agent")
    ssh_add = shutil.which("ssh-add")
    if os.name != "posix" or not ssh_agent or not ssh_add:
        pytest.skip("integration requires a local OpenSSH agent and POSIX shell")

    client_key = asyncssh.generate_private_key("ssh-ed25519")
    host_key = asyncssh.generate_private_key("ssh-ed25519")
    private_key = tmp_path / "test-ssh-key"
    client_key.write_private_key(private_key)
    private_key.chmod(0o600)
    root = (tmp_path / "remote files 'here'").resolve()
    root.mkdir()
    dispatched: list[str] = []

    class Server(asyncssh.SSHServer):
        def begin_auth(self, _username: str) -> bool:
            return True

        def public_key_auth_supported(self) -> bool:
            return True

        def validate_public_key(self, username: str, key: asyncssh.SSHKey) -> bool:
            return username == "fixture" and key == client_key.convert_to_public()

    async def exec_command(process: asyncssh.SSHServerProcess[bytes]) -> None:
        command = process.command
        assert command is not None
        dispatched.append(command)
        if "park-for-cancel" in command:
            # This server leaves the remote outcome unconfirmed after a stop.
            await process.wait_closed()
            return
        child = await asyncio.create_subprocess_exec(
            "/bin/sh", "-c", command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL, env={"PATH": "/usr/bin:/bin", "HOME": str(root)},
        )
        stdout, stderr = await child.communicate()
        process.stdout.write(stdout)
        process.stderr.write(stderr)
        if "drop-after-effect" in command:
            process.get_extra_info("connection").abort()
        else:
            process.exit(child.returncode)

    async def listen() -> asyncssh.SSHAcceptor:
        return await asyncssh.create_server(
            Server, "127.0.0.1", 0, server_host_keys=[host_key],
            process_factory=exec_command, encoding=None,
        )

    with TemporaryDirectory(prefix="eidos-ssh-", dir="/tmp") as agent_dir:
        agent_socket = Path(agent_dir) / "agent"
        with subprocess.Popen([ssh_agent, "-D", "-a", str(agent_socket)], stdout=subprocess.DEVNULL) as agent:
            kernel = RuntimeAsyncKernel()
            try:
                deadline = time.monotonic() + 3
                while not agent_socket.exists() and agent.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.02)
                assert agent_socket.exists(), "isolated SSH agent failed to start"
                monkeypatch.setenv("SSH_AUTH_SOCK", str(agent_socket))
                subprocess.run([ssh_add, str(private_key)], check=True, capture_output=True, timeout=3)
                kernel.start()
                server = kernel.call(listen)
                config = RemoteConnectionInput(
                    name="Test SSH", host="127.0.0.1", username="fixture", port=server.get_port(),
                    directory=str(root), hostPublicKey=host_key.export_public_key("openssh").decode().strip(),
                )
                try:
                    yield SSHFixture(kernel, root, config, dispatched)
                finally:
                    async def close_server() -> None:
                        server.close()
                        await server.wait_closed()
                    kernel.call(close_server)
            finally:
                kernel.close()
                agent.terminate()
                agent.wait(3)


def _rpc(server: RuntimeServer, output: StringIO, method: str, params: dict) -> dict:
    request_id = f"client-{uuid4()}"
    server.process_message({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
    return _wait_rpc(server, output, request_id)


def _wait_rpc(server: RuntimeServer, output: StringIO, request_id: str) -> dict:
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        with server.output_lock:
            lines = output.getvalue().splitlines()
        for line in lines:
            row = json.loads(line)
            if row.get("id") == request_id:
                return row
        time.sleep(0.01)
    raise AssertionError(f"RPC {request_id} did not reply")


@pytest.mark.integration
def test_remote_settings_session_binding_and_native_ssh(ssh, tmp_path):
    output = StringIO()
    server = RuntimeServer(output, data_directory=tmp_path / "data")
    try:
        initialized = _rpc(server, output, "initialize", {"protocolVersion": 1, "client": {"name": "eidos-desktop", "version": "0.5.7"}})["result"]
        assert initialized["protocolVersion"] == 1
        assert server.store.health()["state"] == "ready"
        assert _rpc(server, output, "remoteConnections/list", {})["result"] == {"connections": []}
        params = {"connection": ssh.config.to_wire_dict()}
        result = _rpc(server, output, "remoteConnections/add", params)
        target = result["result"]["connections"][0]
        assert target["directory"] == str(ssh.root)
        assert "hostPublicKey" not in target
        assert _rpc(server, output, "remoteConnections/test", {"id": target["id"]})["result"] == {"status": "connected"}
        params = {"remoteConnectionId": target["id"], "operationId": str(uuid4())}
        created = _rpc(server, output, "session/create", params)["result"]
        assert created["remoteConnection"] == target
        assert Path(created["workspaceRoot"]) != ssh.root
        assert _rpc(server, output, "session/create", params)["result"] == created
        assert _rpc(server, output, "session/read", {"sessionId": created["id"]})["result"]["session"] == created
        conflict = _rpc(server, output, "session/create", {"operationId": params["operationId"]})
        assert conflict["error"]["data"]["code"] == "OPERATION_ID_REUSED"

        assert _rpc(server, output, "remoteConnections/remove", {"id": target["id"]})["result"] == {"connections": []}
        assert _rpc(server, output, "session/create", params)["result"] == created
        rejected = _rpc(server, output, "session/create", {"remoteConnectionId": target["id"]})
        assert rejected["error"]["data"]["code"] == "REMOTE_CONNECTION_UNAVAILABLE"
        assert len(ssh.dispatched) == 1
    finally:
        server.close()


@pytest.mark.integration
def test_shutdown_cancels_a_pending_ssh_connection_test(ssh, tmp_path, monkeypatch):
    entered, canceled = Event(), Event()

    async def wait_for_cancel(_target, _command, _timeout, cancel, _still_allowed):
        entered.set()
        with anyio.move_on_after(2):
            while not cancel.is_set():
                await anyio.sleep(0.01)
            canceled.set()
        return SSHCommandResult("ssh_canceled" if canceled.is_set() else "ssh_timeout")

    monkeypatch.setattr(connection_application, "run_remote_command", wait_for_cancel)
    output = StringIO()
    server = RuntimeServer(output, data_directory=tmp_path / "data")
    try:
        _rpc(server, output, "initialize", {"protocolVersion": 1, "client": {"name": "eidos-desktop", "version": "0.5.7"}})
        result = _rpc(server, output, "remoteConnections/add", {"connection": ssh.config.to_wire_dict()})
        target = result["result"]["connections"][0]
        request_id = f"client-{uuid4()}"
        server.dispatch({"jsonrpc": "2.0", "id": request_id, "method": "remoteConnections/test", "params": {"id": target["id"]}})
        assert entered.wait(2)
        assert _rpc(server, output, "runtime/shutdown", {})["result"] == {}
        assert canceled.is_set()
        assert _wait_rpc(server, output, request_id)["error"]["data"]["code"] == "SSH_CANCELED"
        assert not server.supervisor.resources.active_resources()
    finally:
        server.close()


@pytest.mark.integration
def test_ssh_launch_checks_removal_before_sending_exec(ssh, tmp_path, monkeypatch):
    store = SessionStore(tmp_path / "data")
    store.initialize()
    repository = RemoteConnectionRepository(store.database)
    repository.add(ssh.config)
    target = repository.read(repository.targets()[0].id)
    assert target is not None
    entered, release = Event(), Event()
    create_session = asyncssh.SSHClientConnection.create_session

    async def delay_session(connection, *args, **kwargs):
        entered.set()
        while not release.is_set():
            await anyio.sleep(0.01)
        return await create_session(connection, *args, **kwargs)

    monkeypatch.setattr(asyncssh.SSHClientConnection, "create_session", delay_session)
    try:
        task = ssh.kernel.start_task(
            run_remote_command, target, ":", 3, Event(), lambda: repository.is_active(target),
            owner_id="removed-ssh",
        )
        assert entered.wait(2)
        repository.revoke(target.id)
        release.set()
        assert task.wait(3)
        assert task.result() == SSHCommandResult("ssh_connection_unavailable")
        assert ssh.dispatched == []
    finally:
        release.set()
        store.close()


@pytest.mark.integration
def test_pinned_ssh_options_ignore_ambient_x509_trust(ssh, tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / ".ssh" / "crt").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    connect = asyncssh.connect

    async def check_options(host, **kwargs):
        options = asyncssh.SSHClientConnectionOptions(host=host, **kwargs)
        assert options.x509_trusted_certs is None
        assert not options.x509_trusted_cert_paths
        return await connect(host, **kwargs)

    monkeypatch.setattr(asyncssh, "connect", check_options)
    result = ssh.kernel.call(run_remote_command, ssh.target(), ":", 3, Event(), lambda: True)
    assert result.code == "ok"


@pytest.mark.integration
@pytest.mark.parametrize(("mode", "decision", "result_code"), [
    ("manual", "approve", "ok"),
    ("manual", "reject", "user_rejected"),
    ("auto_review", "approve", "ok"),
    ("full_access", "approve", "ok"),
    ("manual", "remove_after_prompt", "ssh_connection_unavailable"),
])
def test_remote_tool_uses_session_target_approval_and_durable_intent(ssh, tmp_path, mode, decision, result_code):
    store = SessionStore(tmp_path / "data")
    store.initialize()
    repository = RemoteConnectionRepository(store.database)
    repository.add(ssh.config)
    target = repository.targets()[0]
    app = SessionApplication(store, scan_text=lambda text: text)
    session = app.create(SessionCreateRequestDto(remoteConnectionId=target.id)).root
    run, _ = store.create_run(session["id"], "Read and change the remote fixture", approval_mode=mode)
    path = ssh.root / "remote.txt"
    path.write_text("before", encoding="utf-8")
    responses = [ModelResponse(tool_calls=(ModelToolCall("ssh-effect", "run_remote_shell", {
        "command": "cat remote.txt && printf 'after' > remote.txt",
    }),))]
    if mode == "auto_review":
        responses.append(ModelResponse(tool_calls=(ModelToolCall("review", "submit_approval_assessment", {
            "outcome": "allow", "risk": "high", "rationale": "The user requested this remote file change.",
        }),)))
    confirmations = []

    def approve(request, _cancel):
        assert request["requiresHumanConfirmation"] is True
        assert request["remoteTarget"] == target.to_wire_dict()
        assert path.read_text() == "before"
        assert store.connection.execute("SELECT count(*) FROM durable_intents").fetchone()[0] == 0
        confirmations.append(request)
        if decision == "remove_after_prompt":
            repository.revoke(target.id)
        return ApprovalDecision("reject" if decision == "reject" else "approve")

    try:
        model = ScriptedModel([*responses, ModelResponse(text="Finished")])
        RuntimeEngine(store, model, lambda _message: None, request_approval=approve,
                      async_kernel=ssh.kernel).run(run["id"], Event())
        assert len(confirmations) == (0 if mode == "full_access" else 1)
        assert store.read_run(run["id"])["status"] == "succeeded"
        row = store.connection.execute("SELECT result_json FROM tool_calls WHERE tool_name = 'run_remote_shell'").fetchone()
        result = json.loads(row["result_json"])
        assert result["code"] == result_code
        assert result["reconciliationRequired"] is False
        assert path.read_text() == ("after" if result_code == "ok" else "before")
        assert not (Path(session["workspaceRoot"]) / "remote.txt").exists()
        intents = store.connection.execute("SELECT preconditions_json FROM durable_intents").fetchall()
        assert len(intents) == (0 if decision == "reject" else 1)
        if intents:
            assert json.loads(intents[0]["preconditions_json"])["remoteConnectionId"] == target.id
        assert len(ssh.dispatched) == (1 if result_code == "ok" else 0)
        if result_code == "ok":
            assert result["data"]["stdout"] == "before"
    finally:
        store.close()


@pytest.mark.integration
def test_ssh_host_pin_auth_output_disconnect_and_stop(ssh, caplog):
    caplog.set_level("INFO")
    target = ssh.target()

    def execute(command: str, *, timeout: int = 3, profile: RemoteConnection = target):
        return ssh.kernel.call(run_remote_command, profile, command, timeout, Event(), lambda: True)

    wrong_key = asyncssh.generate_private_key("ssh-ed25519").export_public_key("openssh").decode().strip()
    mismatch = execute("touch should-not-run", profile=target.model_copy(update={"host_public_key": wrong_key}))
    assert (mismatch.code, mismatch.started, mismatch.unknown) == ("ssh_host_key_mismatch", False, False)
    unauthenticated = execute("touch should-not-run", profile=target.model_copy(update={"username": "wrong"}))
    assert (unauthenticated.code, unauthenticated.unknown) == ("ssh_authentication_failed", False)
    assert ssh.dispatched == []

    failure = execute("printf err >&2; exit 255")
    assert (failure.code, failure.exit_status, failure.stderr, failure.unknown) == ("ssh_command_failed", 255, "err", False)
    bounded = execute("head -c 20000 /dev/zero | tr '\\000' x")
    assert bounded.code == "ok" and bounded.output_truncated and len(bounded.stdout) == 8192
    disconnected = execute("printf done > drop-after-effect")
    assert disconnected.unknown and (ssh.root / "drop-after-effect").read_text() == "done"

    timeout = execute(": park-for-cancel", timeout=1)
    assert timeout.code == "ssh_timeout" and timeout.unknown
    cancel = Event()
    task = ssh.kernel.start_task(
        run_remote_command, target, ": park-for-cancel", 60, cancel, lambda: True, owner_id="test-cancel",
    )
    deadline = time.monotonic() + 3
    while len(ssh.dispatched) < 5 and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(ssh.dispatched) == 5
    cancel.set()
    assert task.wait(2)
    result = task.result()
    assert result.code == "ssh_canceled" and result.unknown
    assert not [record for record in caplog.records if record.name.startswith("asyncssh")]


@pytest.mark.integration
def test_run_cancel_persists_unknown_ssh_result(ssh, tmp_path):
    output = StringIO()
    model = ScriptedModel([ModelResponse(tool_calls=(ModelToolCall("ssh-stop", "run_remote_shell", {
        "command": ": park-for-cancel",
    }),))])
    server = RuntimeServer(output, data_directory=tmp_path / "data", model=model)
    try:
        _rpc(server, output, "initialize", {"protocolVersion": 1, "client": {"name": "eidos-desktop", "version": "0.5.7"}})
        saved = _rpc(server, output, "remoteConnections/add", {"connection": ssh.config.to_wire_dict()})["result"]
        target = saved["connections"][0]
        session = _rpc(server, output, "session/create", {"remoteConnectionId": target["id"]})["result"]
        run = _rpc(server, output, "run/start", {
            "sessionId": session["id"], "userInput": "Run the local SSH test fixture.",
            "modelId": "deepseek-v4-flash", "approvalMode": "full_access",
            "fullAccessConfirmation": "full-access-v1", "remoteFullAccessConnectionId": target["id"],
        })["result"]
        deadline = time.monotonic() + 5
        while not ssh.dispatched and time.monotonic() < deadline:
            time.sleep(0.01)
        assert len(ssh.dispatched) == 1
        stopped = _rpc(server, output, "run/cancel", {"runId": run["id"]})["result"]
        assert stopped["status"] == "canceled"
        assert stopped["reconciliationRequired"] is True
        result = server.store.connection.execute(
            "SELECT status, result_json FROM tool_calls WHERE tool_name = 'run_remote_shell'",
        ).fetchone()
        assert result["status"] == "canceled"
        payload = json.loads(result["result_json"])
        assert payload["code"] == "ssh_canceled"
        assert payload["reconciliationRequired"] is True
    finally:
        server.close()


@pytest.mark.integration
@pytest.mark.parametrize("origin", ["wake", "user_message"])
def test_team_wakes_cannot_use_a_leads_ssh_connection(ssh, tmp_path, origin):
    from eidos_runtime.db.repositories.runs import RunRepository
    from eidos_runtime.domain.teams import MemberModel, RosterDecision, TeamPostRequest, TeamProposal, TeamRunSettings
    from eidos_runtime.persistence.teams import LEAD, USER_ACTOR, Actor, PreparedMember, TeamRepository
    from eidos_runtime.runtime.run_resources import RunResources

    store = SessionStore(tmp_path / "data")
    store.initialize()
    try:
        repository = RemoteConnectionRepository(store.database)
        repository.add(ssh.config)
        session = SessionApplication(store, scan_text=lambda value: value).create(
            SessionCreateRequestDto(remoteConnectionId=repository.targets()[0].id),
        ).root
        lead, _ = store.create_run(session["id"], "Coordinate the team.", approval_mode="full_access")
        item = store.create_tool_item(lead["id"], 1, 0, "propose-team", "team_propose", "{}")
        teams = TeamRepository(store.database)
        proposal = TeamProposal(
            objective="Review a test fixture",
            members=[{"name": "reviewer", "brief": "Review the fixture", "role": "verifier"}],
            tasks=[{"key": "review", "title": "Review the fixture", "owner": "reviewer"}],
        )
        pending = teams.propose(lead["id"], item["id"], proposal)
        teams.decide(pending.id, str(uuid4()), RosterDecision(confirmed=True))
        settings = TeamRunSettings(
            model_id="deepseek-v4-flash", approval_mode="full_access", full_access_confirmation="full-access-v1",
        )
        team = teams.create_team(
            pending.id, lead["id"], settings, True,
            [PreparedMember(proposal.members[0], str(uuid4()), MemberModel(model_id=settings.model_id))],
            proposal.tasks,
        )
        assert store.claim_next_run_committed().value["id"] == lead["id"]
        with RunResources(store, lead["id"], store.read_run_extension_snapshot(lead["id"]),
                          async_kernel=ssh.kernel) as resources:
            assert "run_remote_shell" in {entry.spec.name for entry in resources.registry.entries}
        store.fail_run(lead["id"], "fixture_done")

        actor = USER_ACTOR if origin == "user_message" else Actor("member", "reviewer", team.members[0].id)
        teams.post(team.id, actor, TeamPostRequest(to=[LEAD], text="Fixture review is ready."))
        wakes = teams.ready_wakes()
        assert {value.target for value in wakes} == {LEAD, team.members[0].id}
        assert all(value.approval_mode == "manual" and value.full_access_confirmation is None for value in wakes)
        wake = next(value for value in wakes if value.target == LEAD)
        automatic, _ = teams.accept_wake(wake.wake_id, lambda connection: RunRepository(store.database).create_run(
            wake.session_id, "", queued=True, internal_input=True, approval_mode=wake.approval_mode,
            transaction_connection=connection,
        ))
        assert teams.automatic_origin(automatic["id"]) == origin
        assert store.claim_next_run_committed().value["id"] == automatic["id"]
        with RunResources(store, automatic["id"], store.read_run_extension_snapshot(automatic["id"]),
                          async_kernel=ssh.kernel) as resources:
            assert "run_remote_shell" not in {entry.spec.name for entry in resources.registry.entries}
            assert resources.tool_executor.full_access is False
        assert not ssh.dispatched
    finally:
        store.close()


@pytest.mark.integration
def test_remote_disconnect_is_persisted_without_replay_after_restart(ssh, tmp_path):
    data = tmp_path / "data"
    store = SessionStore(data)
    store.initialize()
    repository = RemoteConnectionRepository(store.database)
    repository.add(ssh.config)
    session = SessionApplication(store, scan_text=lambda text: text).create(
        SessionCreateRequestDto(remoteConnectionId=repository.targets()[0].id)
    ).root
    run, _ = store.create_run(session["id"], "Write once", approval_mode="full_access")
    try:
        model = ScriptedModel([
            ModelResponse(tool_calls=(ModelToolCall("ssh-drop", "run_remote_shell", {
                "command": "printf x >> drop-after-effect",
            }),)),
            ModelResponse(text="The remote result is unknown."),
        ])
        RuntimeEngine(store, model, lambda _: None, async_kernel=ssh.kernel).run(run["id"], Event())
        live = store.read_run(run["id"])
        assert live["status"] == "succeeded"
        assert live["reconciliationRequired"]
    finally:
        store.close()
    restarted = SessionStore(data)
    restarted.initialize()
    try:
        assert restarted.read_run(run["id"])["reconciliationRequired"]
        assert len(ssh.dispatched) == 1
        assert (ssh.root / "drop-after-effect").read_text() == "x"
        assert json.loads(restarted.connection.execute("SELECT result_json FROM tool_calls").fetchone()[0])[
            "reconciliationRequired"
        ]
    finally:
        restarted.close()



@pytest.mark.integration
def test_restart_recovers_approved_remote_intent_without_executing_it_again(ssh, tmp_path):
    data = tmp_path / "data"
    store = SessionStore(data)
    store.initialize()
    repository = RemoteConnectionRepository(store.database)
    repository.add(ssh.config)
    target = repository.targets()[0]
    session = SessionApplication(store, scan_text=lambda text: text).create(
        SessionCreateRequestDto(remoteConnectionId=target.id)
    ).root
    run, _ = store.create_run(session["id"], "Write once", approval_mode="full_access")
    command = "printf x >> remote-crash"
    try:
        step = store.increment_model_step(run["id"])
        tool = store.create_tool_item(run["id"], step, 0, "in-flight-ssh", "run_remote_shell", json.dumps({"command": command}))
        store.begin_durable_intent(tool["id"], preconditions={"remoteConnectionId": target.id}, approval_required=False)
        outcome = ssh.kernel.call(run_remote_command, ssh.target(), command, 4, Event(), lambda: True)
        assert outcome.code == "ok"
        # Simulate loss of Runtime immediately before committing the observed exit.
    finally:
        store.close()
    restarted = SessionStore(data)
    restarted.initialize()
    try:
        assert restarted.health_state == "ready"
        assert restarted.read_run(run["id"])["reconciliationRequired"] is True
        item = restarted.read_item(tool["id"])
        assert item["status"] == item["toolCall"]["status"] == "canceled"
        assert json.loads(item["toolCall"]["resultJson"])["reconciliationRequired"] is True
        assert len(ssh.dispatched) == 1
        assert (ssh.root / "remote-crash").read_text() == "x"
    finally:
        restarted.close()


@pytest.mark.integration
def test_recovered_human_approval_keeps_target_but_cannot_use_removed_connection(ssh, tmp_path):
    class InterruptedBeforeApproval(BaseException):
        pass

    data = tmp_path / "data"
    store = SessionStore(data)
    store.initialize()
    repository = RemoteConnectionRepository(store.database)
    repository.add(ssh.config)
    target = repository.targets()[0]
    session = SessionApplication(store, scan_text=lambda text: text).create(
        SessionCreateRequestDto(remoteConnectionId=target.id)
    ).root
    run, _ = store.create_run(session["id"], "Change remote file", approval_mode="manual")
    model = ScriptedModel([ModelResponse(tool_calls=(ModelToolCall("approval-ssh", "run_remote_shell", {
        "command": "printf x >> do-not-run",
    }),))])

    def pause(request, _cancel):
        assert request["remoteTarget"] == target.to_wire_dict()
        raise InterruptedBeforeApproval

    try:
        with pytest.raises(InterruptedBeforeApproval):
            RuntimeEngine(store, model, lambda _message: None, request_approval=pause,
                          async_kernel=ssh.kernel).run(run["id"], Event())
        assert ssh.dispatched == []
        repository.revoke(target.id)
    finally:
        store.close()

    restarted = SessionStore(data)
    restarted.initialize()
    confirmations = []

    def approve(request, _cancel):
        confirmations.append(request)
        return ApprovalDecision("approve")

    try:
        RuntimeEngine(restarted, ScriptedModel([ModelResponse(text="Connection removed")]),
                      lambda _message: None, request_approval=approve, async_kernel=ssh.kernel).run(run["id"], Event())
        assert len(confirmations) == 1
        assert confirmations[0]["remoteTarget"] == target.to_wire_dict()
        assert json.loads(restarted.connection.execute("SELECT result_json FROM tool_calls").fetchone()[0])[
            "code"
        ] == "ssh_connection_unavailable"
        assert ssh.dispatched == []
    finally:
        restarted.close()


def test_v58_upgrade_has_no_remote_binding_and_failure_rolls_back(tmp_path):
    directory = tmp_path / "data"
    directory.mkdir(mode=0o700)
    database = directory / DATABASE_NAME
    with sqlite3.connect(database) as connection:
        connection.executescript(V58_SCHEMA_SQL + "\nPRAGMA user_version=58;")
        connection.execute("INSERT INTO sessions (id, workspace_root, title, created_at, updated_at) VALUES ('s', '/workspace', 'old', 1, 1)")
    database.chmod(0o600)
    storage = SessionStore(directory)
    storage.initialize()
    try:
        assert storage.health_state == "ready"
        assert storage.connection.execute("PRAGMA user_version").fetchone()[0] == SCHEMA_VERSION
        assert storage.typed_runtime_repository().read_session("s").remote_connection_id is None
    finally:
        storage.close()
    with sqlite3.connect(":memory:") as connection:
        connection.executescript(V58_SCHEMA_SQL + "\nPRAGMA user_version=58;")
        connection.execute("ALTER TABLE sessions ADD COLUMN remote_connection_id TEXT")
        connection.commit()
        with pytest.raises(sqlite3.Error):
            migrate_remote_connections(connection)
        assert connection.execute("PRAGMA user_version").fetchone()[0] == 58
        assert connection.execute("SELECT name FROM sqlite_master WHERE name='remote_connections'").fetchone() is None


def test_remote_connection_protocol_fixture():
    fixture_path = Path(__file__).resolve().parents[2] / "protocol/fixtures/remote-connections-v1.json"
    fixture = json.loads(fixture_path.read_text())
    RemoteConnectionAddRequest.model_validate(fixture["add"])
    assert RemoteConnectionsResponse.model_validate_json(json.dumps(fixture["list"])).to_json_value() == fixture["list"]
    from eidos_runtime.protocol.methods import RunStartRequestDto
    from eidos_runtime.protocol.response_actions import RunReviseRequestDto

    for model, request in ((RunStartRequestDto, fixture["startFullAccess"]), (RunReviseRequestDto, fixture["reviseFullAccess"])):
        assert model.model_validate(request).remote_full_access_connection_id == fixture["create"]["remoteConnectionId"]
    assert SessionCreateRequestDto.model_validate(fixture["create"]).remote_connection_id == fixture["list"]["connections"][0]["id"]
