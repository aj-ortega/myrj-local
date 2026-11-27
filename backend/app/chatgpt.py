"""Official SIWC public-client flow. No API keys, private endpoints or browser automation."""
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlencode
import base64
import fcntl
import hashlib
import hmac
import json
import os
import secrets
import threading
import time
import uuid
import httpx
import jwt

ISSUER = "https://auth.openai.com"
AUTHORIZE = ISSUER + "/api/accounts/authorize"
TOKEN = ISSUER + "/api/accounts/oauth/token"
RESOURCE = "https://api.openai.com/v1"
SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
TERMINAL_REFRESH = {"invalid_grant", "invalid_refresh_token", "token_expired",
                    "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"}


class ChatGPTError(Exception):
    def __init__(self, code, message, status=400, request_id=None, body=None, upstream_status=None):
        super().__init__(message)
        self.code, self.status, self.request_id, self.body = code, status, request_id, body
        self.upstream_status = upstream_status

    def public(self):
        return {"code": self.code, "message": str(self), "http_status": self.status,
                "request_id": self.request_id, "body": self.body, "upstream_http_status": self.upstream_status}


class ChatGPT:
    def __init__(self, folder, callback="http://127.0.0.1:8000/auth/callback"):
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.folder, 0o700)
        self.file = self.folder / "accounts.json"
        self.callback = callback
        self.mutex = threading.RLock()
        self.pending = {}
        with self.lock():
            if not self.file.exists():
                self.write({"host_id": f"urn:uuid:{uuid.uuid4()}", "active": None, "accounts": {}})

    @contextmanager
    def lock(self):
        with self.mutex:
            fd = os.open(self.folder / "session.lock", os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                yield
            finally:
                fcntl.flock(fd, fcntl.LOCK_UN)
                os.close(fd)

    def read(self):
        return json.loads(self.file.read_text()) if self.file.exists() else {}

    def write(self, value):
        temporary = self.folder / f".accounts-{secrets.token_hex(8)}"
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w") as out:
                json.dump(value, out)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temporary, self.file)
        finally:
            temporary.unlink(missing_ok=True)

    def status(self):
        with self.lock():
            data = self.read()
            accounts = []
            for key, account in data["accounts"].items():
                accounts.append({
                    "id": key, "email": account.get("email", ""),
                    "label": f"{account.get('email', 'Cuenta ChatGPT')} · {key[:8]}",
                    "connected": bool(account.get("refresh_token") or account.get("access_token")),
                    "plan_enabled": "chatgpt.tokens.use.direct" in account.get("scopes", []),
                })
            active = next((a for a in accounts if a["id"] == data["active"]), None)
            return {"accounts": accounts, "active": data["active"], "account": active}

    def begin(self, account_id=None, reconsent=False, new_account=False):
        with self.lock():
            data = self.read()
            account = data["accounts"].get(account_id) if account_id else None
            if account_id and not account:
                raise ChatGPTError("unknown_account", "Cuenta no encontrada")
            state, nonce, verifier = (secrets.token_urlsafe(32) for _ in range(3))
            client_id = account["client_id"] if account else (
                "dynamic_agent_client" if new_account else data.get("incomplete_client_id", "dynamic_agent_client"))
            self.pending = {s: p for s, p in self.pending.items() if p["created"] > time.time() - 600}
            self.pending[state] = dict(nonce=nonce, verifier=verifier, client_id=client_id,
                                       account_id=account_id, created=time.time())
            challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
            params = dict(client_id=client_id, ext_agent_host_id=data["host_id"], response_type="code",
                          redirect_uri=self.callback, scope=SCOPES, resource=RESOURCE, state=state,
                          nonce=nonce, code_challenge_method="S256", code_challenge=challenge)
            if account:
                if account.get("id_token"):
                    params["id_token_hint"] = account["id_token"]
                if account.get("email"):
                    params["login_hint"] = account["email"]
            elif client_id == "dynamic_agent_client":
                params["agent_name_hint"] = "MyRJ Local"
            if reconsent:
                params["prompt"] = "consent"
            return AUTHORIZE + "?" + urlencode(params), state

    def validate_id(self, token, client_id, nonce=None):
        key = jwt.PyJWKClient(ISSUER + "/.well-known/jwks.json").get_signing_key_from_jwt(token)
        claims = jwt.decode(token, key.key, algorithms=["RS256"], issuer=ISSUER,
                            audience=client_id, options={"require": ["exp", "iss", "aud", "sub"]})
        if nonce is not None and not hmac.compare_digest(str(claims.get("nonce", "")), nonce):
            raise ChatGPTError("invalid_nonce", "La respuesta de autorización no coincide")
        return claims

    @staticmethod
    def token_response(payload):
        try:
            response = httpx.post(TOKEN, data=payload, timeout=30)
        except httpx.HTTPError as exc:
            raise ChatGPTError("network", "No se pudo contactar con ChatGPT", 503) from exc
        try:
            body = response.json()
        except ValueError:
            body = {"detail": "Respuesta OAuth no JSON"}
        if not response.is_success:
            error = body.get("error")
            code = error.get("code", "oauth_error") if isinstance(error, dict) else error or "oauth_error"
            raise ChatGPTError(code, "No se pudo renovar o autorizar la sesión", response.status_code,
                               response.headers.get("x-request-id"), body)
        return body

    @staticmethod
    def apply_tokens(account, tokens):
        if tokens.get("token_type", "").lower() != "bearer" or not tokens.get("access_token"):
            raise ChatGPTError("invalid_token_response", "Respuesta OAuth incompleta")
        scopes = tokens["scope"].split() if "scope" in tokens else account.get("scopes", [])
        return {**account, **{k: tokens[k] for k in ("access_token", "refresh_token", "id_token")
                             if k in tokens}, "scopes": scopes,
                "expires_at": time.time() + float(tokens.get("expires_in", 3600))}

    def complete(self, query, browser_state):
        state = query.get("state", "")
        with self.lock():
            if not browser_state or not hmac.compare_digest(state, browser_state):
                raise ChatGPTError("invalid_state", "Sesión de autorización incorrecta")
            pending = self.pending.pop(state, None)
            if not pending or pending["created"] < time.time() - 600:
                raise ChatGPTError("expired_state", "La autorización caducó. Vuelve a iniciarla.")
            if query.get("error"):
                raise ChatGPTError(query["error"], "Autorización cancelada o denegada")
            issued = query.get("client_id") or pending["client_id"]
            if issued == "dynamic_agent_client" or not query.get("code"):
                raise ChatGPTError("incomplete_registration", "Registro OAuth incompleto")
            if pending["client_id"] != "dynamic_agent_client" and issued != pending["client_id"]:
                raise ChatGPTError("client_mismatch", "El registro OAuth no coincide")
            try:
                tokens = self.token_response(dict(grant_type="authorization_code", client_id=issued,
                    code=query["code"], code_verifier=pending["verifier"],
                    redirect_uri=self.callback, resource=RESOURCE))
            except ChatGPTError as exc:
                if exc.code == "invalid_grant" and not pending["account_id"]:
                    data = self.read()
                    data["incomplete_client_id"] = issued
                    self.write(data)
                raise
            try:
                identity = self.validate_id(tokens["id_token"], issued, pending["nonce"])
            except (jwt.PyJWTError, KeyError) as exc:
                raise ChatGPTError("invalid_identity", "No se pudo verificar la identidad de ChatGPT") from exc
            data = self.read()
            old = data["accounts"].get(pending["account_id"])
            if old and old["subject"] != identity["sub"]:
                raise ChatGPTError("identity_mismatch", "La identidad no corresponde a la cuenta elegida")
            key = hashlib.sha256(f"{issued}:{identity['sub']}".encode()).hexdigest()
            account = dict(client_id=issued, subject=identity["sub"], issuer=ISSUER,
                           email=identity.get("email", "Cuenta ChatGPT"))
            data["accounts"][key] = self.apply_tokens(account, tokens)
            data["active"] = key
            if data.get("incomplete_client_id") == issued:
                data.pop("incomplete_client_id")
            self.write(data)
            return key

    def select(self, key):
        with self.lock():
            data = self.read()
            if key not in data["accounts"]:
                raise ChatGPTError("unknown_account", "Cuenta no encontrada")
            data["active"] = key
            self.write(data)

    def access_token(self, force=False):
        with self.lock():
            data = self.read()
            account = data["accounts"].get(data["active"])
            if not account or not account.get("access_token"):
                raise ChatGPTError("not_connected", "Inicia sesión con ChatGPT", 401)
            if "chatgpt.tokens.use.direct" not in account.get("scopes", []):
                raise ChatGPTError("plan_not_authorized", "Autoriza el uso de tu plan de ChatGPT", 403)
            if force or account["expires_at"] < time.time() + 90:
                if not account.get("refresh_token"):
                    raise ChatGPTError("sign_in_required", "Vuelve a iniciar sesión", 401)
                try:
                    tokens = self.token_response(dict(grant_type="refresh_token",
                        client_id=account["client_id"], refresh_token=account["refresh_token"], resource=RESOURCE))
                except ChatGPTError as exc:
                    if exc.code in TERMINAL_REFRESH:
                        for name in ("access_token", "refresh_token", "id_token"):
                            account.pop(name, None)
                        self.write(data)
                    raise
                if tokens.get("id_token"):
                    identity = self.validate_id(tokens["id_token"], account["client_id"])
                    if identity["sub"] != account["subject"]:
                        raise ChatGPTError("identity_mismatch", "La identidad renovada no coincide")
                account = self.apply_tokens(account, tokens)
                data["accounts"][data["active"]] = account
                self.write(data)
                if "chatgpt.tokens.use.direct" not in account.get("scopes", []):
                    raise ChatGPTError("plan_not_authorized", "El permiso de uso del plan ya no está disponible", 403)
            return account["access_token"]

    def logout(self):
        with self.lock():
            data = self.read()
            account = data["accounts"].get(data["active"])
            confirmed = True
            if account and account.get("refresh_token"):
                confirmed = False
                try:
                    discovery = httpx.get(ISSUER + "/.well-known/openid-configuration", timeout=10).json()
                    endpoint = discovery["revocation_endpoint"]
                    if not endpoint.startswith(ISSUER + "/"):
                        raise ValueError("Revocation issuer mismatch")
                    for attempt in range(2):
                        try:
                            response = httpx.post(endpoint, data=dict(token=account["refresh_token"],
                                token_type_hint="refresh_token", client_id=account["client_id"]), timeout=10)
                        except httpx.HTTPError:
                            if attempt == 0:
                                time.sleep(0.5)
                            continue
                        if response.status_code == 200:
                            confirmed = True
                            break
                        if response.status_code < 500:
                            break
                        time.sleep(0.5 * (attempt + 1))
                except (httpx.HTTPError, ValueError, KeyError):
                    pass
            if account:
                for name in ("access_token", "refresh_token", "id_token", "expires_at"):
                    account.pop(name, None)
                self.write(data)
            return {"revocation_confirmed": confirmed}

    def models(self):
        try:
            response = httpx.get(RESOURCE + "/models",
                                headers={"Authorization": "Bearer " + self.access_token()}, timeout=20)
        except httpx.HTTPError as exc:
            raise ChatGPTError("network", "Catálogo de modelos no disponible", 503) from exc
        if not response.is_success:
            self.raise_response(response)
        return [{"slug": m["slug"], "display_name": m["display_name"]}
                for m in response.json().get("models", []) if m.get("visibility") == "list"]

    @staticmethod
    def raise_response(response):
        try:
            body = response.json()
        except ValueError:
            body = {"detail": response.text[:500]}
        error = body.get("error") if isinstance(body, dict) else None
        code = error.get("code", "http_error") if isinstance(error, dict) else "http_error"
        raise ChatGPTError(code, "ChatGPT no pudo completar la solicitud", response.status_code,
                           response.headers.get("x-request-id"), body)

    def respond(self, model, prompt):
        token = self.access_token()
        text, completed, usage = "", False, 0
        try:
            with httpx.stream("POST", RESOURCE + "/responses",
                    headers={"Authorization": "Bearer " + token},
                    json={"model": model, "input": [{"role": "user", "content": prompt}],
                          "store": False, "stream": True}, timeout=httpx.Timeout(90, connect=15)) as response:
                if not response.is_success:
                    response.read()
                    self.raise_response(response)
                event_data = []
                for line in response.iter_lines():
                    if line.startswith("data:"):
                        event_data.append(line[5:].lstrip())
                    elif not line and event_data:
                        raw = "\n".join(event_data)
                        event_data = []
                        if raw == "[DONE]":
                            continue
                        event = json.loads(raw)
                        kind = event.get("type")
                        if kind == "response.output_text.delta":
                            text += event.get("delta", "")
                        elif kind == "response.completed":
                            completed = True
                            usage = event.get("response", {}).get("usage", {}).get("total_tokens", 0)
                        elif kind in {"response.failed", "response.incomplete", "error"}:
                            error = event.get("response", {}).get("error") or event.get("error") or event
                            raise ChatGPTError(error.get("code", kind), "Intervención no completada",
                                               503, response.headers.get("x-request-id"), event,
                                               getattr(response, "status_code", 200))
        except httpx.HTTPError as exc:
            raise ChatGPTError("network", "Conexión con ChatGPT interrumpida", 503) from exc
        if not completed:
            raise ChatGPTError("incomplete_stream", "El stream terminó sin response.completed", 503)
        return text.strip(), usage
