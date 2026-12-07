from __future__ import annotations

import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from eidos_runtime.db.storage import SessionStore  # noqa: E402
from eidos_runtime.extensions import skills as skills_module  # noqa: E402
from eidos_runtime.extensions.plugins import PluginCatalog  # noqa: E402
from eidos_runtime.extensions.skill_management import SkillManagement  # noqa: E402
from eidos_runtime.extensions.skills import SkillCatalog, SkillReadError  # noqa: E402
from eidos_runtime.model.client import ModelResponse, ScriptedModel  # noqa: E402
from eidos_runtime.model.instructions import (  # noqa: E402
    PROJECT_RULE_AUTHORITY,
    InstructionResolver,
)
from eidos_runtime.protocol.schemas import RunExtensionSnapshotDto  # noqa: E402
from eidos_runtime.protocol.server import RuntimeServer  # noqa: E402
from eidos_runtime.runtime.engine import RuntimeEngine  # noqa: E402
from eidos_runtime.runtime.resolution import (  # noqa: E402
    RuleResolutionSnapshot,
    RuleSourceSnapshot,
)


def _write_skill(root: Path, name: str, body: str = "Follow the steps.", *, declared: str | None = None) -> Path:
    directory = root / name
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "SKILL.md").write_text(
        f"---\nname: {declared or name}\ndescription: {name} skill.\n---\n{body}\n",
        encoding="utf-8",
    )
    return directory


def _rule_snapshot(content: str) -> RuleResolutionSnapshot:
    encoded = content.encode("utf-8")
    return RuleResolutionSnapshot.create(
        workspace_root="/workspace", cwd="/workspace", budget_bytes=32 * 1024,
        used_bytes=len(encoded),
        rules=(RuleSourceSnapshot(
            absolute_path="/workspace/AGENTS.md", relative_path="AGENTS.md", filename="AGENTS.md",
            content=content, content_hash=hashlib.sha256(encoded).hexdigest(),
            byte_count=len(encoded), included_byte_count=len(encoded),
            directory_level=0, selection_reason="compatibility_fallback",
        ),),
        shadowed=(), warnings=(),
    )


class ProjectSkillCatalogTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="eidos-project-skills-")
        root = Path(self.temporary.name).resolve()
        self.data = root / "data"
        self.data.mkdir(mode=0o700)
        self.workspace = root / "workspace"
        self.workspace.mkdir()
        self.outside = root / "outside"
        self.outside.mkdir()
        self.project_skills = self.workspace / ".eidos" / "skills"
        self.user_skills = self.data / "skills"
        self.store = SessionStore(self.data)
        self.store.initialize()
        getattr(skills_module, "_TREE_HASH_CACHE", {}).clear()

    def tearDown(self) -> None:
        self.store.close()
        self.temporary.cleanup()

    def _catalog(self) -> SkillCatalog:
        return SkillCatalog(PluginCatalog(self.store))

    def _project_ids(self, snapshot: dict[str, object]) -> set[str]:
        return {value for value in snapshot["skillCatalogIds"] if value.startswith("project:")}

    def test_run_snapshot_reads_project_skills_of_its_workspace_only(self) -> None:
        _write_skill(self.project_skills, "deploy", "Run the deploy checklist.")
        catalog = self._catalog()

        snapshot = catalog.extension_snapshot(self.workspace)

        self.assertEqual({"project:deploy"}, self._project_ids(snapshot))
        self.assertEqual(set(), self._project_ids(catalog.extension_snapshot()))
        # A stored Run maps its snapshot through the closed Run DTO.
        RunExtensionSnapshotDto.model_validate(json.loads(json.dumps(snapshot)))
        frozen = catalog.catalog_snapshot(snapshot)
        self.assertIn("Run the deploy checklist.", catalog.read_skill(frozen, "project:deploy")["content"])

    def test_project_catalog_is_user_guidance_apart_from_installed_skills(self) -> None:
        _write_skill(self.user_skills, "personal")
        _write_skill(self.project_skills, "deploy")
        catalog = self._catalog()
        frozen = catalog.catalog_snapshot(catalog.extension_snapshot(self.workspace))

        installed = catalog.render_catalog(frozen)
        project = catalog.render_project_catalog(frozen)

        self.assertEqual("developer", installed.role)
        self.assertIn("user:personal", installed.content)
        self.assertNotIn("project:deploy", installed.content)
        assert project is not None
        self.assertEqual(("project-skill-catalog", "user"), (project.section_id, project.role))
        self.assertIn('<skill name="project:deploy">', project.content)
        self.assertNotIn("user:personal", project.content)
        self.assertIsNone(catalog.render_project_catalog(catalog.catalog_snapshot(catalog.extension_snapshot())))

    def test_unusable_project_directories_leave_only_project_skills_out(self) -> None:
        _write_skill(self.user_skills, "personal")
        catalog = self._catalog()
        # No .eidos at all.
        self.assertEqual(set(), self._project_ids(catalog.extension_snapshot(self.workspace)))

        # .eidos linked out of the workspace.
        _write_skill(self.outside / "skills", "escaped")
        (self.workspace / ".eidos").symlink_to(self.outside, target_is_directory=True)
        snapshot = catalog.extension_snapshot(self.workspace)
        self.assertEqual(set(), self._project_ids(snapshot))
        self.assertIn("user:personal", snapshot["skillCatalogIds"])

        # A real .eidos whose skills directory is a link.
        (self.workspace / ".eidos").unlink()
        (self.workspace / ".eidos").mkdir()
        (self.workspace / ".eidos" / "skills").symlink_to(self.outside / "skills", target_is_directory=True)
        self.assertEqual(set(), self._project_ids(catalog.extension_snapshot(self.workspace)))

        # Inside a real skills directory, linked and invalid Skills are skipped.
        (self.workspace / ".eidos" / "skills").unlink()
        _write_skill(self.project_skills, "deploy")
        _write_skill(self.project_skills, "renamed", declared="other-name")
        (self.project_skills / "linked").symlink_to(self.outside / "skills" / "escaped", target_is_directory=True)
        self.assertEqual({"project:deploy"}, self._project_ids(catalog.extension_snapshot(self.workspace)))

    def test_codex_and_claude_code_skill_directories_are_project_skills(self) -> None:
        _write_skill(self.project_skills, "deploy", "Eidos deploy.")
        _write_skill(self.workspace / ".agents" / "skills", "deploy", "Codex deploy.")
        _write_skill(self.workspace / ".agents" / "skills", "review", "Codex review.")
        _write_skill(self.workspace / ".claude" / "skills", "review", "Claude review.")
        claude_only = self.workspace / ".claude" / "skills" / "triage"
        claude_only.mkdir(parents=True)
        # Claude Code frontmatter: no name, plus keys Eidos does not use.
        (claude_only / "SKILL.md").write_text(
            "---\ndescription: Triage issues.\nallowed-tools: Read, Grep\n"
            "disable-model-invocation: true\n---\nLabel the issue.\n",
            encoding="utf-8",
        )
        catalog = self._catalog()

        snapshot = catalog.extension_snapshot(self.workspace)
        frozen = catalog.catalog_snapshot(snapshot)

        self.assertEqual({"project:deploy", "project:review", "project:triage"}, self._project_ids(snapshot))
        # For a name in several directories, .eidos wins over .agents over .claude.
        self.assertIn("Eidos deploy.", catalog.read_skill(frozen, "project:deploy")["content"])
        self.assertIn("Codex review.", catalog.read_skill(frozen, "project:review")["content"])
        self.assertIn("Label the issue.", catalog.read_skill(frozen, "project:triage")["content"])
        project = catalog.render_project_catalog(frozen)
        assert project is not None
        self.assertIn(".claude/skills", project.content)

    def test_a_linked_claude_directory_leaves_only_its_skills_out(self) -> None:
        _write_skill(self.workspace / ".agents" / "skills", "review")
        _write_skill(self.outside / "skills", "escaped")
        (self.workspace / ".claude").symlink_to(self.outside, target_is_directory=True)

        snapshot = self._catalog().extension_snapshot(self.workspace)

        self.assertEqual({"project:review"}, self._project_ids(snapshot))

    def test_project_skills_only_take_room_installed_skills_leave(self) -> None:
        _write_skill(self.user_skills, "personal")
        for name in ("alpha", "beta", "gamma"):
            _write_skill(self.project_skills, name)
        installed = len(self._catalog().extension_snapshot()["skillCatalogIds"])

        with patch.object(skills_module, "MAX_SKILLS", installed + 1):
            snapshot = self._catalog().extension_snapshot(self.workspace)

        self.assertEqual({"project:alpha"}, self._project_ids(snapshot))
        self.assertIn("user:personal", snapshot["skillCatalogIds"])

    def test_bare_name_prefers_the_picked_skill_then_the_project_skill(self) -> None:
        _write_skill(self.user_skills, "deploy", "Personal deploy.")
        _write_skill(self.project_skills, "deploy", "Project deploy.")
        catalog = self._catalog()
        frozen = catalog.catalog_snapshot(catalog.extension_snapshot(self.workspace))

        typed = catalog.select_explicit(frozen, "turn-1", "Use $deploy")
        picked = catalog.select_explicit(frozen, "turn-2", "Use $deploy", preferred=frozenset({"user:deploy"}))
        qualified = catalog.select_explicit(frozen, "turn-3", "Use @user:deploy")

        self.assertEqual(("project:deploy",), typed.selected_qualified_ids)
        self.assertEqual(("user:deploy",), picked.selected_qualified_ids)
        self.assertEqual(("user:deploy",), qualified.selected_qualified_ids)

    def test_frozen_catalog_survives_restart_and_rejects_edited_instructions(self) -> None:
        _write_skill(self.project_skills, "deploy", "Original steps.")
        saved = json.loads(json.dumps(self._catalog().extension_snapshot(self.workspace)))
        _write_skill(self.project_skills, "later")

        restarted = self._catalog()
        frozen = restarted.catalog_snapshot(saved)
        self.assertNotIn("project:later", {entry.qualified_id for entry in frozen.entries})
        self.assertIn("Original steps.", restarted.read_skill(frozen, "project:deploy")["content"])

        _write_skill(self.project_skills, "deploy", "Edited steps.")
        edited = self._catalog()
        with self.assertRaises(SkillReadError):
            edited.read_skill(edited.catalog_snapshot(saved), "project:deploy")

    def test_same_name_in_two_workspaces_keeps_each_workspace_content(self) -> None:
        other = self.workspace.parent / "other"
        _write_skill(self.project_skills, "deploy", "Workspace A steps.")
        _write_skill(other / ".eidos" / "skills", "deploy", "Workspace B steps.")
        catalog = self._catalog()

        first = catalog.catalog_snapshot(catalog.extension_snapshot(self.workspace))
        second = catalog.catalog_snapshot(catalog.extension_snapshot(other))

        self.assertIn("Workspace A steps.", catalog.read_skill(first, "project:deploy")["content"])
        self.assertIn("Workspace B steps.", catalog.read_skill(second, "project:deploy")["content"])

    def test_listing_shows_project_skills_for_their_workspace_without_settings_state(self) -> None:
        _write_skill(self.project_skills, "deploy", "Run the deploy checklist.")
        manager = SkillManagement(self._catalog())

        listed = {skill.qualified_id: skill for skill in manager.list(self.workspace)}

        self.assertEqual(("project", True, True), (
            listed["project:deploy"].source_kind, listed["project:deploy"].enabled,
            listed["project:deploy"].available,
        ))
        self.assertNotIn("project:deploy", {skill.qualified_id for skill in manager.list()})
        self.assertIn("Run the deploy checklist.", manager.detail("project:deploy", self.workspace).body)
        with self.assertRaises(SkillReadError):
            manager.detail("project:deploy")
        with self.assertRaises(SkillReadError):
            manager.set_enabled("project:deploy", False)
        with self.assertRaises(SkillReadError):
            manager.remove("project:deploy")
        self.assertTrue(os.path.isdir(self.project_skills / "deploy"))


