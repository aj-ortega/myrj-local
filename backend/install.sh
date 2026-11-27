#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
python_bin="${PYTHON:-python3.11}"
if ! "$python_bin" -c 'import sys; assert sys.version_info[:2] == (3,11)' 2>/dev/null; then
    if command -v pyenv >/dev/null; then
        python_bin="$(pyenv root)/versions/3.11.11/bin/python"
    fi
fi
"$python_bin" -c 'import sys; assert sys.version_info[:2] == (3,11), "Usa PYTHON=/ruta/python3.11"'
[[ -d .venv ]] || "$python_bin" -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -r requirements.txt
if [[ "${1:-}" == "--voice" ]]; then
    .venv/bin/python -m pip install torch==2.6.0+cpu torchaudio==2.6.0+cpu --index-url https://download.pytorch.org/whl/cpu
    .venv/bin/python -m pip install -r requirements-voice.txt
    # PyPI 0.1.7 contains the dependencies but not the V3 loader present in the archive.
    .venv/bin/python -m pip install --force-reinstall --no-deps "chatterbox-tts @ git+https://github.com/resemble-ai/chatterbox.git@ab55923c27757c90cfcc407baa57dc25a7d25217"
fi
.venv/bin/python -m pip check
echo 'Backend: .venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --no-access-log'
