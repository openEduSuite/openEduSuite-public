#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 openEduSuite Contributors
# SPDX-License-Identifier: Apache-2.0
#
# ensure-qwen3guard-model.sh — idempotentes Provisioning des Qwen3Guard-
# Guard-Modells auf ollama-next (namespace llm).
#
# Qwen3Guard-Gen-0.6B ist NICHT in der offiziellen Ollama-Library (Registry
# 404, verifiziert 2026-11-27) — deshalb Hugging-Face-GGUF-Referenz. Das
# Modell gehört zur openEduSuite-Deployment-Routine, kein manueller
# exec-Pull mehr.
#
#   - Modell fehlt   -> pull (hf.co/mradermacher/Qwen3Guard-Gen-0.6B-GGUF)
#   - Modell da      -> unveraendert lassen, Existenz + Groesse verifizieren
#     (der in-pod-CLI-Pull braucht OLLAMA_HOST=127.0.0.1:11434, sonst
#     verbindet die CLI auf 0.0.0.0 und schlaegt fehl)
#
# Voraussetzungen: kubectl auf den Suite-Cluster, ollama-next (ns llm) laeuft.
#
# Aufruf:
#   seeds/ensure-qwen3guard-model.sh          # pull/verify (default)
#   seeds/ensure-qwen3guard-model.sh --check  # nur verifizieren, Exit 1 bei Fehlen

set -uo pipefail

NS="${LLM_NS:-llm}"
POD="${LLM_POD:-ollama-next-0}"
MODEL="hf.co/mradermacher/Qwen3Guard-Gen-0.6B-GGUF"
CHECK_ONLY="${1:-}"

if ! command -v kubectl >/dev/null 2>&1; then
  echo "FEHLER: kubectl nicht im PATH" >&2
  exit 1
fi

tags() {
  kubectl -n "$NS" exec "$POD" -- sh -c \
    'curl -s http://127.0.0.1:11434/api/tags' 2>/dev/null
}

if tags | grep -q "$MODEL"; then
  echo "OK   Guard-Modell $MODEL ist bereits geladen (ollama-next/$NS)."
  exit 0
fi

if [ "$CHECK_ONLY" = "--check" ]; then
  echo "FEHLER: Guard-Modell $MODEL fehlt auf ollama-next (--check, kein Pull)." >&2
  exit 1
fi

echo "INFO pull-Qwen3Guard auf ollama-next/$NS ..."
kubectl -n "$NS" exec "$POD" -- sh -c \
  "OLLAMA_HOST=127.0.0.1:11434 ollama pull $MODEL" 2>&1 | tail -3

if tags | grep -q "$MODEL"; then
  echo "OK   Guard-Modell $MODEL provisioniert (ollama-next/$NS)."
  exit 0
fi
echo "FEHLER: Pull abgeschlossen, aber Modell nicht in /api/tags." >&2
exit 1
