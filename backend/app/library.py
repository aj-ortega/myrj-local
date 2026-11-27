"""Music folder indexing. Audio stays on disk; the browser receives range responses."""
from pathlib import Path
import base64
import hashlib
import os
import threading
import time
import mutagen
from mutagen.flac import Picture


class Library:
    def __init__(self, store):
        self.store = store
        self.scan_lock = threading.Lock()

    def scan(self, folder):
        root = Path(folder).expanduser().resolve(strict=True)
        if not root.is_dir():
            raise ValueError("Selecciona una carpeta musical existente")
        if not self.scan_lock.acquire(blocking=False):
            raise ValueError("Ya hay un escaneo en curso")
        errors, seen, imported = [], [], 0
        try:
            self.store.execute("INSERT OR IGNORE INTO roots VALUES (?)", (str(root),))
            for parent, _, files in os.walk(root, followlinks=False):
                for name in files:
                    source = Path(parent) / name
                    if source.suffix.lower() not in {".mp3", ".flac", ".wav"} or source.is_symlink():
                        continue
                    source = source.resolve()
                    if not source.is_relative_to(root):
                        continue
                    track_id = hashlib.sha256(str(source).encode()).hexdigest()
                    seen.append(track_id)
                    try:
                        modified = source.stat().st_mtime
                        current = self.store.rows("SELECT modified FROM tracks WHERE id=?", (track_id,))
                        if current and current[0]["modified"] == modified:
                            self.store.execute("UPDATE tracks SET available=1 WHERE id=?", (track_id,))
                            continue
                        easy = mutagen.File(source, easy=True)
                        full = mutagen.File(source)
                        if full is None:
                            raise ValueError("Formato no reconocido")
                        tags = easy.tags if easy is not None and easy.tags is not None else {}
                        def tag(key, id3, default=""):
                            value = tags.get(key)
                            if value:
                                return str(value[0])
                            value = full.tags.get(id3) if full.tags else None
                            return str(value.text[0]) if value is not None and hasattr(value, "text") else default
                        cover = self.cover(full, track_id)
                        self.store.execute("""
                          INSERT INTO tracks(id,path,title,artist,album,genre,year,duration,cover,modified)
                          VALUES (?,?,?,?,?,?,?,?,?,?)
                          ON CONFLICT(id) DO UPDATE SET title=excluded.title,artist=excluded.artist,
                          album=excluded.album,genre=excluded.genre,year=excluded.year,duration=excluded.duration,
                          cover=excluded.cover,modified=excluded.modified,available=1
                        """, (track_id, str(source), tag("title", "TIT2", source.stem),
                              tag("artist", "TPE1", "Artista desconocido"), tag("album", "TALB"),
                              tag("genre", "TCON"), tag("date", "TDRC"),
                              float(full.info.length), cover, modified))
                        imported += 1
                    except Exception as exc:
                        errors.append({"file": name, "error": str(exc)[:200]})
            # Missing files are retained for historical analytics.
            for row in self.store.rows("SELECT id,path FROM tracks"):
                if Path(row["path"]).is_relative_to(root) and row["id"] not in seen:
                    self.store.execute("UPDATE tracks SET available=0 WHERE id=?", (row["id"],))
            return {"found": len(seen), "updated": imported, "errors": errors}
        finally:
            self.scan_lock.release()

    def cover(self, audio, track_id):
        data, mime = None, None
        if getattr(audio, "pictures", None):
            data, mime = audio.pictures[0].data, audio.pictures[0].mime
        elif audio.tags:
            for value in audio.tags.values():
                if hasattr(value, "mime") and hasattr(value, "data"):
                    data, mime = value.data, value.mime
                    break
            if data is None and audio.tags.get("metadata_block_picture"):
                picture = Picture(base64.b64decode(audio.tags["metadata_block_picture"][0]))
                data, mime = picture.data, picture.mime
        if not data or mime not in {"image/jpeg", "image/png", "image/webp"} or len(data) > 10_000_000:
            return ""
        folder = self.store.root / "covers"
        folder.mkdir(exist_ok=True)
        path = folder / f"{track_id}.{ {'image/jpeg':'jpg','image/png':'png','image/webp':'webp'}[mime]}"
        path.write_bytes(data)
        return str(path)


def analytics(store, days=30):
    since = time.time() - days * 86400
    args = (since,)
    return {
        "summary": store.rows("""SELECT COUNT(*) plays,COALESCE(SUM(listened),0) seconds,
            COALESCE(SUM(skipped),0) skips,COUNT(DISTINCT artist) artists
            FROM plays WHERE started>=?""", args)[0],
        "daily": store.rows("""SELECT date(started,'unixepoch','localtime') day,
            ROUND(SUM(listened)/60,2) minutes,COUNT(*) plays,SUM(skipped) skips
            FROM plays WHERE started>=? GROUP BY day ORDER BY day""", args),
        "artists": store.rows("""SELECT artist,COUNT(*) plays,ROUND(SUM(listened)/60,2) minutes
            FROM plays WHERE started>=? GROUP BY artist ORDER BY minutes DESC LIMIT 10""", args),
        "tracks": store.rows("""SELECT track_id,title,artist,COUNT(*) plays,SUM(skipped) skips,
            ROUND(SUM(listened)/60,2) minutes FROM plays WHERE started>=?
            GROUP BY track_id ORDER BY minutes DESC LIMIT 10""", args),
    }
