"""Text the Runtime writes itself, in Chinese or English. The Chinese source is the key, as in Desktop.

Two languages are in play. The interface language belongs to what Desktop shows, such as approval
titles and failure reasons. What is written into a chat or sent out follows the language of that
conversation instead, set with ``speaking`` for the duration of the work.
"""
from __future__ import annotations

import re
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import date
from typing import Literal

from eidos_runtime.i18n.en import EN

Language = Literal["zh-CN", "en"]

_interface: Language = "zh-CN"
_conversation: ContextVar[Language | None] = ContextVar("eidos_conversation_language", default=None)

_KANA_OR_HANGUL = re.compile(r"[぀-ヿ가-힯]")
_HAN = re.compile(r"[㐀-鿿]")
_LATIN_WORD = re.compile(r"[A-Za-z]+(?:['’][A-Za-z]+)?")
# A quoted title or name says nothing about the language of the sentence around it.
_QUOTED = re.compile(r"「[^」]*」|『[^』]*』|“[^”]*”|\"[^\"]*\"|`[^`]*`")


def set_interface_language(language: Language) -> None:
    global _interface
    _interface = language


def interface_language() -> Language:
    return _interface


def current_language() -> Language:
    return _conversation.get() or _interface


@contextmanager
def speaking(language: Language) -> Iterator[None]:
    """Word everything inside for one conversation. Threads started inside need their own."""
    token = _conversation.set(language)
    try:
        yield
    finally:
        _conversation.reset(token)


def conversation_language(text: str, response_language: str = "auto",
                          earlier: Iterable[str] = ()) -> Language:
    """The language of fixed replies to a message: the chosen reply language, else the message's own.

    Chinese and English are the two Eidos writes; other languages get English. A message too short
    to tell, such as "ok" or "9am", continues in the language of the ``earlier`` ones, newest first,
    and without any of those gets the interface language.
    """
    if response_language in {"zh-CN", "zh-TW"}:
        return "zh-CN"
    if response_language in {"en", "ja", "ko"}:
        return "en"
    for candidate in (text, *earlier):
        if language := _written_in(candidate):
            return language
    return _interface


def _written_in(text: str) -> Language | None:
    text = _QUOTED.sub(" ", text).strip() or text
    if _KANA_OR_HANGUL.search(text):
        return "en"
    han, words = len(_HAN.findall(text)), len(_LATIN_WORD.findall(text))
    if han:
        first = re.search(r"[A-Za-z㐀-鿿]", text)
        return "zh-CN" if _HAN.match(first[0]) or han >= words else "en"
    return "en" if words >= 2 else None


def msg(source: str) -> str:
    """Mark a source string kept in a table. Translate it with ``t`` where it is used."""
    return source


_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")


def month_day(value: date) -> str:
    """A day of the year in the current language: 3月5日 or Mar 5."""
    if current_language() == "en":
        return f"{_MONTHS[value.month - 1]} {value.day}"
    return f"{value.month}月{value.day}日"


def t(source: str, /, **params: object) -> str:
    """``source`` in the current language, with ``{name}`` placeholders filled from ``params``."""
    text: str | tuple[str, str] = EN.get(source, source) if current_language() == "en" else source
    if isinstance(text, tuple):
        text = text[0] if params.get("count") == 1 else text[1]
    return text.format(**params) if params else text


__all__ = ["Language", "conversation_language", "current_language", "interface_language", "month_day", "msg",
           "set_interface_language", "speaking", "t"]