class ProjectSkillInstructionTests(unittest.TestCase):
    def test_project_catalog_follows_project_rules_with_their_authority(self) -> None:
        catalog = skills_module.RetainedContextSection(
            section_id="skill-catalog", version="1", role="developer", source="skill-catalog",
            content="Available Skills\n<available_skills>\n</available_skills>",
        )
        project = skills_module.RetainedContextSection(
            section_id="project-skill-catalog", version="1", role="user", source=".eidos/skills",
            content='Project Skills\n<available_skills>\n  <skill name="project:deploy">',
        )

        resolved = InstructionResolver().resolve(
            rule_snapshot=_rule_snapshot("Keep changes focused."),
            skill_catalog_context=catalog,
            project_skill_catalog_context=project,
        )

        ids = [layer.id for layer in resolved.layers]
        self.assertEqual(ids.index("project-rule:AGENTS.md") + 1, ids.index("project-skill-catalog"))
        layer = resolved.layers[ids.index("project-skill-catalog")]
        self.assertEqual(("user", PROJECT_RULE_AUTHORITY, ".eidos/skills"), (layer.role, layer.authority, layer.source))
        self.assertNotIn("project:deploy", resolved.system_text)

    def test_project_catalog_must_be_user_guidance(self) -> None:
        developer = skills_module.RetainedContextSection(
            section_id="project-skill-catalog", version="1", role="developer", source=".eidos/skills",
            content="Project Skills",
        )
        with self.assertRaises(ValueError):
            InstructionResolver().resolve(project_skill_catalog_context=developer)


class ProjectSkillRunTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="eidos-project-skill-run-")
        root = Path(self.temporary.name).resolve()
        self.data = root / "data"
        self.data.mkdir(mode=0o700)
        self.workspace = root / "workspace"
        self.workspace.mkdir()
        self.store = SessionStore(self.data)
        self.store.initialize()
        getattr(skills_module, "_TREE_HASH_CACHE", {}).clear()

    def tearDown(self) -> None:
        self.store.close()
        self.temporary.cleanup()

    def test_run_lists_project_skills_beside_project_rules_and_loads_a_named_one(self) -> None:
        _write_skill(self.workspace / ".eidos" / "skills", "deploy", "Run the deploy checklist.")
        snapshot = SkillCatalog(PluginCatalog(self.store)).extension_snapshot(self.workspace)
        session = self.store.create_session(str(self.workspace))
        run, _ = self.store.create_run(session["id"], "Use $deploy", extension_snapshot=snapshot)
        model = ScriptedModel([ModelResponse(text="done")])

        RuntimeEngine(self.store, model, lambda _message: None).run(run["id"], threading.Event())

        self.assertEqual("succeeded", self.store.read_run(run["id"])["status"])
        context = model.contexts[0]
        catalog = next(item for item in context if item.get("sectionId") == "project-skill-catalog")
        self.assertIn('<skill name="project:deploy">', catalog["content"])
        selected = next(item for item in context if item.get("sectionId") == "selected-skill:project:deploy")
        self.assertIn("Run the deploy checklist.", selected["content"])
        self.assertNotIn("project:deploy", model.instructions_history[0])



class ProjectSkillProtocolTests(unittest.TestCase):
    def test_skill_list_and_detail_read_the_session_or_draft_project_skills(self) -> None:
        with tempfile.TemporaryDirectory(prefix="eidos-project-skill-rpc-") as directory:
            root = Path(directory).resolve()
            data = root / "data"
            data.mkdir(mode=0o700)
            workspace = root / "workspace"
            drafted = root / "drafted"
            _write_skill(workspace / ".eidos" / "skills", "deploy", "Run the deploy checklist.")
            _write_skill(drafted / ".eidos" / "skills", "release", "Cut the release.")
            output = io.StringIO()
            server = RuntimeServer(output, data, ScriptedModel([]))

            def call(method: str, params: dict[str, object]) -> dict[str, object]:
                identifier = f"client-{len(output.getvalue())}"
                server.handle({"jsonrpc": "2.0", "id": identifier, "method": method, "params": params})
                for line in output.getvalue().splitlines():
                    message = json.loads(line)
                    if message.get("id") == identifier:
                        self.assertNotIn("error", message, message)
                        return message["result"]
                raise AssertionError(f"{method} returned no response")

            def project_kinds(params: dict[str, object]) -> dict[str, str]:
                return {
                    skill["qualifiedId"]: skill["sourceKind"]
                    for skill in call("skill/list", params)["skills"]
                    if skill["qualifiedId"].startswith("project:")
                }

            try:
                call("initialize", {"client": {"name": "test", "version": "1"}, "protocolVersion": 1})
                session_id = call("session/create", {"workspaceRoot": str(workspace)})["id"]
                projectless_id = call("session/create", {})["id"]
                project_id = call("project/create", {"workspaceRoot": str(drafted)})["id"]

                self.assertEqual({"project:deploy": "project"}, project_kinds({"sessionId": session_id}))
                self.assertEqual({}, project_kinds({}))
                self.assertEqual({}, project_kinds({"sessionId": projectless_id}))
                self.assertEqual({"project:release": "project"}, project_kinds({
                    "sessionId": "draft-00000000-0000-4000-8000-000000000000", "projectId": project_id,
                }))
                detail = call("skill/detail", {"qualifiedId": "project:deploy", "sessionId": session_id})
                self.assertIn("Run the deploy checklist.", detail["body"])
            finally:
                server.close()


if __name__ == "__main__":
    unittest.main()
