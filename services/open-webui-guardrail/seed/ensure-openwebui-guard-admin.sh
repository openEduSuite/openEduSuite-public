#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 openEduSuite Contributors
# SPDX-License-Identifier: Apache-2.0
#
# ensure-openwebui-guard-admin.sh — persistiertes Provisioning des
# Open-WebUI-Admin-Tokens fuer den Qwen3Guard-Filter (namespace llm).
#
# Der Filter wird via offizieller Open-WebUI-Admin-API installiert
# (scripts/install-openwebui-guardrail.sh). Dafuer braucht die Deployment-
# Routine einen Admin-Token aus Open WebUI (Settings -> Admin Panel ->
# API Keys). Genau wie bei allen anderen Secrets dieses Repos gilt:
#
#   - KEIN Key-Material in Git. Das Secret `open-webui-guard` (ns llm,
#     Key `admin-token`) wird LIVE geseedet und nie von ArgoCD
#     zurueckgeschrieben (gleiche Policy wie k8s/llm/secret-litellm.yaml:
#     placeholder-Vorlage, ArgoCD ignoriert /data + /stringData).
#   - Einmaliges Bootstrap: Ein Admin erzeugt in Open WebUI einen API-Key
#     (oder hinterlegt einen Admin-Bearer-JWT) und gib ihn EINMAL hier ein:
#       OPENWEBUI_ADMIN_TOKEN="sk-..." seeds/ensure-openwebui-guard-admin.sh
#     Danach liest die gesamte Kette (install/verify/check) den Token
#     ausschliesslich aus dem Cluster-Secret — persistiert, rotierbar, nie
#     in der Shell-History nach dem ersten Seed.
#
# Idempotent:
#   - Secret/Key fehlt + Env gesetzt   -> anlegen (einmalig, additiv)
#   - Secret/Key fehlt + kein Env      -> -hint-Ausgabe (Bootstrap-Schritt)
#   - Secret/Key vorhanden             -> Format pruefen, NIE ueberschreiben
#
# Aufruf:
#   seeds/ensure-openwebui-guard-admin.sh            # anlegen/verifizieren
#   seeds/ensure-openwebui-guard-admin.sh --check    # nur verifizieren
#   OPENWEBUI_ADMIN_TOKEN="sk-..." seeds/ensure-openwebui-guard-admin.sh
#
# Voraussetzungen: kubectl auf den Suite-Cluster.

set -uo pipefail

NS="${OPEN_WEBUI_NS:-llm}"
SECRET="open-webui-guard"
KEY="admin-token"
CHECK_ONLY="${1:-}"
TOKEN="${OPENWEBUI_ADMIN_TOKEN:-}"

if ! command -v kubectl >/dev/null 2>&1; then
  echo "FEHLER: kubectl nicht im PATH" >&2
  exit 1
fi

hint() {
  cat >&2 <<'EOF'
HINWEIS Bootstrap (EINMALIG):
  Der Filter braucht einen Open-WebUI-Admin-Token. Erzeuge ihn in
  https://ai.example.org  -> Profil -> Einstellungen -> API Keys
  (Admin-Panel -> API Keys in neueren Versionen), dann persistiere ihn:
    OPENWEBUI_ADMIN_TOKEN="sk-..." seeds/ensure-openwebui-guard-admin.sh
  Danach laeuft die gesamte Guardrail-Kette ohne weitere Eingabe.
EOF
}

if kubectl -n "$NS" get secret "$SECRET" >/dev/null 2>&1; then
  VALUE="$(kubectl -n "$NS" get secret "$SECRET" -o jsonpath="{.data.$KEY}" 2>/dev/null | base64 -d 2>/dev/null)"
  if [ -z "$VALUE" ]; then
    echo "FEHLER: Secret $NS/$SECRET existiert, aber Key '$KEY' fehlt/leer." >&2
    hint
    exit 1
  fi
  case "$VALUE" in
    sk-*|eyJ*) echo "OK   Secret $NS/$SECRET vorhanden, Format gueltig (API-Key/JWT), unveraendert." ;;
    *)         echo "WARNUNG: '$KEY' hat unerwartetes Format (erwartet sk-... oder JWT). Rotation pruefen." ;;
  esac
  exit 0
fi

if [ "$CHECK_ONLY" = "--check" ]; then
  echo "FEHLER: Secret $NS/$SECRET fehlt (--check)." >&2
  hint
  exit 1
fi

if [ -z "$TOKEN" ]; then
  echo "FEHLER: OPENWEBUI_ADMIN_TOKEN nicht gesetzt und Secret fehlt." >&2
  hint
  exit 1
fi

kubectl -n "$NS" create secret generic "$SECRET" --from-literal="$KEY=$TOKEN"
echo "OK   Secret $NS/$SECRET angelegt (Key '$KEY'); Token persistiert, nicht in Git."
TOKEN=""  # nicht in der Umgebung stehen lassen
