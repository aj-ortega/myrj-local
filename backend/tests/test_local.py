from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from concurrent.futures import ThreadPoolExecutor
import json
import os
import time
import uuid
import jwt
import numpy as np
import pytest
import soundfile as sf
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from mutagen.wave import WAVE
from mutagen.id3 import TIT2, TPE1
from app.chatgpt import ChatGPT, ChatGPTError, ISSUER
from app.main import create_app
from app.store import Store
from app.voice import VoiceQueue, chunks
from app.dj import DJ


@pytest.fixture
def library(tmp_path):
    music = tmp_path / "music"
    music.mkdir()
    wave = music / "test.wav"
    samples = np.sin(2 * np.pi * 440 * np.arange(24000 * 4) / 24000).astype("float32") * 0.2
    sf.write(wave, samples, 24000)
    tags = WAVE(wave)
    tags.add_tags()
    tags.tags.add(TIT2(encoding=3, text="Local song"))
    tags.tags.add(TPE1(encoding=3, text="Local artist"))
    tags.save()
    sf.write(music / "test.flac", samples, 24000)
    return music


@pytest.fixture
def api(tmp_path):
    app = create_app(tmp_path / "data")
    with TestClient(app, base_url="http://127.0.0.1:8000") as client:
        yield client, app


def test_scan_metadata_range_playlists_and_analytics(api, library):
    client, app = api
    assert client.post("/library/scan", json={"path": str(library)}).json()["found"] == 2
    tracks = client.get("/library/tracks").json()
    track = next(t for t in tracks if t["title"] == "Local song")
    assert track["artist"] == "Local artist"
    assert track["duration"] == 4
    assert "path" not in track
    result = client.get(f"/library/tracks/{track['id']}/audio", headers={"Range": "bytes=0-43"})
    assert result.status_code == 206
    assert len(result.content) == 44 and result.content.startswith(b"RIFF")
    assert client.patch(f"/library/tracks/{track['id']}/favorite", json={"favorite": True}).status_code == 200
    client.post("/library/scan", json={"path": str(library)})
    assert app.state.store.track(track["id"])["favorite"]
    playlist = client.post("/playlists", json={"name": "Evening", "track_ids": [t["id"] for t in tracks]}).json()
    assert len(client.get("/playlists").json()[0]["track_ids"]) == 2
    client.put(f"/playlists/{playlist['id']}", json={"name": "Night", "track_ids": [track["id"]]})
    client.put("/queue", json={"track_ids": [track["id"]]})
    assert client.get("/queue").json()["track_ids"] == [track["id"]]
    play_id = str(uuid.uuid4())
    for _ in range(2):
        client.post("/plays", json={"id": play_id, "track_id": track["id"]})
    for listened in (1, 3, 2, 3):
        assert client.patch(f"/plays/{play_id}", json={"listened": listened, "skipped": True}).status_code == 200
    stats = client.get("/analytics").json()
    assert stats["summary"] == {"plays": 1, "seconds": 3, "skips": 1, "artists": 1}
    assert stats["artists"][0]["artist"] == "Local artist"
    assert client.get("/analytics?days=-1").status_code == 400
    assert client.post("/library/scan", headers={"Origin": "https://untrusted.example"}, json={"path": str(library)}).status_code == 403
    assert client.get("/health", headers={"Host": "untrusted.example"}).status_code == 400
    (library / "test.wav").unlink()
    client.post("/library/scan", json={"path": str(library)})
    assert not app.state.store.track(track["id"])["available"]
    assert client.get("/analytics").json()["summary"]["plays"] == 1


def test_reference_consent_and_voice_preview_queue(api, library, monkeypatch):
    client, app = api
    data = (library / "test.wav").read_bytes()
    response = client.post("/voices", data={"name": "My voice", "authorized": "false"},
                           files={"audio": ("test.wav", data, "audio/wav")})
    assert response.status_code == 400
    response = client.post("/voices", data={"name": "My voice", "authorized": "true"},
                           files={"audio": ("test.wav", data, "audio/wav")})
    assert response.status_code == 200
    assert len(client.get("/voices").json()) == 2
    voices = VoiceQueue(Store(app.state.store.root / "isolated"))
    calls = []
    def generate(row):
        calls.append(row["id"])
        path = voices.store.root / "speech/test.wav"
        path.write_bytes(data)
        return str(path), 4
    monkeypatch.setattr(voices, "generate", generate)
    opts = dict(voice_id="default", language="es", exaggeration=.5, cfg_weight=.5, speed=1)
    first = voices.enqueue("Hola.", opts)
    assert voices.enqueue("Hola.", opts)["id"] == first["id"]
    voices.start()
    try:
        deadline = time.monotonic() + 5
        while voices.job(first["id"])["status"] != "ready" and time.monotonic() < deadline:
            time.sleep(.02)
        assert voices.job(first["id"])["status"] == "ready"
        assert voices.enqueue("Hola.", opts)["status"] == "ready"
        assert len(calls) == 1
    finally:
        voices.close()
    assert "".join(chunks("x" * 700)) == "x" * 700


