#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if command -v fnm >/dev/null; then
    eval "$(fnm env --shell bash)"
    fnm use
fi
node -e 'if (Number(process.versions.node.split(".")[0]) < 20) { console.error("Se requiere Node 20+, recomendado 22"); process.exit(1); }'
[[ -x backend/.venv/bin/python ]] || { echo "Ejecuta primero: bash backend/install.sh --voice"; exit 1; }
[[ -d node_modules ]] || { echo "Ejecuta primero: npm ci"; exit 1; }
backend/.venv/bin/python - <<'PY'
import socket
for port in (3000, 8000):
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port))
        except OSError:
            raise SystemExit(f"Puerto {port} ocupado. Cierra la instancia anterior antes de iniciar otra.")
PY
backend_pid=""
web_pid=""
cleanup() {
    [[ -z "$backend_pid" ]] || kill "$backend_pid" 2>/dev/null || true
    [[ -z "$web_pid" ]] || kill "$web_pid" 2>/dev/null || true
}
trap cleanup EXIT INT TERM
(
    cd backend
    exec .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log
) &
backend_pid=$!
node node_modules/next/dist/bin/next dev -H 127.0.0.1 &
web_pid=$!
echo "MyRJ Local: http://127.0.0.1:3000/studio · Ctrl+C para detener ambos servicios."
wait -n "$backend_pid" "$web_pid"
