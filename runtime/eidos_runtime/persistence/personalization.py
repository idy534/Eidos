from __future__ import annotations

import sqlite3

from eidos_runtime.db.database import Repository, now_ms
from eidos_runtime.db.events import append_event
from eidos_runtime.domain.personalization import (
    PersonalizationConflict,
    PersonalizationPreferences,
    PersonalizationSettings,
)
from eidos_runtime.runtime.state_machine import EventType


def read_settings(connection: sqlite3.Connection) -> PersonalizationSettings:
    row = connection.execute(
        "SELECT revision, preferences_json FROM personalization_settings WHERE id=1"
    ).fetchone()
    if row is None:
        return PersonalizationSettings()
    return PersonalizationSettings(
        revision=row["revision"],
        preferences=PersonalizationPreferences.model_validate_json(row["preferences_json"]),
    )


def _write(connection: sqlite3.Connection, current: PersonalizationSettings,
           preferences: PersonalizationPreferences) -> PersonalizationSettings:
    if preferences == current.preferences:
        return current
    saved = PersonalizationSettings(revision=current.revision + 1, preferences=preferences)
    connection.execute(
        "INSERT INTO personalization_settings VALUES(1,?,?) "
        "ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, preferences_json=excluded.preferences_json",
        (saved.revision, preferences.model_dump_json()),
    )
    append_event(connection, EventType.PERSONALIZATION_CHANGED, now_ms(), {"id": "personalization"})
    return saved


def write_names(
    connection: sqlite3.Connection,
    *,
    assistant_name: str | None = None,
    preferred_name: str | None = None,
) -> PersonalizationSettings:
    """Change only the names inside the caller's transaction; other preferences are kept."""
    current = read_settings(connection)
    update = {key: value.strip() for key, value in {
        "assistant_name": assistant_name, "preferred_name": preferred_name,
    }.items() if value is not None}
    preferences = PersonalizationPreferences.model_validate(
        {**current.preferences.model_dump(), **update}
    )
    return _write(connection, current, preferences)


class PersonalizationRepository(Repository):
    def read(self) -> PersonalizationSettings:
        with self.lock:
            return read_settings(self._connection())

    def save(self, preferences: PersonalizationPreferences, expected_revision: int) -> PersonalizationSettings:
        with self.lock, self.database.transaction() as connection:
            current = read_settings(connection)
            if current.revision != expected_revision:
                raise PersonalizationConflict("个性化设置已经改变。请保留当前内容，重新读取后再保存。")
            return _write(connection, current, preferences)