@pytest.fixture
def auth(tmp_path, monkeypatch):
    auth = ChatGPT(tmp_path / "credentials")
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = private.public_key()
    class JWK:
        def __init__(self, uri):
            assert uri == ISSUER + "/.well-known/jwks.json"
        def get_signing_key_from_jwt(self, _):
            return SimpleNamespace(key=public)
    monkeypatch.setattr(jwt, "PyJWKClient", JWK)
    return auth, private


def signed(private, nonce, **overrides):
    claims = {"sub": "test-subject", "iss": ISSUER, "aud": "oaiapp_test", "exp": int(time.time()) + 3600,
              "nonce": nonce, "email": "test@example.invalid", **overrides}
    return jwt.encode(claims, private, algorithm="RS256")


def test_oauth_pkce_validation_storage_and_refresh_serialization(auth, monkeypatch):
    service, private = auth
    from urllib.parse import urlparse, parse_qs
    url, state = service.begin()
    params = parse_qs(urlparse(url).query)
    assert params["client_id"] == ["dynamic_agent_client"]
    assert params["code_challenge_method"] == ["S256"]
    assert params["redirect_uri"] == ["http://127.0.0.1:8000/auth/callback"]
    host_id = params["ext_agent_host_id"]
    expected_verifier = service.pending[state]["verifier"]
    def token_response(payload):
        assert payload["client_id"] == "oaiapp_test"
        assert payload["resource"] == "https://api.openai.com/v1"
        assert payload["code_verifier"] == expected_verifier
        return dict(access_token="test-access", refresh_token="test-refresh", token_type="Bearer", expires_in=3600,
                    scope="openid offline_access resource.invoke chatgpt.tokens.use.direct",
                    id_token=signed(private, params["nonce"][0]))
    monkeypatch.setattr(service, "token_response", token_response)
    query = {"state": state, "code": "test-code", "client_id": "oaiapp_test"}
    with pytest.raises(ChatGPTError, match="Sesión"):
        service.complete(query, "wrong-browser")
    key = service.complete(query, state)
    assert service.status()["account"]["plan_enabled"]
    assert "test-access" not in json.dumps(service.status())
    assert os.stat(service.file).st_mode & 0o777 == 0o600
    assert service.access_token() == "test-access"
    with pytest.raises(ChatGPTError):
        service.complete(query, state)
    returned, _ = service.begin(key)
    new_params = parse_qs(urlparse(returned).query)
    assert new_params["client_id"] == ["oaiapp_test"]
    assert new_params["ext_agent_host_id"] == host_id
    assert "agent_name_hint" not in new_params
    data = service.read()
    data["accounts"][key]["expires_at"] = 0
    service.write(data)
    refreshes = []
    def refresh(payload):
        refreshes.append(payload)
        return dict(access_token="rotated-access", refresh_token="rotated-refresh",
                    token_type="Bearer", expires_in=3600)
    monkeypatch.setattr(service, "token_response", refresh)
    with ThreadPoolExecutor(2) as pool:
        assert list(pool.map(lambda _: service.access_token(), range(2))) == ["rotated-access"] * 2
    assert len(refreshes) == 1
    assert service.read()["accounts"][key]["refresh_token"] == "rotated-refresh"
    assert "chatgpt.tokens.use.direct" in service.read()["accounts"][key]["scopes"]


def test_oidc_rejects_invalid_issuer_audience_expiry_and_nonce(auth):
    service, private = auth
    for fields in ({"iss": "https://wrong.invalid"}, {"aud": "wrong"}, {"exp": time.time() - 10}):
        with pytest.raises(jwt.PyJWTError):
            service.validate_id(signed(private, "nonce", **fields), "oaiapp_test", "nonce")
    with pytest.raises(ChatGPTError):
        service.validate_id(signed(private, "wrong"), "oaiapp_test", "nonce")


