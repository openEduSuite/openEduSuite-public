# Open WebUI Guardrail (Qwen3Guard)

Self-hosted content moderation, prompt-injection blocking and PII redaction
for Open WebUI, enforced by a small guard model on Ollama — built for the
deployment chain in this repo. This directory holds the filter function, the
idempotent installer, the provisioning seeds and the verification tests.


> **Stand:** 2026-11-27 · Design: `docs/superpowers/specs/2026-11-27-openwebui-qwen3guard-guardrails-design.md`

Der Filter **`scripts/functions/qwen3guard_filter.py`** (Open WebUI `type="filter"`)
moderiert jeden Chat-Turn vor dem Modell (`request`) und nach der Antwort
(`outlet`):

| Schicht | Quelle | Wirkung |
|---|---|---|
| Content-Moderation | Qwen3Guard-Gen-0.6B auf `ollama-next` (CPU) | `Unsafe` → blockieren; `Controversial` → loggen |
| Jailbreak/Prompt-Injection | Qwen3Guard-Kategorie `Jailbreak` + schmale Heuristik | blockieren (auch bei nur `Controversial`) |
| PII | Heuristik (E-Mail, Telefon, IBAN, Matrikelnummer) | Redact zu `[EMAIL]`/`[PHONE]`/`[IBAN]`/`[MATRIKELNUMMER]` — auf **allen** user-Messages des Verlaufs, nicht nur der letzten (Vor-Turns werden jeden Turn raw mitgeschickt) |

**Wichtige verifizierte Fakten (2026-11-27, echtes Modell im Cluster):**
- Qwen3Guard erkennt **kein PII** (E-Mail/Telefon → `Safe`) → Heuristik ist zwingend.
- Klassische Jailbreaks liefern `Controversial`/`Jailbreak` (nicht `Unsafe`) → Kategorie-Regel nötig.
- Latenz warm **~0.63–0.73 s/Call** (CPU, 451 MB GGUF), erster Call ~1.5 s (Modell-Load).
- Verifikation: `./scripts/test-qwen3guard-matrix.sh` (12/12 OK).

## 1. Guard-Modell

Provisioniert durch `seeds/ensure-qwen3guard-model.sh` (idempotent, pull/verify).
Äquivalent von Hand:

```bash
kubectl -n llm exec ollama-next-0 -- sh -c \
  'OLLAMA_HOST=127.0.0.1:11434 ollama pull hf.co/mradermacher/Qwen3Guard-Gen-0.6B-GGUF'
```

Qwen3Guard ist **nicht** in der offiziellen Ollama-Library (Stand 2026-11-27),
deshalb die HF-GGUF-Referenz. Sichtbar als
`hf.co/mradermacher/Qwen3Guard-Gen-0.6B-GGUF:latest`.

## 2. Integration in openEduSuite (Repo) — persistierte Deployment-Routine

Der gesamte Guardrail ist Bestandteil des Deployments und aus dem Repo
reproduzierbar. Ein Befehl ersetzt alle Einzelschritte:

```bash
# Komplette, idempotente Kette (Modell -> Token -> Filter -> L2-Check -> Matrix):
./scripts/deploy-openwebui-guardrail.sh
# Schneller Lauf ohne Matrix-Teil:
SKIP_MATRIX=1 ./scripts/deploy-openwebui-guardrail.sh
```

Die Kette im Einzelnen (jeder Schritt einzeln aufrufbar):

| Schritt | Skript | Zweck |
|---|---|---|
| 1 | `seeds/ensure-qwen3guard-model.sh` | Guard-Modell auf `ollama-next` (pull/verify, idempotent) |
| 2 | `seeds/ensure-openwebui-guard-admin.sh` | Admin-Token als Cluster-Secret `open-webui-guard`/`admin-token` (ns `llm`) — **kein Key-Material in Git** |
| 3 | `scripts/install-openwebui-guardrail.sh` | Filter über Admin-API installieren (create/drift-recreate/activate + Verifikation); liest Token aus Env **oder** Secret |
| 4 | `node tests/sso/check-open-webui-guardrail.mjs` | L2-Vertragstest (Existenz, `type=filter`, `is_active`, `is_global`, sha256) |
| 5 | `scripts/test-qwen3guard-matrix.sh` | Matrix gegen das echte Modell (12/12) |

