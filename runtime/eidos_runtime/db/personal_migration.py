import sqlite3

PERSONAL_SCHEMA_SQL = """
CREATE TABLE personal_work (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    completed_at INTEGER
);
CREATE TABLE personal_entries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('user','reply','result')),
    text TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    source_id TEXT,
    result_run_id TEXT UNIQUE REFERENCES runs(id) ON DELETE CASCADE
);
CREATE TABLE personal_dispatches (
    id TEXT PRIMARY KEY REFERENCES personal_entries(id) ON DELETE CASCADE,
    attempt TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    request_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN
        ('pending','replying','choice','preparing','held','sent','answered','failed','canceled')),
    prompt TEXT NOT NULL DEFAULT '',
    options_json TEXT NOT NULL DEFAULT '[]',
    work_id TEXT REFERENCES personal_work(id) ON DELETE SET NULL,
    run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
    input_id TEXT,
    usage_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX personal_pending ON personal_dispatches(state,work_id);
CREATE INDEX personal_runs ON personal_dispatches(run_id);
"""


PERSONAL_TURNS_SQL = """
CREATE TABLE personal_run_details (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    work_id TEXT NOT NULL REFERENCES personal_work(id) ON DELETE CASCADE,
    message_id TEXT UNIQUE NOT NULL REFERENCES personal_dispatches(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    summary TEXT
);
CREATE INDEX personal_activity_work ON personal_run_details(work_id);
CREATE TABLE personal_questions (
    entry_id TEXT PRIMARY KEY REFERENCES personal_entries(id) ON DELETE CASCADE,
    work_id TEXT REFERENCES personal_work(id) ON DELETE CASCADE,
    work_revision INTEGER,
    question TEXT NOT NULL,
    options_json TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    answered_by TEXT REFERENCES personal_entries(id) ON DELETE SET NULL,
    selected_id TEXT,
    superseded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX personal_open_questions ON personal_questions(work_id, superseded, answered_by);
CREATE TABLE personal_turn_links (
    message_id TEXT PRIMARY KEY REFERENCES personal_dispatches(id) ON DELETE CASCADE,
    visible_through INTEGER NOT NULL,
    source_entry_id TEXT REFERENCES personal_entries(id) ON DELETE SET NULL,
    activity_title TEXT
);
"""


# Search and the session list order by the last run of a session. Without this they read every run once per hit.
RUN_ACTIVITY_SQL = """
CREATE INDEX runs_session_activity ON runs(session_id, updated_at);
"""


def migrate_personal(connection: sqlite3.Connection) -> None:
    _migrate(connection, PERSONAL_SCHEMA_SQL, 61)


def migrate_personal_turns(connection: sqlite3.Connection) -> None:
    _migrate(connection, PERSONAL_TURNS_SQL, 62)


def migrate_run_activity(connection: sqlite3.Connection) -> None:
    _migrate(connection, RUN_ACTIVITY_SQL, 63)


def _migrate(connection: sqlite3.Connection, schema: str, version: int) -> None:
    # Backup restore may already own a transaction.
    connection.execute("SAVEPOINT personal_tables")
    try:
        for statement in schema.split(";"):
            if not statement.strip():
                continue
            name = statement.split()[2]
            actual = connection.execute("SELECT sql FROM sqlite_master WHERE name=?", (name,)).fetchone()
            if actual is None:
                connection.execute(statement)
            elif actual[0] != statement.strip():
                raise sqlite3.IntegrityError("incompatible personal schema")
        if version == 62:
            # A sent root message is proof of origin. Lookups and steering inputs are not.
            connection.execute(
                "INSERT OR IGNORE INTO personal_run_details(run_id,work_id,message_id,title) "
                "SELECT r.id,w.id,d.id,w.title FROM personal_dispatches d "
                "JOIN personal_work w ON d.work_id=w.id JOIN runs r ON r.id=d.run_id AND r.session_id=w.session_id "
                "WHERE d.state='sent' AND d.input_id IS NULL"
            )
        connection.execute(f"PRAGMA user_version={version}")
    except BaseException:
        connection.execute("ROLLBACK TO personal_tables")
        raise
    finally:
        connection.execute("RELEASE personal_tables")