def test_registration_retry_keeps_issued_client_and_renews_pkce(auth, monkeypatch):
    from urllib.parse import urlparse, parse_qs
    service, _ = auth
    first, state = service.begin()
    original = parse_qs(urlparse(first).query)
    def expired(_):
        raise ChatGPTError("invalid_grant", "Expired code")
    monkeypatch.setattr(service, "token_response", expired)
    with pytest.raises(ChatGPTError):
        service.complete({"state": state, "code": "expired", "client_id": "oaiapp_test"}, state)
    retry, _ = service.begin()
    params = parse_qs(urlparse(retry).query)
    assert params["client_id"] == ["oaiapp_test"]
    assert "agent_name_hint" not in params
    for key in ("state", "nonce", "code_challenge"):
        assert params[key] != original[key]
    fresh, _ = service.begin(new_account=True)
    assert parse_qs(urlparse(fresh).query)["client_id"] == ["dynamic_agent_client"]


def test_stream_requires_completed_and_propagates_plan_limit(auth, monkeypatch):
    service, _ = auth
    monkeypatch.setattr(service, "access_token", lambda: "test-access")
    events = [{"type": "response.output_text.delta", "delta": "Hola"},
              {"type": "response.completed", "response": {"usage": {"total_tokens": 9}}}]
    class Stream:
        is_success = True
        headers = {"x-request-id": "req-test"}
        def iter_lines(self):
            for event in events:
                yield "data: " + json.dumps(event)
                yield ""
    @contextmanager
    def stream(method, url, **options):
        assert url == "https://api.openai.com/v1/responses"
        assert options["json"]["store"] is False
        assert options["json"]["stream"] is True
        yield Stream()
    monkeypatch.setattr("app.chatgpt.httpx.stream", stream)
    assert service.respond("account-selected-model", "Test") == ("Hola", 9)
    events.pop()
    with pytest.raises(ChatGPTError, match="sin response.completed"):
        service.respond("account-selected-model", "Test")
    events.append({"type": "response.failed", "response": {"error": {"code": "subscription_sharing_usage_limit_exceeded"}}})
    with pytest.raises(ChatGPTError) as error:
        service.respond("account-selected-model", "Test")
    assert error.value.code == "subscription_sharing_usage_limit_exceeded"
    assert error.value.request_id == "req-test"


def test_dj_consent_and_limit_never_queue_speech(api, library, monkeypatch):
    client, app = api
    client.post("/library/scan", json={"path": str(library)})
    track = client.get("/library/tracks").json()[0]
    settings = client.get("/settings").json()
    settings["model"] = "account-selected-model"
    client.put("/settings", json=settings)
    assert client.post("/dj/prepare", json={"track_id": track["id"], "automatic": True}).status_code == 403
    def limited(*_):
        raise ChatGPTError("subscription_sharing_usage_limit_exceeded", "Plan limit", 429)
    monkeypatch.setattr(app.state.auth, "respond", limited)
    assert client.post("/dj/prepare", json={"track_id": track["id"]}).status_code == 429
    assert client.get("/dj/status").json()["paused"]
    assert app.state.voice.status()["pending"] == 0
    assert client.get(f"/library/tracks/{track['id']}/audio").status_code == 200


def test_generated_session_only_accepts_existing_local_tracks(api, library, monkeypatch):
    client, app = api
    client.post("/library/scan", json={"path": str(library)})
    tracks = client.get("/library/tracks").json()
    prefs = client.get("/settings").json()
    prefs["model"] = "account-selected-model"
    client.put("/settings", json=prefs)
    monkeypatch.setattr(app.state.auth, "respond", lambda *_: (
        json.dumps({"name": "Tarde tranquila", "track_ids": [t["id"] for t in tracks]}), 20))
    result = client.post("/dj/session", json={"size": 10})
    assert result.status_code == 200
    assert len(client.get("/playlists").json()[0]["track_ids"]) == 2
    monkeypatch.setattr(app.state.auth, "respond", lambda *_: (
        json.dumps({"name": "Inventada", "track_ids": ["not-in-library"]}), 20))
    assert client.post("/dj/session", json={"size": 10}).status_code == 400
    assert len(client.get("/playlists").json()) == 1
