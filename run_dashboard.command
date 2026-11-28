#!/bin/bash
# Double-click to start the EchoAI dashboard on the full dataset.
cd "$(dirname "$0")"
source .venv/bin/activate
python -m backend.precompute >/dev/null 2>&1 || true   # refreshes data/cache if missing (about 15 s)
python run.py
