from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
import hashlib
import os
import time
import uuid
import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware
from .chatgpt import ChatGPT, ChatGPTError
from .dj import DJ
from .library import Library, analytics
from .store import DATA, Store
from .voice import VoiceQueue


class Preferences(BaseModel):
    model_config = ConfigDict(extra="forbid")
    personality: str = Field(default="Cercano, culto y natural; locutor de radio musical, sin exageraciones.", max_length=600)
    language: Literal["es", "en"] = "es"
    frequency: int = Field(default=3, ge=1, le=20)
    automatic_consent: bool = False
    model: str = Field(default="", max_length=150)
    voice_id: str = Field(default="default", max_length=100)
    exaggeration: float = Field(default=0.5, ge=0, le=1)
    cfg_weight: float = Field(default=0.5, ge=0, le=1)
    speed: float = Field(default=1, ge=0.5, le=2)
    crossfade: float = Field(default=4, ge=0, le=12)
    ducking: float = Field(default=0.25, ge=0.05, le=1)
    daily_request_limit: int = Field(default=30, ge=1, le=300)
    plan_notice_seen: bool = False


class Scan(BaseModel):
    path: str = Field(min_length=1, max_length=4096)


class Favorite(BaseModel):
    favorite: bool


class Playlist(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    track_ids: list[str] = Field(default_factory=list, max_length=10000)


class Queue(BaseModel):
    track_ids: list[str] = Field(max_length=10000)


class PlayStart(BaseModel):
    id: uuid.UUID
    track_id: str


class Progress(BaseModel):
    listened: float = Field(ge=0, le=86400)
    skipped: bool = False
    finished: bool = False


class Login(BaseModel):
    account_id: str | None = None
    reconsent: bool = False
    new_account: bool = False


class Account(BaseModel):
    account_id: str


class Speech(BaseModel):
    text: str = Field(min_length=1, max_length=1500)


class PrepareDJ(BaseModel):
    track_id: str
    kind: Literal["presentation", "recommendation", "session", "comment"] = "presentation"
    automatic: bool = False


class Session(BaseModel):
    size: int = Field(default=10, ge=1, le=30)


def create_app(data_dir=DATA):
    store = Store(data_dir)
    voice = VoiceQueue(store)
    auth = ChatGPT(store.root / "credentials")
    dj = DJ(store, auth, voice)
    library = Library(store)
    frontend = os.environ.get("MYRJ_FRONTEND", "http://127.0.0.1:3000").rstrip("/")

    @asynccontextmanager
    async def lifespan(app):
        voice.start()
        yield
        voice.close()

    app = FastAPI(title="MyRJ Local", lifespan=lifespan)
    app.state.store, app.state.auth, app.state.voice, app.state.dj = store, auth, voice, dj
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1"])

    @app.middleware("http")
    async def local_origin(request, call_next):
        origin = request.headers.get("origin")
        if request.method not in {"GET", "HEAD", "OPTIONS"} and origin and origin != frontend:
            return JSONResponse({"detail": "Origen no autorizado"}, status_code=403)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.exception_handler(ValueError)
    async def invalid(_, exc):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(ChatGPTError)
    async def chatgpt_error(_, exc):
        return JSONResponse({"detail": str(exc), "chatgpt": exc.public()}, status_code=exc.status)

    @app.get("/health")
    def health():
        return {"ok": True, "voice": voice.status(), "dj": dj.status()}

    @app.get("/settings")
    def settings():
        return store.settings()

    @app.put("/settings")
    def save_settings(value: Preferences):
        store.set("preferences", value.model_dump())
        return store.settings()

    @app.get("/library/roots")
    def roots():
        return store.rows("SELECT path FROM roots")

    @app.post("/library/scan")
    def scan(body: Scan):
        try:
            return library.scan(body.path)
        except FileNotFoundError:
            raise HTTPException(400, "La carpeta no existe")

    @app.get("/library/tracks")
    def tracks():
        return store.rows("""SELECT id,title,artist,album,genre,year,duration,favorite,available,
            CASE WHEN cover!='' THEN 1 ELSE 0 END has_cover FROM tracks ORDER BY artist,album,title""")

    @app.patch("/library/tracks/{track_id}/favorite")
    def favorite(track_id: str, body: Favorite):
        store.track(track_id)
        store.execute("UPDATE tracks SET favorite=? WHERE id=?", (body.favorite, track_id))
        return {"ok": True}

    @app.api_route("/library/tracks/{track_id}/audio", methods=["GET", "HEAD"])
    def music(track_id: str):
        track = store.track(track_id)
        path = Path(track["path"])
        if not path.is_file():
            raise HTTPException(404, "El archivo musical ya no existe")
        media = {".mp3": "audio/mpeg", ".flac": "audio/flac", ".wav": "audio/wav"}[path.suffix.lower()]
        return FileResponse(path, media_type=media)

    @app.get("/library/tracks/{track_id}/cover")
    def cover(track_id: str):
        path = store.track(track_id)["cover"]
        if not path or not Path(path).is_file():
            raise HTTPException(404, "Sin portada")
        return FileResponse(path)

    @app.get("/playlists")
    def playlists():
        result = store.rows("SELECT * FROM playlists ORDER BY name")
        for playlist in result:
            playlist["track_ids"] = [t["track_id"] for t in store.rows(
                "SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY position", (playlist["id"],))]
        return result

    @app.post("/playlists")
    def new_playlist(body: Playlist):
        playlist_id = str(uuid.uuid4())
        save_playlist_rows(playlist_id, body)
        return {"id": playlist_id}

    def save_playlist_rows(playlist_id, body):
        for track_id in body.track_ids:
            store.track(track_id)
        with store.connect() as db:
            db.execute("INSERT INTO playlists VALUES (?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name",
                       (playlist_id, body.name.strip()))
            db.execute("DELETE FROM playlist_tracks WHERE playlist_id=?", (playlist_id,))
            db.executemany("INSERT INTO playlist_tracks VALUES (?,?,?)",
                           [(playlist_id, t, i) for i, t in enumerate(body.track_ids)])

    @app.put("/playlists/{playlist_id}")
    def save_playlist(playlist_id: str, body: Playlist):
        if not store.rows("SELECT id FROM playlists WHERE id=?", (playlist_id,)):
            raise HTTPException(404, "Playlist no encontrada")
        save_playlist_rows(playlist_id, body)
        return {"ok": True}

    @app.delete("/playlists/{playlist_id}")
    def delete_playlist(playlist_id: str):
        store.execute("DELETE FROM playlists WHERE id=?", (playlist_id,))
        return {"ok": True}

    @app.get("/queue")
    def queue():
        return {"track_ids": store.get("queue", [])}

    @app.put("/queue")
    def save_queue(body: Queue):
        for track_id in body.track_ids:
            store.track(track_id)
        store.set("queue", body.track_ids)
        return body

    @app.post("/plays")
    def start_play(body: PlayStart):
        track = store.track(body.track_id)
        store.execute("""INSERT OR IGNORE INTO plays(id,track_id,title,artist,duration,started)
            VALUES (?,?,?,?,?,?)""", (str(body.id), track["id"], track["title"], track["artist"],
                                     track["duration"], time.time()))
        return {"id": str(body.id)}

    @app.patch("/plays/{play_id}")
    def progress(play_id: str, body: Progress):
        rows = store.rows("SELECT duration FROM plays WHERE id=?", (play_id,))
        if not rows:
            raise HTTPException(404, "Reproducción no encontrada")
        # Absolute cumulative counters make retry/unload updates idempotent.
        listened = min(body.listened, rows[0]["duration"] or body.listened)
        store.execute("""UPDATE plays SET listened=MAX(listened,?),skipped=MAX(skipped,?),
            finished=MAX(finished,?) WHERE id=?""", (listened, body.skipped, body.finished, play_id))
        return {"ok": True}

    @app.get("/analytics")
    def stats(days: int = 30):
        if not 1 <= days <= 3650:
            raise ValueError("Rango de días no válido")
        return analytics(store, days)

    @app.get("/auth/status")
    def auth_status():
        return {**auth.status(), "error": store.get("auth_error")}

    @app.post("/auth/start")
    def auth_start(body: Login):
        url, state = auth.begin(body.account_id, body.reconsent, body.new_account)
        response = JSONResponse({"url": url})
        response.set_cookie("myrj_oauth_state", state, max_age=600, httponly=True, samesite="lax", path="/")
        return response

    @app.get("/auth/callback")
    async def callback(request: Request):
        try:
            previous = auth.status()["active"]
            selected = await run_in_threadpool(auth.complete, dict(request.query_params),
                                              request.cookies.get("myrj_oauth_state"))
            if previous != selected:
                prefs = store.settings()
                prefs.update(model="", automatic_consent=False)
                store.set("preferences", prefs)
            store.set("dj_paused", False)
            store.set("auth_error", None)
            response = RedirectResponse(frontend + "/studio?auth=connected", status_code=303)
        except Exception as exc:
            # Do not reflect authorization codes, URLs or token payloads into HTML/logs.
            code = exc.code if isinstance(exc, ChatGPTError) else "identity_validation_failed"
            store.set("auth_error", code)
            response = RedirectResponse(frontend + "/studio?auth=error", status_code=303)
        response.delete_cookie("myrj_oauth_state", path="/")
        return response

    @app.post("/auth/select")
    def select(body: Account):
        auth.select(body.account_id)
        prefs = store.settings()
        prefs["model"] = ""
        prefs["automatic_consent"] = False
        store.set("preferences", prefs)
        store.set("dj_paused", False)
        return auth.status()

    @app.post("/auth/logout")
    def logout():
        prefs = store.settings()
        prefs["automatic_consent"] = False
        store.set("preferences", prefs)
        return auth.logout()

    @app.get("/auth/models")
    def models():
        return auth.models()

    @app.get("/voices")
    def voices():
        return [{"id": "default", "name": "Chatterbox V3 · voz incluida", "authorized": True}] + [
            {"id": row["id"], "name": row["name"], "authorized": True}
            for row in store.rows("SELECT id,name FROM voices ORDER BY name")]

    @app.post("/voices")
    async def upload_voice(name: str = Form(...), authorized: bool = Form(...), audio: UploadFile = File(...)):
        if not authorized:
            raise HTTPException(400, "Confirma que tienes autorización para clonar esta voz")
        data = await audio.read(10_000_001)
        if len(data) > 10_000_000 or not name.strip() or len(name) > 80:
            raise HTTPException(400, "Referencia demasiado grande o nombre no válido")
        import io
        try:
            samples, rate = sf.read(io.BytesIO(data), dtype="float32", always_2d=True)
            if not 3 <= len(samples) / rate <= 30:
                raise ValueError("La referencia debe durar entre 3 y 30 segundos")
        except (RuntimeError, sf.LibsndfileError) as exc:
            raise HTTPException(400, "Audio de referencia no válido") from exc
        key = hashlib.sha256(data).hexdigest()
        folder = store.root / "voices"
        folder.mkdir(exist_ok=True, mode=0o700)
        path = folder / f"{key}.wav"
        sf.write(path, samples.mean(axis=1), rate, subtype="PCM_16")
        store.execute("INSERT OR REPLACE INTO voices VALUES (?,?,?,?,?)",
                      (key, name.strip(), str(path), key, time.time()))
        return {"id": key, "name": name.strip()}

    @app.post("/voice/preview")
    def preview(body: Speech):
        prefs = store.settings()
        options = {k: prefs[k] for k in ("voice_id", "language", "exaggeration", "cfg_weight", "speed")}
        return voice.enqueue(body.text, options)

    @app.get("/voice/jobs/{job_id}")
    def job(job_id: str):
        return voice.job(job_id)

    @app.get("/voice/jobs/{job_id}/audio")
    def voice_audio(job_id: str):
        rows = store.rows("SELECT path,status FROM jobs WHERE id=?", (job_id,))
        if not rows or rows[0]["status"] != "ready" or not Path(rows[0]["path"]).is_file():
            raise HTTPException(404, "El audio todavía no está disponible")
        return FileResponse(rows[0]["path"], media_type="audio/wav")

    @app.get("/dj/status")
    def dj_status():
        return dj.status()

    @app.post("/dj/resume")
    def resume():
        store.set("dj_paused", False)
        return dj.status()

    @app.post("/dj/prepare")
    def prepare(body: PrepareDJ):
        return dj.prepare(body.track_id, body.kind, body.automatic)

    @app.post("/dj/session")
    def session(body: Session):
        return dj.curate(body.size)

    return app


app = create_app()