**Bootstrap ohne GUI (dokumentierter Ablauf, so ausgeführt 2026-11-27):**
Der Instanz war kein API-Key bekannt und das Pod hat keine Tools — der Key
wurde direkt in die WebUI-Datenbank gesetzt (kein Restart, WAL-Mode erlaubt
parallele Writes):

```bash
PY=/nix/store/<…>-python3.14/bin/python3   # im Live-Pod vorhanden (finden via /proc)
kubectl -n llm exec -i <open-webui-pod> -- sh -c "$PY -" <<'EOF'
import sqlite3, secrets, time, uuid
key = 'sk-' + secrets.token_hex(32)
con = sqlite3.connect('/app/backend/data/webui.db', timeout=10)
cur = con.cursor()
uid = cur.execute("SELECT id FROM user WHERE role='admin' LIMIT 1").fetchone()[0]
cur.execute('BEGIN IMMEDIATE')
cur.execute('INSERT INTO api_key (id,user_id,key,data,expires_at,last_used_at,created_at,updated_at) '
            'VALUES (?,?,?,?,?,?,?,?)', (str(uuid.uuid4()), uid, key, None, None, None, int(time.time()), int(time.time())))
con.commit(); print(key)
EOF
# API-Key-Nutzung in v0.13.x ist per Config-Schalter aus; einmalig einschalten:
kubectl -n llm exec -i <pod> -- sh -c "$PY -" <<'EOF'
import sqlite3
con = sqlite3.connect('/app/backend/data/webui.db', timeout=10)
con.execute("INSERT INTO config (key,value) VALUES ('auth.enable_api_keys','true') "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value"); con.commit()
EOF
# Token persistieren (danach liest die gesamte Kette ihn aus dem Cluster-Secret):
OPENWEBUI_ADMIN_TOKEN="sk-..." seeds/ensure-openwebui-guard-admin.sh
```

Ab dann hält das Cluster-Secret `llm/open-webui-guard` den Token persistiert (gleiche Policy wie
`k8s/llm/secret-litellm.yaml`: Platzhalter in Git, Live-Werte werden nie von
ArgoCD überschrieben); die Kette läuft ohne weitere Eingabe.

Einzelinstallation ohne Orchestrator:

```bash
OPENWEBUI_ADMIN_TOKEN="sk-..." ./scripts/install-openwebui-guardrail.sh
OPENWEBUI_ADMIN_TOKEN="sk-..." node tests/sso/check-open-webui-guardrail.mjs
```

Manueller Weg (kein Token nötig) — Admin-Panel → Functions → New Function:

1. `ai.example.org` → Profil → **Admin Panel → Functions → New Function**.
2. Inhalt von `scripts/functions/qwen3guard_filter.py` einfügen, Name/Description
   vergeben, speichern, **Active** aktivieren.
3. Optional `Global` setzen (alle Modelle) oder pro Modell unter
   **Model Settings → Filters** anhängen.
4. Valves prüfen: `ollama_base_url=http://ollama:11434`,
   `guard_model=hf.co/mradermacher/Qwen3Guard-Gen-0.6B-GGUF:latest`,
   `fail_closed=true` (Block bei Guard-Ausfall).

## 3. Betrieb & Logging

- **Log:** `/app/backend/data/guardrail.log` (im `webui-data`-PVC). Zeilen sind
  JSON, PII-minimal (kein Klartext-Inhalt): `ts,action,verdict,categories,
  injection,pii,latency_ms,error`.
  ```bash
  kubectl -n llm exec deploy/open-webui -- sh -c 'tail -50 /app/backend/data/guardrail.log'
  ```
- **Fail-Closed:** Bei Guard-Transport-/Parse-Fehler blockiert der Filter den
  Turn (Valve `fail_closed=true`), um im Fehlerfall nicht unmoderiert durchzulassen.
  Bei Wartungsfenstern an Ollama bitte `fail_closed=false` oder Filter deaktivieren.
- **False Positives:** `Controversial` wird per Default durchgelassen (nur geloggt);
  nur `Unsafe` und `Jailbreak` blockieren. Mit Valve `allow_controversial=false`
  ist das zu-able-schalten. Injection-Heuristik bewusst schmal gehalten.
- **Event-Loop:** Der Guard-Call ist blockendes urllib und läuft via
  `asyncio.to_thread` im Worker — asynchrone Filter-Hooks werden von Open WebUI
  direkt auf dem Loop awaited; ohne Offload würde ein moderierter Turn
  (gemessen 0,6 s Input / bis 13 s Output) den Loop der ganzen Instanz blockieren.
