"""The Runtime's English: every translated source has one, and each conversation keeps its own language."""

import ast
import json
from pathlib import Path
import re
import string

import pytest

from eidos_runtime.domain.channels import CHANNEL_NAMES
from eidos_runtime.domain.web_search import PROVIDER_NAMES
from eidos_runtime.i18n import conversation_language, set_interface_language, speaking, t
from eidos_runtime.i18n.en import EN

ROOT = Path(__file__).resolve().parents[1] / "eidos_runtime"
CJK = re.compile(r"[　-〿一-鿿＀-￯]")


def _strings(node):
    """The constant sources a t() or msg() argument can evaluate to."""
    if isinstance(node, ast.Constant):
        if isinstance(node.value, str):
            yield node.value
    elif isinstance(node, ast.IfExp):
        yield from _strings(node.body)
        yield from _strings(node.orelse)
    else:
        for child in ast.iter_child_nodes(node):
            yield from _strings(child)


def _sources():
    for path in ROOT.rglob("*.py"):
        if path.relative_to(ROOT).parts[0] in {"resources", "i18n"}:
            continue
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Call) and getattr(node.func, "id", None) in {"t", "msg"} and node.args:
                yield from _strings(node.args[0])
    # Names the domain layer keeps, and texts held by bundled manifests.
    yield from CHANNEL_NAMES.values()
    yield from PROVIDER_NAMES.values()
    for manifest in ROOT.glob("resources/plugins/*/plugin.json"):
        plugin = json.loads(manifest.read_text(encoding="utf-8"))
        yield plugin["description"]
        yield plugin["extensions"]["com.openai"]["interface"]["displayName"]
    for skill in ROOT.glob("resources/skills/.system/*/SKILL.md"):
        yield from re.findall(r'^description:\s*"?(.*?)"?\s*$', skill.read_text(encoding="utf-8"), re.M)[:1]


def _fields(text):
    return sorted((name, spec or "") for _, name, spec, _ in string.Formatter().parse(text) if name is not None)


@pytest.fixture(autouse=True)
def interface():
    set_interface_language("zh-CN")
    yield
    set_interface_language("zh-CN")


def test_every_chinese_source_has_an_english_form():
    assert sorted({source for source in _sources() if CJK.search(source) and source not in EN}) == []


def test_english_forms_keep_the_placeholders():
    for source, english in EN.items():
        for form in english if isinstance(english, tuple) else (english,):
            assert _fields(form) == _fields(source), source
            assert not CJK.search(form), source


def test_text_follows_the_interface_unless_a_conversation_speaks():
    assert t("已停止") == "已停止"
    set_interface_language("en")
    assert t("已停止") == "Stopped"
    with speaking("zh-CN"):
        assert t("已停止") == "已停止"
    assert t("已停止") == "Stopped"


def test_counts_pick_the_english_form():
    with speaking("en"):
        assert t("已获取 {count} 个模型", count=1) == "Found 1 model"
        assert t("已获取 {count} 个模型", count=3) == "Found 3 models"


def test_an_unknown_source_is_kept():
    with speaking("en"):
        assert t("GitHub") == "GitHub"


@pytest.mark.parametrize(("text", "language"), [
    ("Remind me to pay the rent", "en"),
    ("提醒我交房租", "zh-CN"),
    ("把 README 改一下", "zh-CN"),
    ("Rename the 登录 page to Sign in", "en"),
    ("Can you open “周报” for me", "en"),
    ("ありがとう", "en"),
])
def test_a_message_sets_the_language_of_its_replies(text, language):
    assert conversation_language(text) == language


def test_a_short_message_continues_in_the_earlier_language():
    assert conversation_language("ok") == "zh-CN"
    assert conversation_language("ok", earlier=["Remind me to pay the rent"]) == "en"
    assert conversation_language("9am", earlier=["好", "明天提醒我开会"]) == "zh-CN"


def test_a_chosen_reply_language_wins():
    assert conversation_language("提醒我交房租", "en") == "en"
    assert conversation_language("Remind me", "zh-TW") == "zh-CN"
