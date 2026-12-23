from __future__ import annotations

from eidos_runtime.persistence.input_context import InputContextRepository
from eidos_runtime.extensions.skills import SelectedSkillSet

import hashlib
import sys
from typing import TYPE_CHECKING

from eidos_runtime.db.storage import SessionStore
from eidos_runtime.extensions.browser_plugin import BROWSER_PLUGIN_ID, BROWSER_SERVER_ID, BrowserLaunch
from eidos_runtime.infrastructure.browser_host import BrowserHost
from eidos_runtime.runtime.browser_launch import resolve_browser_launch
from eidos_runtime.extensions.plugins import PluginCatalog
from eidos_runtime.extensions.skill_dependencies import (
    SkillMcpDependencyDiagnostic,
    diagnose_skill_mcp_dependencies,
    render_skill_dependency_warning,
)
from eidos_runtime.extensions.skill_access import (
    SkillAccess,
    SkillAccessError,
)
from eidos_runtime.extensions.skills import (
    PROJECT_SKILL_CATALOG_SECTION,
    RetainedContextSection,
    SkillCatalog,
    SkillCatalogSnapshot,
    SkillReadError,
)
from eidos_runtime.runtime.tool_dispatcher import ToolDispatcher
from eidos_runtime.runtime.async_kernel import RuntimeAsyncKernel
from eidos_runtime.runtime.events import RuntimeEvents
from eidos_runtime.runtime.resource_registry import ResourceRegistry
from eidos_runtime.runtime.runtime_dependencies import (
    RuntimeDependencyCatalog,
    RuntimeDependencyCatalogError,
    RuntimeDependencyCoordinator,
)
if TYPE_CHECKING:
    from eidos_runtime.extensions.mcp import McpManager
    from eidos_runtime.runtime.hooks import HookService
from eidos_runtime.runtime.shell_process_manager import ShellProcessManager
from eidos_runtime.tools.registry import ToolRegistry, ToolRegistryEntry
from eidos_runtime.tools.search import deferred_tool_names, tool_search_entry
from eidos_runtime.domain.tool_allowlist import allowed_tool_patterns, tool_allowed
from eidos_runtime.tools.request_permissions import request_permissions_entry
from eidos_runtime.tools.memory import memory_entries
from eidos_runtime.tools.planning import planning_entries
from eidos_runtime.tools.collaboration import collaboration_entries
from eidos_runtime.persistence.collaboration import CollaborationRepository
from eidos_runtime.tools.read_tool_output import read_tool_output_entry
from eidos_runtime.persistence.remote_connections import RemoteConnectionRepository
from eidos_runtime.tools.remote_shell import RemoteShellAdapter, remote_shell_entry
from eidos_runtime.tools.read_session import read_session_entry
from eidos_runtime.tools.search_history import search_history_entry
from eidos_runtime.tools.declare_outputs import declare_outputs_entry
from eidos_runtime.tools.todos import todo_entry, todo_tool_enabled
from eidos_runtime.tools.web_fetch import web_fetch_entry
from eidos_runtime.tools.runtime_workspace import ToolExecutor
from eidos_runtime.tools.view_image import ViewImageRootAuthority, view_image_entry

if TYPE_CHECKING:
    from eidos_runtime.application.collaboration import CollaborationApplication


def _is_bundled_browser_tool(entry: ToolRegistryEntry) -> bool:
    # Eidos ships and classifies these tools itself, so they are always listed.
    return (
        entry.provenance.plugin_id == BROWSER_PLUGIN_ID
        and entry.provenance.server_id == BROWSER_SERVER_ID
    )


def __getattr__(name: str) -> object:
    if name == "McpManager":
        from eidos_runtime.extensions.mcp import McpManager

        return McpManager
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


class _InactiveMcpManager:
    """No-op MCP manager used when a Run has no authorized MCP servers."""

    def __init__(self) -> None:
        self.connections: list[object] = []

    def start(self) -> tuple[ToolRegistryEntry, ...]:
        return ()

    def hook_tool_name(self, server_id: str, tool_name: str) -> str | None:
        return None

    def refresh_if_changed(self) -> tuple[ToolRegistryEntry, ...] | None:
        return None

    def close(self) -> bool:
        return True


