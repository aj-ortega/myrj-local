"""Local SQLite and owner-only runtime state. No credentials in the database."""
from contextlib import contextmanager
from pathlib import Path
import json
import os
import sqlite3
import threading

DATA = Path(os.environ.get("MYRJ_DATA_DIR", Path.home() / ".local/share/myrj")).expanduser()
DEFAULT_SETTINGS = {
    "personality": "Cercano, culto y natural; locutor de radio musical, sin exageraciones.",
    "language": "es", "frequency": 3, "automatic_consent": False,
    "model": "", "voice_id": "default", "exaggeration": 0.5,
    "cfg_weight": 0.5, "speed": 1.0, "crossfade": 4.0, "ducking": 0.25,
    "daily_request_limit": 30, "plan_notice_seen": False,
}


class Store:
    def __init__(self, root=DATA):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.path = self.root / "library.sqlite3"
        self.lock = threading.RLock()
        with self.connect() as db:
            db.executescript("""
            CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS roots(path TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS tracks(
              id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, title TEXT, artist TEXT,
              album TEXT, genre TEXT, year TEXT, duration REAL, cover TEXT, modified REAL,
              favorite INTEGER DEFAULT 0, available INTEGER DEFAULT 1);
            CREATE TABLE IF NOT EXISTS playlists(id TEXT PRIMARY KEY, name TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS playlist_tracks(
              playlist_id TEXT REFERENCES playlists(id) ON DELETE CASCADE,
              track_id TEXT REFERENCES tracks(id), position INTEGER,
              PRIMARY KEY(playlist_id, position));
            CREATE TABLE IF NOT EXISTS plays(
              id TEXT PRIMARY KEY, track_id TEXT REFERENCES tracks(id),
              title TEXT, artist TEXT, duration REAL, started REAL,
              listened REAL DEFAULT 0, skipped INTEGER DEFAULT 0, finished INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS voices(
              id TEXT PRIMARY KEY, name TEXT, path TEXT, hash TEXT, authorized_at REAL);
            CREATE TABLE IF NOT EXISTS jobs(
              id TEXT PRIMARY KEY, status TEXT, text TEXT, options TEXT,
              path TEXT, error TEXT, created REAL, elapsed REAL, duration REAL);
            CREATE TABLE IF NOT EXISTS dj_history(
              id INTEGER PRIMARY KEY AUTOINCREMENT, track_id TEXT, text TEXT, kind TEXT,
              created REAL, status TEXT, error_code TEXT, tokens INTEGER DEFAULT 0);
            """)
            db.execute("INSERT OR IGNORE INTO settings VALUES ('queue','[]')")
        os.chmod(self.path, 0o600)

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=30)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA journal_mode=WAL")
        try:
            with db:
                yield db
        finally:
            db.close()

    def rows(self, sql, args=()):
        with self.connect() as db:
            return [dict(row) for row in db.execute(sql, args)]

    def execute(self, sql, args=()):
        with self.connect() as db:
            return db.execute(sql, args).rowcount

    def get(self, key, default=None):
        rows = self.rows("SELECT value FROM settings WHERE key=?", (key,))
        return json.loads(rows[0]["value"]) if rows else default

    def set(self, key, value):
        self.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, json.dumps(value)))

    def settings(self):
        return {**DEFAULT_SETTINGS, **self.get("preferences", {})}

    def track(self, track_id):
        rows = self.rows("SELECT * FROM tracks WHERE id=?", (track_id,))
        if not rows:
            raise ValueError("Canción no encontrada")
        return rows[0]
