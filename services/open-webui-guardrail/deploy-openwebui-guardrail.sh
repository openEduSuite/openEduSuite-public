#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 openEduSuite Contributors
# SPDX-License-Identifier: Apache-2.0
#
# deploy-openwebui-guardrail.sh — persistierte Guardrail-Deployment-Routine
# fuer das openEduSuite-Open-WebUI. Fuehrt die vollstaendige, idempotente
# Kette aus; jeder Schritt einzeln erzwingbar/verifizierbar:
#
#   1. seeds/ensure-qwen3guard-model.sh        Guard-Modell auf ollama-next
#   2. seeds/ensure-openwebui-guard-admin.sh   Admin-Token als Cluster-Secret
#                                              (Bootstrap: EINMALIG
#                                              OPENWEBUI_ADMIN_TOKEN=... setzen)
#   3. scripts/install-openwebui-guardrail.sh  Filter ueber Admin-API installieren
#   4. node tests/sso/check-open-webui-guardrail.mjs   L2-Vertragstest
#   5. scripts/test-qwen3guard-matrix.sh       Matrix gegen das echte Modell
#
# Alles ist aus diesem Repo reproduzierbar (Deployment-Persistenz): Modell-,
# Token- und Filter-Zustand werden nur bei Drift angefasst, nie unnoetig
# rotiert; Key-Material liegt ausschliesslich im Cluster-Secret, nie in Git.
#
# Aufruf:
#   ./scripts/deploy-openwebui-guardrail.sh                     # alles inkl. Matrix
#   SKIP_MATRIX=1 ./scripts/deploy-openwebui-guardrail.sh       # ohne Matrix (schnell)
#   OPENWEBUI_ADMIN_TOKEN="sk-..." ./scripts/deploy-openwebui-guardrail.sh  # Bootstrap
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
SKIP_MATRIX="${SKIP_MATRIX:-0}"

step() { echo; echo "==== $1 ===="; }

step "1/5 Guard-Modell (ollama-next)"
"$ROOT/seeds/ensure-qwen3guard-model.sh" || exit 1

step "2/5 Admin-Token (Cluster-Secret open-webui-guard)"
"$ROOT/seeds/ensure-openwebui-guard-admin.sh" || exit 1

step "3/5 Filter installieren (Admin-API)"
"$ROOT/scripts/install-openwebui-guardrail.sh" || exit 1

step "4/5 L2-Vertragstest"
node "$ROOT/tests/sso/check-open-webui-guardrail.mjs" || exit 1

if [ "$SKIP_MATRIX" != "1" ]; then
  step "5/5 Matrix gegen echtes Modell"
  "$ROOT/scripts/test-qwen3guard-matrix.sh" || exit 1
else
  echo "(Matrix uebersprungen, SKIP_MATRIX=1)"
fi

echo
echo "=== Guardrail-Deployment abgeschlossen (alle Schritte gruen) ==="
