#!/usr/bin/env bash
# Local OpenAI-compatible model server for developing Kestrel's pi engine without API keys.
# Qwen3 1.7B (Q4_K_M) with an 8k context and a q8 KV cache stays around 1.6 GB of RAM.
# Kestrel's supervisor runs this on demand (server/model-host.ts); run it by hand and the supervisor stays out of the way.
set -euo pipefail
MODEL="${KESTREL_LOCAL_MODEL:-$HOME/.kestrel/models/Qwen3-1.7B-Q4_K_M.gguf}"
PORT="${KESTREL_LOCAL_MODEL_PORT:-8080}"
[ -f "$MODEL" ] || { echo "model not found: $MODEL" >&2; exit 1; }
ARGS=(
  --model "$MODEL"
  --host 127.0.0.1 --port "${PORT}"
  --ctx-size "${KESTREL_LOCAL_CTX:-16384}" --parallel 1
  --cache-type-k q8_0 --cache-type-v q8_0
  --jinja --alias kestrel-local
  --log-disable
)
# The supervisor's tag becomes llama-server's argv[0], which is how its guardian tells this server from one run by hand.
if [ -n "${KESTREL_PROCESS_TAG:-}" ]; then exec -a "$KESTREL_PROCESS_TAG" llama-server "${ARGS[@]}"; fi
exec llama-server "${ARGS[@]}"
