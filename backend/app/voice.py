"""One persistent Chatterbox V3 instance and a serialized, durable synthesis queue."""
from pathlib import Path
import hashlib
import importlib.util
import json
import os
import re
import threading
import time

REPO = "ResembleAI/chatterbox"
REVISION = "5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18"
FILES = ["ve.pt", "t3_mtl23ls_v3.safetensors", "s3gen.pt",
         "grapheme_mtl_merged_expanded_v1.json", "conds.pt", "Cangjie5_TC.json"]


def chunks(text, size=180):
    for sentence in re.split(r"(?<=[.!?])\s+|\n+", text.strip()):
        while len(sentence) > size:
            split = sentence.rfind(" ", 0, size + 1)
            split = split if split > 0 else size
            yield sentence[:split]
            sentence = sentence[split:].lstrip()
        if sentence:
            yield sentence


class VoiceQueue:
    def __init__(self, store):
        self.store = store
        self.model = None
        self.default_conds = None
        self.device = "cpu"
        self.error = None
        self.stop_event = threading.Event()
        self.wake = threading.Event()
        self.lock = threading.Lock()
        self.thread = None
        (store.root / "speech").mkdir(exist_ok=True)

    def start(self):
        self.store.execute("UPDATE jobs SET status='queued' WHERE status='running'")
        self.thread = threading.Thread(target=self.worker, name="myrj-voice", daemon=True)
        self.thread.start()

    def close(self):
        self.stop_event.set()
        self.wake.set()
        if self.thread:
            self.thread.join(timeout=2)

    def status(self):
        return {"installed": importlib.util.find_spec("chatterbox") is not None,
                "loaded": self.model is not None, "device": self.device,
                "error": self.error,
                "pending": self.store.rows("SELECT COUNT(*) n FROM jobs WHERE status IN ('queued','running')")[0]["n"]}

    def prepare(self):
        from huggingface_hub import hf_hub_download
        from huggingface_hub.errors import LocalEntryNotFoundError
        os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
        config = None
        for name in FILES:
            opts = dict(repo_id=REPO, revision=REVISION, filename=name,
                        cache_dir=str(self.store.root / "models"))
            try:
                path = hf_hub_download(**opts, local_files_only=True)
            except LocalEntryNotFoundError:
                if os.getenv("MYRJ_OFFLINE") == "1":
                    raise RuntimeError("Faltan pesos Chatterbox V3; prepara el modelo con Internet")
                path = hf_hub_download(**opts)
            config = Path(path).parent
        return config

    def load(self):
        if self.model is not None:
            return
        import torch
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS, MULTILINGUAL_T3_MODELS
        if MULTILINGUAL_T3_MODELS.get("v3") != "t3_mtl23ls_v3.safetensors":
            raise RuntimeError("Esta versión de Chatterbox no admite Multilingual V3")
        torch.set_num_threads(int(os.environ.get("MYRJ_TTS_THREADS", "4")))
        request_device = os.environ.get("MYRJ_TTS_DEVICE", "cpu")
        if request_device in {"cuda", "auto"} and torch.cuda.is_available():
            try:
                # Actually execute a kernel: old GPUs can be visible but unsupported by a wheel.
                torch.ones(1, device="cuda").add_(1).cpu()
                self.device = "cuda"
            except RuntimeError:
                self.device = "cpu"
        self.model = ChatterboxMultilingualTTS.from_local(self.prepare(), self.device, t3_model="v3")
        self.default_conds = self.model.conds

    def enqueue(self, text, options):
        text = text.strip()
        if not text or len(text) > 1500:
            raise ValueError("El texto debe tener entre 1 y 1500 caracteres")
        voice_id = options["voice_id"]
        voice_hash = "builtin"
        if voice_id != "default":
            rows = self.store.rows("SELECT hash FROM voices WHERE id=?", (voice_id,))
            if not rows:
                raise ValueError("Voz no encontrada")
            voice_hash = rows[0]["hash"]
        config = {**options, "voice_hash": voice_hash, "model_revision": REVISION}
        key = hashlib.sha256(json.dumps([text, config], sort_keys=True).encode()).hexdigest()
        with self.lock:
            old = self.store.rows("SELECT * FROM jobs WHERE id=?", (key,))
            if old and old[0]["status"] in {"queued", "running", "ready"}:
                if old[0]["status"] != "ready" or Path(old[0]["path"]).exists():
                    return self.job(key)
            pending = self.status()["pending"]
            if pending >= 8:
                raise ValueError("La cola de voz está llena; espera a que termine una intervención")
            self.store.execute("""INSERT OR REPLACE INTO jobs(id,status,text,options,created)
                VALUES (?,'queued',?,?,?)""", (key, text, json.dumps(config), time.time()))
            self.wake.set()
        return self.job(key)

    def job(self, key):
        rows = self.store.rows("SELECT id,status,text,error,elapsed,duration FROM jobs WHERE id=?", (key,))
        if not rows:
            raise ValueError("Trabajo no encontrado")
        return {**rows[0], "audio_url": f"/api/local/voice/jobs/{key}/audio" if rows[0]["status"] == "ready" else None}

    def generate(self, row):
        import numpy as np
        import soundfile as sf
        self.load()
        opts = json.loads(row["options"])
        reference = None
        if opts["voice_id"] != "default":
            voices = self.store.rows("SELECT path FROM voices WHERE id=?", (opts["voice_id"],))
            if not voices:
                raise ValueError("La voz de referencia fue eliminada")
            reference = voices[0]["path"]
        self.model.conds = self.default_conds
        if reference:
            self.model.prepare_conditionals(reference, exaggeration=opts["exaggeration"])
        output = self.store.root / "speech" / f"{row['id']}.wav"
        temporary = output.with_suffix(".partial")
        try:
            with sf.SoundFile(temporary, "w", samplerate=self.model.sr, channels=1,
                              subtype="PCM_16", format="WAV") as dest:
                for part in chunks(row["text"]):
                    audio = self.model.generate(part, language_id=opts["language"],
                        exaggeration=opts["exaggeration"], cfg_weight=opts["cfg_weight"]).squeeze().numpy()
                    if opts["speed"] != 1:
                        import librosa
                        audio = librosa.effects.time_stretch(audio, rate=opts["speed"])
                    if not audio.size or not np.isfinite(audio).all():
                        raise RuntimeError("Chatterbox produjo audio vacío o inválido")
                    dest.write(audio)
            os.replace(temporary, output)
        finally:
            temporary.unlink(missing_ok=True)
        return str(output), sf.info(output).duration

    def worker(self):
        while not self.stop_event.is_set():
            rows = self.store.rows("SELECT * FROM jobs WHERE status='queued' ORDER BY created LIMIT 1")
            if not rows:
                self.wake.wait(1)
                self.wake.clear()
                continue
            row = rows[0]
            self.store.execute("UPDATE jobs SET status='running' WHERE id=?", (row["id"],))
            start = time.perf_counter()
            try:
                path, duration = self.generate(row)
                self.store.execute("""UPDATE jobs SET status='ready',path=?,duration=?,elapsed=?,error=NULL
                    WHERE id=?""", (path, duration, time.perf_counter() - start, row["id"]))
                self.error = None
            except Exception as exc:
                self.error = f"{type(exc).__name__}: {str(exc)[:300]}"
                self.store.execute("UPDATE jobs SET status='failed',error=? WHERE id=?", (self.error, row["id"]))