class RunResourceError(RuntimeError):
    pass


class RunResources:
    """Owns every Run-scoped tool and extension resource."""

    def __init__(
        self,
        store: SessionStore,
        run_id: str,
        extension_snapshot: dict[str, object],
        user_input: str = "",
        *,
        async_kernel: RuntimeAsyncKernel | None = None,
        mcp_sandbox: bool = True,
        resource_registry: ResourceRegistry | None = None,
        supports_images: bool = False,
        supports_custom_tools: bool = False,
        supports_tool_grammar: bool = False,
        runtime_dependency_catalog: RuntimeDependencyCatalog | None = None,
        events: RuntimeEvents | None = None,
        collaboration: CollaborationApplication | None = None,
        browser_host: BrowserHost | None = None,
    ) -> None:
        self.browser_host = browser_host
        self.collaboration = collaboration
        self.child_role = CollaborationRepository(store.database).child_role_for_run(run_id)
        self.is_child = self.child_role is not None
        self.store = store
        self.run_id = run_id
        self.extension_snapshot = extension_snapshot
        self.user_input = user_input
        self.mcp_sandbox = mcp_sandbox
        self.supports_images = supports_images
        self.supports_custom_tools = supports_custom_tools
        self.supports_tool_grammar = supports_tool_grammar
        self.async_kernel = async_kernel
        self.resources = resource_registry or ResourceRegistry()
        self.shell_process_manager = ShellProcessManager(
            self.resources,
            owner_run_id=run_id,
        )
        self.tool_executor: ToolExecutor | None = None
        self.skills: SkillCatalog | None = None
        self.mcp: McpManager | _InactiveMcpManager | None = None
        self.registry: ToolRegistry | None = None
        self.dispatcher: ToolDispatcher | None = None
        self.retained_context: tuple[RetainedContextSection, ...] = ()
        self.selected_skill_context: tuple[RetainedContextSection, ...] = ()
        self.skill_catalog_snapshot: SkillCatalogSnapshot | None = None
        self.skill_access: SkillAccess | None = None
        self.runtime_dependencies: RuntimeDependencyCoordinator | None = None
        self.runtime_dependency_catalog = runtime_dependency_catalog
        self.events = events
        self.skill_dependency_diagnostics: tuple[
            SkillMcpDependencyDiagnostic, ...
        ] = ()
        self._external_entries: tuple[ToolRegistryEntry, ...] = ()
        self._closed = False
        self.hooks: HookService | None = None

    def __enter__(self) -> "RunResources":
        try:
            workspace = self.store.workspace_for_run(self.run_id)
            self.tool_executor = ToolExecutor(
                workspace,
                supports_custom_tools=self.supports_custom_tools,
                supports_tool_grammar=self.supports_tool_grammar,
            )
            self.tool_executor.full_access = self.store.read_run(self.run_id).get("approvalMode") == "full_access"
            from eidos_runtime.workspace.reader import WorkspaceReader

            def check_workspace() -> None:
                for root in (workspace, *workspace.additional_roots):
                    with WorkspaceReader(root):
                        pass

            check_workspace()
            self.skills = SkillCatalog(PluginCatalog(self.store))
            mcp_manager_cls = globals().get("McpManager")
            if (
                mcp_manager_cls is not None
                or "eidos_runtime.extensions.mcp" in sys.modules
                or any(
                    server["available"]
                    for server in self.skills.plugins.list_mcp_servers()
                )
            ):
                if mcp_manager_cls is None:
                    from eidos_runtime.extensions.mcp import McpManager as mcp_manager_cls

                self.mcp = mcp_manager_cls(
                    self.skills.plugins,
                    self.extension_snapshot,
                    workspace.path,
                    additional_workspace_roots=tuple(root.path for root in workspace.additional_roots),
                    workspace_check=check_workspace,
                    async_kernel=self.async_kernel,
                    sandbox=self.mcp_sandbox and not self.tool_executor.full_access,
                    resource_registry=self.resources,
                    browser_launch=self._browser_launch,
                )
                self._external_entries = self.mcp.start()
            else:
                self.mcp = _InactiveMcpManager()
                self._external_entries = ()
            self.skill_catalog_snapshot = self.skills.catalog_snapshot(
                self.extension_snapshot
            )
            self.skill_access = SkillAccess.from_snapshot(
                self.skill_catalog_snapshot,
            )
            self.tool_executor.set_active_skill_roots(
                self.skill_access.active_roots
            )
            self.runtime_dependencies = RuntimeDependencyCoordinator.for_run(
                self.store,
                self.run_id,
                catalog=self.runtime_dependency_catalog,
                skills=self.skills,
                skill_snapshot=self.skill_catalog_snapshot,
                events=self.events,
            )
            self._set_registry()
            # A Run whose allowlist withholds skill_read cannot load a Skill, so it is
            # not told which Skills exist.
            if self.registry is not None and "skill_read" in self.registry.names:
                project_catalog = self.skills.render_project_catalog(self.skill_catalog_snapshot)
                self.retained_context = (
                    self.skills.render_catalog(self.skill_catalog_snapshot),
                    *((project_catalog,) if project_catalog is not None else ()),
                )
            self._select_skills(self.user_input, turn_id=self.run_id)
            self._refresh_skill_dependency_diagnostics()
            self._set_registry()
            self._activate_selected_sources()
            return self
        except SkillReadError as error:
            self.close()
            raise RunResourceError(
                "SKILL_REFERENCE_AMBIGUOUS"
                if str(error) == "skill_reference_ambiguous"
                else "SKILL_SNAPSHOT_INVALID"
            ) from None
        except SkillAccessError as error:
            self.close()
            raise RunResourceError("SKILL_SNAPSHOT_INVALID") from error
        except Exception:
            self.close()
            raise

    def refresh(self, new_inputs: tuple[str, ...] = ()) -> None:
        if self.mcp is None:
            raise RuntimeError("run resources are not started")
        try:
            entries = self.mcp.refresh_if_changed()
            if entries is not None:
                self._external_entries = entries
            if new_inputs:
                added = "\n".join(new_inputs)
                self.user_input = added
                self._select_skills(
                    added,
                    turn_id=(
                        f"{self.run_id}:"
                        f"{hashlib.sha256(added.encode('utf-8')).hexdigest()}"
                    ),
                )
            self._refresh_skill_dependency_diagnostics()
            self._set_registry()
        except SkillReadError as error:
            raise RunResourceError(
                "SKILL_REFERENCE_AMBIGUOUS"
                if str(error) == "skill_reference_ambiguous"
                else "SKILL_SNAPSHOT_INVALID"
            ) from None

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.shell_process_manager.close()
        finally:
            try:
                if self.mcp is not None:
                    self.mcp.close()
            finally:
                if self.tool_executor is not None:
                    self.tool_executor.close()

    def __exit__(self, *_error: object) -> None:
        self.close()

    def _browser_launch(self) -> BrowserLaunch:
        """Resolve verified Playwright MCP inputs and the shared Chrome endpoint."""
        session = self.store.read_session(str(self.store.read_run(self.run_id)["sessionId"]))
        title = session.get("title") if session is not None else None
        return resolve_browser_launch(
            self.store, self.browser_host, self.runtime_dependency_catalog,
            session_title=title if isinstance(title, str) else None,
        )

    def _set_registry(
        self, external_entries: tuple[ToolRegistryEntry, ...] | None = None
    ) -> None:
        if (
            self.tool_executor is None
            or self.skills is None
            or self.skill_catalog_snapshot is None
        ):
            raise RuntimeError("run resources are not started")
        if external_entries is not None:
            self._external_entries = external_entries
        image_entry = (
            view_image_entry(
                supports_images=True,
                authority=self.image_authority,
            )
            if self.supports_images
            else None
        )
        memory_access = self.store.database.memory.access(str(self.store.read_run(self.run_id)["sessionId"]))
        from eidos_runtime.persistence.automations import AutomationRepository
        from eidos_runtime.tools.automation import automation_entry
        from eidos_runtime.persistence.channels import ChannelRepository
        channel_origin = ChannelRepository(self.store.database).origin(self.run_id)
        automation_origin = AutomationRepository(self.store.database).origin(self.run_id)
        automation_tools = ()
        from eidos_runtime.persistence.goals import GoalRepository
        from eidos_runtime.tools.goal import goal_entry
        goals = GoalRepository(self.store.database)
        goal = goals.for_run(self.run_id).goal
        goal_origin = self.store.read_run(self.run_id).get("goalOrigin")
        automatic_goal = isinstance(goal_origin, dict) and goal_origin.get("trigger") != "user_input"
        goal_tools = (goal_entry(goals),) if (not self.is_child and goal is not None
            and goal.status == "active" and self.store.read_run(self.run_id).get("workMode", "execute") == "execute") else ()
        from eidos_runtime.persistence.teams import TeamRepository
        from eidos_runtime.tools.team import team_entries, tool_names_for
        team_repository = TeamRepository(self.store.database)
        team_role = team_repository.role_for_run(self.run_id)
        team_member = team_role is not None and team_role.role == "member"
        team_app = getattr(self.collaboration, "teams", None) if self.collaboration else None
        team_tools = team_entries(team_app, tool_names_for(team_role)) if team_app is not None else ()
        if team_app is not None and team_role is not None and team_role.role == "lead" and self.collaboration.workspaces is not None:
            from eidos_runtime.tools.agent_integration import team_integration_entry
            team_tools = (*team_tools, team_integration_entry(self.tool_executor, self.collaboration.workspaces, self.run_id, team_app))
        if team_member:
            goal_tools = ()
        if self.store.automations is not None and not self.is_child and not team_member and channel_origin is None:
            if automation_origin is None:
                automation_tools = (automation_entry(self.store.automations),)
            else:
                task = self.store.automations.repository.read(automation_origin.automation_id)
                if task.status == "ACTIVE" and task.kind == "cron":
                    automation_tools = (automation_entry(self.store.automations, self_pause_only=True),)
        from eidos_runtime.tools.agent_integration import agent_integration_entry
        from eidos_runtime.infrastructure.secret_files import SecretFiles
        from eidos_runtime.persistence.web_search import WebSearchRepository
        from eidos_runtime.tools.web_search import web_search_entry
        search_snapshot = WebSearchRepository(self.store.database).snapshot(self.run_id)
        search_tools = ()
        directory = self.store.database.data_directory
        if search_snapshot is not None and directory is not None and self.async_kernel is not None:
            secrets = SecretFiles(directory / "web-search-secrets")
            try:
                secrets.read(search_snapshot.credential_ref)
            except (OSError, ValueError):
                pass
            else:
                search_tools = (web_search_entry(search_snapshot, secrets),)
        remote_tools: tuple[ToolRegistryEntry, ...] = ()
        if (self.async_kernel is not None and not self.is_child and not team_member
                and channel_origin is None and automation_origin is None and not automatic_goal
                and team_repository.automatic_origin(self.run_id) is None):
            remote_repository = RemoteConnectionRepository(self.store.database)
            session = self.store.typed_runtime_repository().read_session(
                str(self.store.read_run(self.run_id)["sessionId"])
            )
            if session is not None and session.remote_connection_id is not None:
                target = remote_repository.read(session.remote_connection_id)
                if target is not None:
                    remote_tools = (remote_shell_entry(RemoteShellAdapter(
                        target, remote_repository, self.async_kernel,
                    )),)
        from eidos_runtime.persistence.personal_turns import PersonalTurnRepository
        from eidos_runtime.tools.personal_followup import follow_up_entry
        personal = PersonalTurnRepository(self.store.database).is_personal(self.run_id)
        base = ToolRegistry.build(
            builtin_entries=(
                *((follow_up_entry(),) if personal else ()),
                *automation_tools,
                *goal_tools,
                *team_tools,
                *search_tools,
                *((web_fetch_entry(),) if self.async_kernel is not None else ()),
                *remote_tools,
                *self.tool_executor.registry.entries,
                read_tool_output_entry(self.store, self.run_id, self.shell_process_manager),
                search_history_entry(self.store.database, self.run_id),
                # Channel, child and team Runs never read another Session.
                *((read_session_entry(self.store.database, self.run_id),)
                  if not self.is_child and not team_member and channel_origin is None else ()),
                declare_outputs_entry(self.tool_executor.workspace),
                # Only a top-level execution Run watched in Desktop has a step list; channel
                # senders never see the tray.
                *((todo_entry(),) if todo_tool_enabled() and not self.is_child and not team_member
                  and channel_origin is None
                  and self.store.read_run(self.run_id).get("workMode", "execute") == "execute" else ()),
                *((request_permissions_entry(),) if not self.tool_executor.full_access else ()),
                *memory_entries(
                    child=self.is_child,
                    read_enabled=memory_access.read_enabled,
                    write_enabled=memory_access.writable and automation_origin is None and channel_origin is None and not automatic_goal
                    and not team_member,
                ),
                *(collaboration_entries(self.collaboration, child=self.is_child) if self.collaboration else ()),
                *((agent_integration_entry(self.tool_executor, self.collaboration.workspaces, self.run_id),)
                  if self.collaboration and self.collaboration.workspaces is not None and not self.is_child else ()),
                *planning_entries(include_plan=self.store.read_run(self.run_id).get("workMode") == "plan"),
                *self.skills.tool_entries(
                    self.skill_catalog_snapshot,
                    activate_model_read=self.activate_skill_model_read,
                ),
                *((image_entry,) if image_entry is not None else ()),
            ),
            external_entries=self._external_entries,
        )
        if team_member:
            # Members ask the user through the team board; the lead owns plans and permissions.
            base = ToolRegistry(tuple(entry for entry in base.entries
                                      if entry.spec.name not in {"request_permissions", "request_user_input", "write_plan"}))
        if self.is_child:
            # Built-in roles specialize the assignment, not the Run's authority.
            # Coordination and direct permission expansion stay with the parent.
            base = ToolRegistry(tuple(
                entry for entry in base.entries
                if entry.spec.name not in {"request_permissions", "request_user_input", "write_plan"}
                and (entry.provenance.source_id != "eidos.collaboration" or entry.spec.name == "send_message")
            ))
        allowed = allowed_tool_patterns(self.extension_snapshot)
        if allowed is not None:
            # The model sees only the tools this Run was admitted with; anything else
            # is an unknown tool to the dispatcher.
            base = ToolRegistry(
                tuple(entry for entry in base.entries if tool_allowed(entry.spec.name, allowed)),
                quarantined=base.quarantined,
            )
        deferred = deferred_tool_names(base.entries, always_listed=_is_bundled_browser_tool)
        if deferred:
            # Past the activation budget, connected tools are found through tool_search
            # instead of being sent with every request.
            searchable = tuple(entry for entry in base.entries if entry.spec.name in deferred)
            base = ToolRegistry(
                (*base.entries, tool_search_entry(searchable)),
                quarantined=base.quarantined,
                deferred_names=deferred,
            )
        self.registry = base
        self.dispatcher = ToolDispatcher(self.registry)

    def _activate_selected_sources(self) -> None:
        """List the unlisted tools of a plugin or MCP server the user attached to this Run."""
        if self.registry is None:
            return
        unlisted = tuple(
            entry for entry in self.registry.entries if self.registry.is_deferred(entry.spec.name)
        )
        if not unlisted:
            return
        selections = InputContextRepository(self.store.database).for_run(self.run_id)
        plugins = {
            value.selection_id for value in selections
            if value.reference.kind == "plugin" and value.selection_id is not None
        }
        servers = {
            (value.plugin_id, value.selection_id) for value in selections
            if value.reference.kind == "mcp" and value.selection_id is not None
        }
        names = tuple(
            entry.spec.name for entry in unlisted
            if entry.provenance.plugin_id in plugins
            or (entry.provenance.plugin_id, entry.provenance.server_id) in servers
        )
        if names:
            self.store.activate_tools(self.run_id, names)

    def _select_skills(self, user_input: str, *, turn_id: str) -> None:
        if self.skills is None or self.skill_catalog_snapshot is None:
            raise RuntimeError("run resources are not started")
        explicit_ids = {
            value.selection_id for value in InputContextRepository(self.store.database).for_run(self.run_id)
            if value.reference.kind == "skill" and value.selection_id is not None
        }
        selected = self.skills.select_explicit(
            self.skill_catalog_snapshot, turn_id, user_input, preferred=frozenset(explicit_ids),
        )
        if explicit_ids:
            available = {str(entry["qualifiedId"]) for entry in self.skills.catalog(self.skill_catalog_snapshot)}
            if not explicit_ids.issubset(available):
                raise SkillReadError("skill_unavailable")
            selected = SelectedSkillSet(turn_id=turn_id, selected_qualified_ids=tuple(sorted(
                set(selected.selected_qualified_ids) | explicit_ids
            )))
        for qualified_id in selected.selected_qualified_ids:
            self._acquire_skill_lease(qualified_id)
        sections: list[RetainedContextSection] = []
        for qualified_id in selected.selected_qualified_ids:
            try:
                rendered = self.skills.render_selected(
                    self.skill_catalog_snapshot,
                    SelectedSkillSet(turn_id=turn_id, selected_qualified_ids=(qualified_id,)),
                )
                if self.skill_access is not None:
                    self.skill_access.activate_explicit(qualified_id)
                sections.extend(rendered)
            except (SkillReadError, SkillAccessError) as error:
                if isinstance(error, SkillReadError) and str(error) != "skill_snapshot_invalid":
                    raise
                # SKILL.md changed after the Run fixed its catalog. The selected
                # instructions are not injected, but the Run continues; skill_read
                # reports the change to the model and the next Run snapshots it.
                continue
            self._bind_skill(qualified_id)
        self.selected_skill_context = tuple(sections)

    def activate_skill_model_read(self, qualified_id: str):
        if self.skill_access is None:
            raise RuntimeError("run resources are not started")
        self._acquire_skill_lease(qualified_id)
        record = self.skill_access.activate_model_read(qualified_id)
        self._bind_skill(qualified_id)
        self._refresh_skill_dependency_diagnostics()
        return record

    def _acquire_skill_lease(self, qualified_id: str) -> None:
        if self.skill_catalog_snapshot is None or not any(
            entry.qualified_id == qualified_id for entry in self.skill_catalog_snapshot.entries
        ):
            raise SkillReadError('skill_unavailable')
        try:
            self.store.acquire_skill_lease(self.run_id, qualified_id)
        except ValueError as error:
            raise SkillReadError(str(error)) from error

    def image_authority(self) -> ViewImageRootAuthority:
        if self.skill_access is None:
            raise RuntimeError("run resources are not started")
        workspace = self.store.workspace_for_run(self.run_id)
        return ViewImageRootAuthority.from_skill_access(
            workspace.path,
            self.skill_access,
            workspace_identities=(workspace, *workspace.additional_roots),
        )

    def _refresh_skill_dependency_diagnostics(self) -> None:
        if (
            self.skills is None
            or self.skill_catalog_snapshot is None
            or self.skill_access is None
        ):
            return
        self.skill_dependency_diagnostics = diagnose_skill_mcp_dependencies(
            self.skills,
            self.skill_catalog_snapshot,
            tuple(record.qualified_id for record in self.skill_access.records()),
            self.skills.plugins.list_mcp_servers(),
            self.extension_snapshot,
        )
        warning = render_skill_dependency_warning(
            self.skill_dependency_diagnostics
        )
        runtime_warning = (
            self.runtime_dependencies.skill_dependency_warning(
                tuple(record.qualified_id for record in self.skill_access.records())
            )
            if self.runtime_dependencies is not None
            else None
        )
        catalog_context = tuple(
            section
            for section in self.retained_context
            if section.section_id in {"skill-catalog", PROJECT_SKILL_CATALOG_SECTION}
        )
        self.retained_context = (
            *catalog_context,
            *((warning,) if warning is not None else ()),
            *((runtime_warning,) if runtime_warning is not None else ()),
        )

    def _bind_skill(self, qualified_id: str) -> None:
        if self.runtime_dependencies is None:
            return
        try:
            self.runtime_dependencies.binding_for_skill(qualified_id)
        except RuntimeDependencyCatalogError:
            # An invalid or missing Skill declaration is model-visible when
            # its script is attempted. It must not fail the whole Run.
            return
