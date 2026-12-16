<!--
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
SPDX-License-Identifier: Apache-2.0
-->

# Architekturübersicht — Graphiti für Hochschulen (Gruppen- + User-KBs)

> Kompakte Sicht auf Datenfluss, Komponenten und Mandantentrennung.
> Vertiefungen: [`README.md`](README.md) (Konzept), [`user-kbs.md`](user-kbs.md)
> (User-KB-Spezifikation).

## 1. Komponenten

```
┌────────────────────────────────────────────────────────────────────┐
│  Keycloak (Realm)                                                 │
│   • Gruppen: kb-<slug>-{viewers,editors,curators}                │
│   • User-Regel: kb_user_<sub> (implizit)                         │
│   • Token-Exchange FGAP v1 (realm-management)                    │
└──────────────┬───────────────────────────────────────────────────┘
               │ KC-Token (Bearer)
┌──────────────▼───────────────────────────────────────────────────┐
│  MCP-Gateway (gateway.py)                                       │
│   • Introspect Token → sub + Gruppen-Claims                     │
│   • allowed_group_ids(): Registry-Allowlist ∩ Token-Gruppen     │
│     + User-Regel kb_user_<sub>                                  │
│   • Default-Deny, Audit-JSON je tools/call → Loki                │
└──────────────┬───────────────────────────────────────────────────┘
               │ gescopetes MCP-Credential (eine/mehrere group_ids)
┌──────────────▼───────────────────────────────────────────────────┐
│  Graphiti-MCP (:8100)                                           │
│   • Gruppen-KBs  ──► FalkorDB 1 (geteilt: kb_*)                 │
│   • User-KBs     ──► FalkorDB 2 (isoliert: kb_user_*)           │
│   • eine group_id = ein Graph                                   │
└──────────────┬───────────────────────────────────────────────────┘
               │ Episoden app-only, bi-temporal, Hybrid-Suche
┌──────────────▼───────────────────────────────────────────────────┐
│  Registry (ConfigMap P0 → FastAPI/CNPG P1)                      │
│   • knowledge_bases[]  (Slug→group_id, layer, access_model,     │
│     model_pin, retention, shard)                                │
│   • user_kbs-Regel (Präfix, Quote, Modell-Pin, Retention)       │
│   • Quelle für scopes.json (nie von Hand)                       │
└───────────────────────────────────────────────────────────────────┘
```

## 2. Schreibe- und Lese-Pfade

| Wer | Tool | group_id | Erlaubnis |
|---|---|---|---|
| Portal-Nutzer / Agent | `add_memory` (curated) | `kb_<slug>` | Mitglied `...-editors` |
| Agent (im Auftrag) | `add_memory` | `kb_user_<sub>` | `sub` == Inhaber, `owner`-Label |
| Recherche | `search_nodes`/`search_facts` | `kb_<slug>` od. `kb_user_<sub>` | Viewer / Inhaber |
| Kurator | Freigabe, Schema, Delegation | `kb_<slug>` | `...-curators` (Mensch) |
| Export/Auskunft | `snapshot.py --group …` | beliebig | Registry-zulässig; User nur Inhaber |

## 3. Mandantentrennung & Sicherheit

1. **Default-Deny:** Leere Allowlist ⇢ `access_denied`. Jeder erlaubte Scope
   kommt aus Token+Registry, nie aus dem Request.
2. **One rule for user KBs:** `kb_user_<sub>` ist genau dann erlaubt, wenn das
   `sub` im Token dem Gruppensuffix entspricht — keine Nutzerdatenbank nötig.
3. **L4/User-Isolation:** eigene FalkorDB (Deployment+PVC+NetPol), Löschung per
   `GRAPH.DELETE`, Export vor Löschung (DSGVO).
4. **Audit:** Principal je `tools/call`; `owner`-Label auf Agenten-Jobs;
   keine PII in Graph-Namen (`sub` statt Klarname).
5. **Agenten ≤ Editor:** keine Curator-Rechte für Token; keine Passwörter im
   LLM-Layer (Token-Exchange statt Credential-Weitergabe).

## 4. Namens- & Datenfluss-Regeln

- Registry-Slug mit Hyphen (`fb12-mathematik-informatik`),
  `group_id = kb_` + slug (`-`→`_`) — **explizit in der Registry**,
  nie ableitend befolgt.
- Hyphén in `group_id` verboten (FalkorDB/RediSearch zerbricht still) → **Unterstriche** (`kb_<slug>`).
- Erste Episode erzeugt die Gruppe implizit (kein Provisionierungsschritt).
- Revisionen: pro Gruppe deterministischer JSONL-Export (sha256=ID) nach MinIO;
  Bi-temporalität im Live-Graph; PR-Review nur für kuratierte `kb_*`.
