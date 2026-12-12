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


def migrate_personal(connection: sqlite3.Connection) -> None:
    # Backup restore may already own a transaction.
    connection.execute("SAVEPOINT personal_v61")
    try:
        for statement in PERSONAL_SCHEMA_SQL.split(";"):
            if not statement.strip():
                continue
            name = statement.split()[2]
            actual = connection.execute("SELECT sql FROM sqlite_master WHERE name=?", (name,)).fetchone()
            if actual is None:
                connection.execute(statement)
            elif actual[0] != statement.strip():
                raise sqlite3.IntegrityError("incompatible personal schema")
        connection.execute("PRAGMA user_version=61")
    except BaseException:
        connection.execute("ROLLBACK TO personal_v61")
        raise
    finally:
        connection.execute("RELEASE personal_v61")
