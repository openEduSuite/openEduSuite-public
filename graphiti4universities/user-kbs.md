<!--
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
SPDX-License-Identifier: Apache-2.0
-->

# User-KBs — Spezifikation der persönlichen Graphiti-Wissensbasen

> **Status:** Spezifikationsentwurf (2026-12-16), Teil des erweiterten Konzepts
> [`README.md`](README.md). Definiert den personenscharfen Namensraum
> `kb_user_<sub>` bis auf Token-Ebene herunter. Kein Code/K8s-Manifest in
> diesem Dokument — nur Verträge, gegen die implementiert und getestet wird.

---

## 1. Zieldefinition

Eine **User-KB** ist der private, einem Keycloak-Konto (Identity = `sub`)
zugeordnete Graphiti-Graph. Sie existiert **optional** (erstes
`add_memory` erzeugt sie implizit), ist **niemals sichtbar** für andere Konten
und erfüllt Auskunfts-/Löschpflichten auf Graph-Ebene.

Nicht-Ziele (explizit ausgeschlossen):
- kein zweites Graphiti-Deployment pro Nutzer,
- kein Zugriff durch Instrumente/Kollegen/Cursoren,
- keine Vermischung mit kollaborativen `kb_*`-Gruppen,
- kein Training gemeinsamer Modelle auf privaten Inhalten.

---

## 2. Namenskonvention

```
group_id := "kb_user_" + <kc-sub>

Beispiel:  kb_user_1a2b3c4d-…-9e0f
```

- `sub` ist die Keycloak-Subject-ID (UUID-artig), **kein Klarname** — keine PII
  im Graph-Namen.
- Unterstriche statt Hyphen (FalkorDB/RediSearch-Namensregel, siehe
  [`README.md`](README.md) §2.1).
- Die Gruppe trägt zusätzlich im `@id` der OpenVEX-/VEX-Doku bzw. der Exporte
  ein Pseudonym; der Klarname erscheint ausschließlich im Audit-Log (Loki,
  RESTRICTED-Scope).

---

## 3. Allowlist-Regel (Gateway)

Das MCP-Gateway (`configmap-mcp-gateway.yaml`) erhält **eine** generische Regel
statt tausender Registry-Einträge:

```python
def allowed_group_ids(token, scopes):
    """User-KB-Regel: kb_user_<sub> genau dann, wenn sub==Token.sub."""
    allowed = set()
    sub = token_sub(token)                    # aus KC-Claims, nie Client-Feld
    memberships = token_groups(token)         # KC-Gruppen-Claims
    for group in memberships:
        if group == f"kb_user_{sub}":
            allowed.add(f"kb_user_{sub}")     # Inhaber-Scope
    # … plus Registry-Allowlist für Gruppen-KBs (default-deny) …
    return allowed
```

Verträge:
- **V-USER-1** Fehlt `sub` oder mismatcht der Gruppensuffix → leerer Allowlist-
  Scope → `access_denied` (kein Partial-Zugriff).
- **V-USER-2** Selbst bei doppelten Claims / Token-Replay bleibt der Scope auf
  `kb_user_<sub>` beschränkt — keine zweite `group_id` ableitbar.
- **V-USER-3** Überschneidung Gruppen-KB ∩ User-KB: zwei **getrennte** Calls,
  disjunkte `group_id`s; kein Call trägt beide.

---

## 4. Schreib-/Lesepfade

| Pfad | Tool | Gruppe | Audit |
|---|---|---|---|
| Persönliche Notizen | `add_memory` → `kb_user_<sub>` | Inhaber | `principal=sub` |
| Agenten-Erinnerung | `add_memory` (Agent im Auftrag, `owner`-Label) | Inhaber | `principal=sub`, `agent=<id>` |
| Abruf/Suche | `search_nodes`/`search_facts` → `kb_user_<sub>` | Inhaber | `principal=sub` |
| Auskunft/Export | `snapshot.py --group kb_user_<sub>` | Inhaber (direct call) | CLI-Audit |

**Kein** `add_memory` eines Agenten ohne `owner`-Label (V-USER-4): ein
unbeschrifteter Agenten-Token darf User-KBs weder lesen noch schreiben —
Default-Deny gilt auch gegen Agenten.

---

## 5. Daten-Lifecycle (DSGVO-Mindestverträge)

| Vertrag | Inhalt |
|---|---|
| **V-USER-5 Auskunft** | `snapshot.py --group kb_user_<sub> --out …` liefert JSONL (Episode/Entity/Edge, sortiert, gzip) ohne fremde Gruppenanteile; Exit 0 bei `SNAPSHOT LOCAL`/`PUBLISHED` |
| **V-USER-6 Löschung** | `GRAPH.DELETE kb_user_<sub>` auf der User-FalkorDB; danach Export-Copy im S3-Bucket `kb-user-exports/` (Aufbewahrung nach Frist), kein weiterer Zugriff |
| **V-USER-7 Keine Kreuzkontamination** | Ein Backup-/Restore-/Upgrade-Fehler auf der geteilten Instanz darf private Daten nicht kompromittieren → User-FalkorDB physisch getrennt (eigenes Deployment+PVC, NetworkPolicy: nur MCP-Gateway) |
| **V-USER-8 Keine Veröffentlichung** | User-KB-Exports erscheinen nie in `kb-revisions/<kb>` der Kuratierung, nie in RDF/JSON-LD-Publikationen |

---

## 6. Referenz-Implementierungen aus dem Bestand (wiederverwenden, nicht neu bauen)

| Baustein | Bestand |
|---|---|
| Token-Exchange + Default-Deny | `k8s/kb/configmap-mcp-gateway.yaml`, `gateway.py` (testbares Modul) |
| Scope-Generierung | `scripts/kb/kb-access.sh scopes --registry …` |
| Snapshot/Export | `scripts/kb/snapshot.py` (`--group` schon vorhanden, `--push` für S3) |
| Ontologie-Grounding | `scripts/kb/taxonomy-v1.yaml` + `custom_extraction_instructions` je Episode |
| Namensregel | in `seed_*.py` / `xwiki_ingest.py` / `plone_ingest.py` dokumentiert und erzwungen |
| Pro-Nutzer-Anbindung von `pi_unkernel` | `docs/graphiti-per-user-pi-unkernel.md` (Option B, Schritte 1–3) |

---

## 7. Abnahmekriterien (testbar)

1. Neues Konto (frischer `sub`) kann `add_memory` an `kb_user_<sub>` schreiben;
   Gruppe existiert danach in `GRAPH.LIST` unter `kb_user_<sub>`.
2. Zweites Konto erhält für dieselbe Gruppe `access_denied` (Default-Deny).
3. `snapshot.py --group kb_user_<sub>` liefert genau die eigenen Episoden +
   Entities + Edges, Exit 0.
4. `GRAPH.DELETE` danach → `GRAPH.LIST` ohne Gruppe, S3-Export vorhanden.
5. Ein Agenten-Job **ohne** `owner`-Label kann weder lesen noch schreiben.
6. Kein `group_id` enthält ein Hyphen (Namensregel über Registry-Validator).
