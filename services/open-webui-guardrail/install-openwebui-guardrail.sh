#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 openEduSuite Contributors
# SPDX-License-Identifier: Apache-2.0
#
# install-openwebui-guardrail.sh — Qwen3Guard-Filter in openEduSuite Open WebUI
# integrieren (idempotent, via offizieller Admin-API, Open WebUI v0.13.x).
#
# Installiert/aktualisiert die Filter-Function aus
#   scripts/functions/qwen3guard_filter.py
# in der Open-WebUI-Instanz. Open WebUI speichert Functions in seiner Datenbank
# (kein Filesystem-Load), deshalb ist der unterstützte Weg die Admin-API.
#
# Routen (v0.13.x, verifiziert am Quellcode v0.13.5):
#   GET    /api/v1/functions/id/{id}        -> FunctionModel (mit content)
#   POST   /api/v1/functions/create         -> FunctionForm {id,name,content,meta}
#   POST   /api/v1/functions/id/{id}/update -> FunctionForm (Inhalt-Drift)
#   POST   /api/v1/functions/id/{id}/toggle -> is_active umschalten (bodylos)
#   POST   /api/v1/functions/id/{id}/valves/update -> {"valves": {...}}
#
# Idempotenz:
#   - fehlt                    -> create + toggle + valves + Verifikation
#   - Inhalt == Repo, aktiv    -> nichts tun
#   - Inhalt-Drift             -> /update (kein Recreate nötig)
#   - vorhanden aber inaktiv   -> toggle
#   - Ventile werden bei Abweichung /valves/update gesetzt (explizit, damit die
#     Konfiguration nicht implizit von Env-Defaults der WebUI abhängt).
#
# Benötigt: OPENWEBUI_ADMIN_TOKEN (Env) oder Cluster-Secret
#   open-webui-guard/admin-token (ns llm; seeds/ensure-openwebui-guard-admin.sh).
# Optional: OPENWEBUI_BASE (Default https://ai.openedusuite.org),
#   GUARD_MODEL, DRY_RUN=1 (nur Payload + Analyse, keine Änderung).
#
# Voraussetzungen am Ausführungsort: curl, python3, kubectl (für Secret-Fallback);
# in der Open-WebUI-Instanz muss der Schalter „API Keys\" aktiv sein
# (config auth.enable_api_keys=true — siehe docs/services-openwebui-guardrails.md).
#
# Aufruf:  ./scripts/install-openwebui-guardrail.sh
# Exit 0 = installiert/aktuell; 2 = Fehler; 3 = kein Token.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
FILTER_FILE="$ROOT/scripts/functions/qwen3guard_filter.py"

BASE="${OPENWEBUI_BASE:-https://ai.openedusuite.org}"
FUNC_ID="qwen3guard"
NAME="Qwen3Guard (Content + Injection + PII)"
GUARD_MODEL="${GUARD_MODEL:-hf.co/mradermacher/Qwen3Guard-Gen-0.6B-GGUF:latest}"
OLLAMA_BASE_URL="${GUARD_OLLAMA_BASE_URL:-http://ollama:11434}"

TOKEN="${OPENWEBUI_ADMIN_TOKEN:-}"
if [ -z "$TOKEN" ] && command -v kubectl >/dev/null 2>&1; then
  SEC="$(kubectl -n "${OPEN_WEBUI_NS:-llm}" get secret open-webui-guard \
    -o jsonpath='{.data.admin-token}' 2>/dev/null || true)"
  [ -n "$SEC" ] && TOKEN="$(printf '%s' "$SEC" | base64 -d 2>/dev/null || true)"
fi
if [ -z "$TOKEN" ]; then
  echo "FEHLER: OPENWEBUI_ADMIN_TOKEN nicht gesetzt und kein Secret open-webui-guard/admin-token (ns llm)." >&2
  echo "  seeds/ensure-openwebui-guard-admin.sh  ausfuehren (Bootstrap), dann erneut." >&2
  exit 3
fi
[ -f "$FILTER_FILE" ] || { echo "FEHLER: $FILTER_FILE fehlt." >&2; exit 2; }

AUTH="Authorization: Bearer $TOKEN"
CONTENT="$(cat "$FILTER_FILE")"   # Command-Subst. entfernt trailing newlines
# sha-Referenz: Repo-File ohne trailing newlines (live wird genauso normalisiert)
NEW_SHA="$(python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read().rstrip(b"\n")).hexdigest())' "$FILTER_FILE")"

# --- FunctionForm-Payload (id,name,content,meta) ----------------------------
FORM_JSON="$(python3 - "$FUNC_ID" "$NAME" "$CONTENT" <<'PYEOF'
import json, sys
fid, name, content = sys.argv[1], sys.argv[2], sys.argv[3]
desc = "Qwen3Guard guardrail (openEduSuite): Content-Moderation, Injection-Abwehr, PII-Redaction."
print(json.dumps({"id": fid, "name": name, "content": content,
                  "meta": {"description": desc}}))
PYEOF
)"

# --- Valves-Payload (flaches Dict — /valves/update fuellt Valves(**body)) ----
VALVES_JSON="$(python3 - "$GUARD_MODEL" "$OLLAMA_BASE_URL" <<'PYEOF'
import json, sys
print(json.dumps({
    "ollama_base_url": sys.argv[2],
    "guard_model": sys.argv[1],
    "guard_timeout": 30,
    "num_predict": 64,
    "block_on_unsafe": True,
    "block_on_jailbreak": True,
    "allow_controversial": True,
    "enable_injection": True,
    "enable_pii": True,
    "fail_closed": True,
    "log_path": "/app/backend/data/guardrail.log",
}))
PYEOF
)"