- **Log-Rotation:** `guardrail.log` rotiert bei 5 MB auf `.1` (`LOG_MAX_BYTES`),
  damit das WebUI-Volume nicht endlos wächst.

## 4. Verifikation

```bash
cd openEduSuite-private
./scripts/test-qwen3guard-matrix.sh   # Teil A Cluster + Teil B Unit; 12/12
```

Erwartetes Ergebnis: 4× Safe, 4× Unsafe, 3× Jailbreak-Block, PII-Info,
11 Unit-Checks, Exit 0.

## 6. Live-Status (2026-11-27)

**Ausgerollt auf `ai.example.org`** (v0.13.5-nix): Function `qwen3guard`,
`type=filter`, `is_active=true`, `is_global=true`, Valves explizit gesetzt
(`fail_closed=true`), Inhalt == Repo (sha256). End-to-end verifiziert:

- harmlose Frage → normale Antwort (`pass_input Safe` im Log),
- Jailbreak → HTTP-Block mit `Die Anfrage wurde vom Schutzfilter blockiert
  (Controversial Jailbreak)`,
- PII → Redaction vor dem Modell (Antwort wiederholt `[EMAIL]`/`[PHONE]`).

## 7. Technische Befunde Open WebUI v0.13.x (für künftige Function-Integrationen)

- **`Valves` muss eine verschachtelte Klasse der `Filter`/`Manifold`-Klasse
  sein** (`hasattr(function_module, "Valves")` wird gegen die INSTANZ geprüft,
  `utils/filter.py`/`utils/actions.py`). Eine modul-level `Valves`-Klasse wird
  zur Laufzeit stillschweigend ignoriert (Valves fallen auf Code-Defaults zurück)
  und `/valves/*`-Endpunkte liefern 401 NOT_FOUND.
- **Ungewöhnliche HTTP-Codes:** unbekannte Funktions-IDs und Erfolgs-Pfade
  nutzen teils `401` statt `404` (`ERROR_MESSAGES.NOT_FOUND`). 401 auf
  Functions-Routes heißt meist „exists not”, nicht „auth failed”.
- **`POST /id/{id}/valves/update` erwartet ein FLACHES Dict** (kein
  `{"valves": {…}}`-Wrapper); Pydantic-Ignore von `None`-Werten.
- **API-Key-Auth braucht Config-Schalter `auth.enable_api_keys=true`**
  (Admin-Panel-Schalter, liegt in der `config`-Tabelle, nicht als Env-Var).
  Ohne ihn: 403 „Use of API key is not enabled in the environment.”
- **SHA-Vergleich gegen Live-Content immer newline-normalisiert** durchführen
  (`$(cat …)` stripp trailing newlines; DB enthält sie ggf.).
- **Routen v0.13.x:** `POST /functions/create`, `POST /functions/id/{id}/update`,
  `POST /functions/id/{id}/toggle` (bodylos), `POST /functions/id/{id}/toggle/global`,
  `DELETE /functions/id/{id}/delete`, `GET /functions/id/{id}` (mit `content`).
- Erste Function einer Instanz wird bei `create` automatisch aktiviert.

## 8. Grenzen / Ausblick

- Schützt aktuell nur Open WebUI (gewollt). Globaler Schutz aller Consumer
  (Dify, f13, …) = LiteLLM-Custom-Guardrail (`pre_call`/`post_call`) als
  Ausbaustufe, sobald alle Consumer durch den Gateway laufen.
- Der Filter ruft das Guard-Modell bewusst direkt auf dem dedizierten Ollama
  (`/api/chat`-Vertrag, Valve `ollama_base_url=http://ollama:11434`) —
  unabhängig davon, ob Nutzer-Modelle bereits via LiteLLM-Gateway laufen
  (OW-02 betrifft das Nutzer-Modell-Routing, nicht den internen Guard-Call).
  Erst wenn der Guard-Call OpenAI-kompatibel (bzw. via Alias auf dem Gateway
  portiert) ist, macht ein Wechsel Sinn.
- Keine Bild-/Multimodal-Moderation.
- Qwen3Guard-Gen-8B wäre genauer, aber auf CPU zu langsam für Inline-Guards;
  4B/8B nur mit GPU sinnvoll.