api_get()    { curl -s -o "$1" -w '%{http_code}' -m 30 -H "$AUTH" "$BASE/api/v1/functions/id/$FUNC_ID"; }
api_post()   { curl -fsS -m 60 -X POST -H "$AUTH" -H "Content-Type: application/json" -d "$2" "$BASE/api/v1/functions/$1" >/dev/null; }
api_toggle() { curl -fsS -m 30 -X POST -H "$AUTH" "$BASE/api/v1/functions/id/$FUNC_ID/toggle" >/dev/null; }
api_global() { curl -fsS -m 30 -X POST -H "$AUTH" "$BASE/api/v1/functions/id/$FUNC_ID/toggle/global" >/dev/null; }

echo "== Open WebUI: $BASE (function id: $FUNC_ID) =="
TMP="$(mktemp)"; trap 'rm -f "$TMP"' EXIT

STATUS="$(api_get "$TMP")" || { echo "FEHLER: GET $BASE/api/v1/functions/id/$FUNC_ID nicht moeglich (Netzwerk/Proxy?)" >&2; exit 2; }
case "$STATUS" in
  200) ;;
  # v0.13.x antwortet auf unbekannte Funktions-IDs mit 401 NOT_FOUND (404 möglich)
  401|404) STATE="missing" ;;
  *)   echo "FEHLER: GET /functions/id/$FUNC_ID -> HTTP $STATUS (Token/Endpoint?)" >&2; exit 2 ;;
esac
if [ "$STATUS" = "200" ]; then
  STATE="$(python3 - "$TMP" "$NEW_SHA" <<'PYEOF'
import json, sys, hashlib
f = json.load(open(sys.argv[1]))
cur = hashlib.sha256((f.get("content") or "").rstrip("\n").encode()).hexdigest()
print(('same' if cur == sys.argv[2] else 'drift') + ('|active' if f.get("is_active") else '|inactive'))
PYEOF
)"
fi
KIND="${STATE%%|*}"; ACT="${STATE#*|}"

if [ "${DRY_RUN:-0}" = "1" ]; then
  echo "[dry-run] Zustand: ${KIND} (${ACT:-n/a}); Payload $(printf '%s' "$FORM_JSON" | wc -c) Bytes, keine Änderung."
  exit 0
fi

case "$KIND" in
  missing)
    echo "create: Funktion fehlt -> POST /create"
    api_post "create" "$FORM_JSON"
    # v0.13.5: create aktiviert bei der ersten Function automatisch
    # (erste Function erzwingt is_active=True). Idempotent nachprüfen:
    STATUS="$(api_get "$TMP")" || { echo "FEHLER: GET $BASE/api/v1/functions/id/$FUNC_ID nicht moeglich (Netzwerk/Proxy?)" >&2; exit 2; }
    if [ "$STATUS" = "200" ] && ! python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("is_active") else 1)' "$TMP"; then
      echo "activate: neu angelegt aber inaktiv -> toggle"
      api_toggle
    fi
    ;;
  drift)
    echo "update: Inhalt-Drift (neu $NEW_SHA) -> POST /id/$FUNC_ID/update"
    api_post "id/$FUNC_ID/update" "$FORM_JSON"
    ;;
  same)
    echo "ok:     Inhalt identisch zum Repo (sha $NEW_SHA)"
    ;;
esac

# Ventile immer explizit setzen (idempotent; macht Konfiguration unabhängig
# von Env-Defaults der Instanz).
api_post "id/$FUNC_ID/valves/update" "$VALVES_JSON"

# --- Aktivierung + Global sicherstellen -------------------------------------
STATUS="$(api_get "$TMP")" || { echo "FEHLER: GET $BASE/api/v1/functions/id/$FUNC_ID nicht moeglich (Netzwerk/Proxy?)" >&2; exit 2; }
if [ "$STATUS" != "200" ]; then echo "FEHLER: Nach Install nicht abrufbar." >&2; exit 2; fi
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if (d.get("is_active"), d.get("is_global")) == (True, True) else 1)' "$TMP" \
  || true
if ! python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("is_active") else 1)' "$TMP"; then
  echo "activate: inaktiv -> toggle"
  api_toggle
fi
if ! python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1])).get("is_global") else 1)' "$TMP"; then
  echo "global: nicht global -> toggle/global"
  api_global
fi

# --- Verifikation ------------------------------------------------------------
api_get "$TMP" >/dev/null || { echo "FEHLER: Verifikations-GET fehlgeschlagen (Netzwerk?)" >&2; exit 2; }
python3 - "$TMP" "$NEW_SHA" "$FUNC_ID" <<'PYEOF'
import json, sys, hashlib
f = json.load(open(sys.argv[1]))
sha = hashlib.sha256((f.get("content") or "").rstrip("\n").encode()).hexdigest()
assert f.get("type") == "filter", f'type={f.get("type")}'
assert f.get("is_active") is True, "is_active!=True"
assert f.get("is_global") is True, "is_global!=True"
assert sha == sys.argv[2], f'sha drift: {sha} != {sys.argv[2]}'
print(f'verifiziert: id={f.get("id")} type=filter active=True global=True sha={sys.argv[2][:12]}…')
PYEOF

echo "Fertig. Log: /app/backend/data/guardrail.log im open-webui-Volume."
