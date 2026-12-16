<!--
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
SPDX-License-Identifier: Apache-2.0
-->

# Graphiti für Hochschulen — erweitertes Konzept: Gruppen-Wissensbasen & persönliche KBs

> **Status:** erweitertes Konzept (Entwurf, 2026-12-16). Baut auf der
> produktiven openEduSuite-Technik auf und führt sie zu einem hochschulweiten
> Betriebsmodell weiter: **eine** Graphiti/FalkorDB-Instanz, **viele logische
> Wissensbasen** — getrennt durch `group_id` (Gruppen-KBs) und ergänzt um
> **persönliche KBs pro Nutzer** (User-KBs).
>
> Bestandsdokumente (Technik, teils produktiv) liegen im **openedusuite-Ops-Repo**
> (`docs/` auf `hrz--kubernetes--openedusuite` main):
> `knowledge-bases.md`, `kb-taxonomie-berechtigung.md`, `kb-hochschulweit.md`,
> `graphiti-per-user-pi-unkernel.md`, `mcp-auth-architecture.md`,
> `kb-app-integration.md`. Dieses Verzeichnis ist die **konsolidierte, nach außen
> gerichtete** Sicht darauf (Portal-Repo `openEduSuite-public`).

<p align="center">
  <img src="hero.svg" alt="Graphiti für Hochschulen — eine Instanz, viele getrennte Graphen (Gruppen-KBs kb_&lt;slug&gt; geteilt, User-KBs kb_user_&lt;sub&gt; isoliert)" width="100%" style="max-width: 900px">
</p>

---

## 0. Kurzfassung

Graphiti ist bereits mehrfähig pro Gruppe: Jede `group_id` ist auf FalkorDB ein
**eigener Graph**, isoliert vom Rest. openEduSuite nutzt das heute für
**kollaborative Wissensbasen** (`kb_<slug>`, Rollen viewer/editor/curator),
abgesichert durch Keycloak-Gruppen + MCP-Gateway mit Token-Exchange
(Default-Deny). Dieses Konzept erweitert das Modell um zwei Dinge:

1. **Vollständiges Gruppenmodell** für Universitätsbetrieb (L0–L5, Lifecycle,
   Ableitung aus LDAP/Kurskatalog, Revisionen, Retention).
2. **Persönliche KBs pro Nutzer (User-KBs)**: ein abgegrenzter, personen-scharfer
   Namensraum `kb_user_<sub>` (privater Graph), der **nicht** mit den
   kollaborativen `kb_*`-Gruppen vermischt wird und DSGVO-Anforderungen
   (Auskunft, Löschung, Export) auf Graph-Ebene erfüllt.

**Kernentscheidungen:**

| Frage | Entscheidung |
|---|---|
| Skalierung | Eine Instanz (FalkorDB + Graphiti-MCP), tausende Gruppen; keine Instanz pro Nutzer |
| Kollaborativ vs. privat | Beides, aber getrennte Namensräume: `kb_<slug>` (geteilt) und `kb_user_<sub>` (privat, nur Inhaber) |
| Zugriff | Keycloak ist einzige Quelle; MCP-Gateway mappt Token-Gruppen → erlaubte `group_id`s (Default-Deny) |
| Namensregel | Registry-Slug mit Hyphen, `group_id` mit Unterstrichen (`kb_` + slug, `-`→`_`), da FalkorDB/RediSearch Hyphen nicht in Gruppenterms parst |
| Revisionen | Append-only-Episoden (bi-temporal) + content-addressed Export nach MinIO (`sha256`); PR-Review auf Export für kuratierte KBs |
| PII | L4/User-KBs auf eigener FalkorDB (oder striktem NetworkPolicy-Scope), Löschung = `GRAPH.DELETE`, Exportpflicht |

---

## 1. Warum Graphiti — und warum ein Gruppenmodell

Graphiti (Zep) liefert als **episodic knowledge graph** genau die drei
Grundfunktionen, die eine Hochschul-Wissensbasis für Agenten braucht:

- **Append-only Episoden** mit bi-temporalen Kanten (`valid_at`/`invalid_at`):
  Fakten werden invalidiert, nie gelöscht → Blame, Rollback, Zeitreise.
- **Eingebaute Extraktion** aus natürlicher Sprache: `add_memory` liefert
  entitätsbasierte Fakten im LLM-Schritt (grounded auf Ontologie via
  `custom_extraction_instructions`).
- **Hybrid-Suche** (Vektor + Volltext + Graph-Traversal, RRF).

Aber: Graphiti hat **kein** eigenes Autorisierungsmodell. Der Referenzserver
spricht nur Basic Auth. **Mandantentrennung gibt es durch getrennte
`group_id`s** — und genau dort setzt das Konzept an: Die Frage ist nie „kann
Graphiti pro Nutzer?", sondern „**welcher `group_id`-Namensraum gehört zu
welchem Zweck, und wer darf in ihn schreiben/lesen?**". Antwort: die
**Registry** entscheidet (nie die Graph-Engine).

### Prinzipien

1. **Eine physische Instanz, viele logische KBs.** FalkorDB skaliert für
   10³–10⁵ Gruppen mit 10⁵–10⁶ Knoten. Pro-Fachbereichs- oder Pro-Nutzer-
   Instanzen multiplizieren den Betriebsaufwand, ohne Isolation zu liefern,
   die Gruppen + RBAC nicht schon bieten (Ausnahme: personenbezogene Daten,
   siehe §6).
2. **Registry entscheidet über Sichtbarkeit.** Zugriff auf eine `group_id`
   ergibt sich ausschließlich aus der Registry (`access_model`) + den
   Keycloak-Gruppen des Nutzers. Kein Client wählt je eine Gruppe frei.
3. **Gruppe wird vom ersten Schreiben implizit erzeugt.** Es gibt keinen
   separaten Provisionierungsschritt; die Registry ist die Instanz der Wahrheit
   über die *Bedeutung* einer Gruppe.
4. **Agenten ≤ Editor.** Kein Agenten-Token erhält je Curator- oder Admin-
   Rechte; keine Nutzer-Passwörter im LLM-Layer.

---

## 2. Gruppenmodell: der Namensraum

### 2.1 Zwei getrennte Namensräume

| Namensraum | Muster | Zweck | Sichtbarkeit |
|---|---|---|---|
| **Gruppen-KBs** | `kb_<slug>` | kollaboratives Fach-/Domänenwissen (Fachbereich, Institut, Kurs, Projekt, Verwaltung) | laut Registry; Mitglieder von `kb-<slug>-{viewers,editors,curators}` |
| **User-KBs** | `kb_user_<sub>` | persönliche Notizen, Agenten-Erinnerungen, private Sammlungen | **nur Inhaber** (Principal = `sub`); optional delegierbar an keinen anderen |

Der Unterstrich-Namensraum ergibt sich aus der Namensregel: Registry-Slug
`fb12-mathematik-informatik` → `group_id = kb_fb12_mathematik_informatik`
(`-`→`_`). Diese Ableitung ist **verbindlich implementiert** und darf von
Konsumenten nicht selbst erfunden werden (Registry-Feld `group_id`).

> **Warum niemals Hyphen in `group_id`:** FalkorDBs RediSearch-Index
> interpretiert `-` als Negations-Operator im Gruppenterm. Ein
> `group_id` mit Hyphen bricht die Queue-Verarbeitung **still**
> (kein Fehler, aber keine Extraktion). Deshalb: Hyphen nur im Registry-Slug,
> Unterstriche in der `group_id`.

### 2.2 Der Elementar-Baum der Gruppen

| `group_id` | Typ | Inhalt | Lebenszyklus |
|---|---|---|---|
| `kb_marburg_baseline` | L0 | Uni-Grundwissen (Profil, Org-Knoten, Verfahren), Realm-Default | dauerhaft, zentral kuratiert, **nicht löschbar** |
| `kb_<faecher>` | L1 | Domänenwissen aus Org-Baum/LDAP | dauerhaft, Domänen-Verantwortung |
| `kb_<oe>` | L2 | Organisationseinheit (Institut) | an OE gebunden |
| `kb_kurs_<semesterid>_<kursnr>` | L3 | kurs-/veranstaltungsspezifisch | temporär → Semesterende Archiv |
| `kb_user_<sub>` | L4/user | privater Graph des Kontos | mit Konto; Export + Löschung nach DSGVO |
| `kb_projekt_<slug>` | L5 | Kollaborationsbasis, auch institutionsextern | an Projektlaufzeit |

Namensregeln für die abgeleiteten Gruppen:

- **L1/L2**: Stub entsteht aus dem LDAP-Org-Pfad (z. B. `fb12`, `hrz`,
  `verwaltung`): `kb_<pfadsegment>_<thema>`.
- **L3**: `kb_kurs_<SS/WS><JJ>_<kursnr>` (Quelle: Kurskatalog ILIAS/SOPOS).
- **L4/user**: `kb_user_<kc-sub>`. Der `sub` ist UUID-artig — es ist kein
  Klarname im Namensraum (keine PII in Graph-Namen).
- **L5**: `kb_projekt_<slug>`; Mitgliederliste im Registry-Eintrag
  (`access_model: selbst-service`).

---

## 3. Die Registry — Instanz der Wahrheit

### 3.1 Eintrag (Schema)

```yaml
knowledge_bases:
  - slug: fb12-mathematik-informatik        # lesbar, mit Hyphen erlaubt
    title_i18n: { de: …, en: … }
    layer: L1                               # L0..L5
    access_model: org-tree                  # org-tree | kurskatalog | selbst-service | realm-default
    sync_source: fb12                       # Org-Pfad / Kursquelle / leer
    owner_group: kb-fb12-mathematik-informatik-editors
    viewers_group: kb-fb12-mathematik-informatik-viewers
    editors_group: kb-fb12-mathematik-informatik-editors
    curators_group: kb-fb12-mathematik-informatik-curators
    group_id: kb_fb12_mathematik_informatik # NICHT ableitbar, explizit
    model_pin: { extraction: qwen3-next-80b, prompt_version: 1 }
    embedding_model: bge-m3                 # Leer ⇢ Default aus Instanz
    retention: hot-until-course-end, then archive
    shard: default                          # für spätere physische Trennung
    status: active | planned-migration | archived
    doc_uri: https://docmaker.ai/suite/<slug>   # stabiler tief verlinkbarer Anker
    current_revision: { tag: '', asset_url: '', sha256: '' }
```

Für **User-KBs** ist die Registry **nicht** die Aufzählung aller Konten
(tausende Einträge wären eine Nutzerdatenbank), sondern eine **Regel**:

```yaml
# Registry-Regel (ein Eintrag, keine Nutzer-Enumeration):
user_kbs:
  enabled: true
  group_id_prefix: kb_user_
  access_model: selbst-service         # Inhaber-Scope, Default-Deny nach außen
  quota: { episodes: 10000, nodes: 5000 }
  model_pin: { extraction: qwen3-next-80b, prompt_version: 1 }   # fest gepinnt
  embedding_model: bge-m3
  retention: with-account               # Löschung mit Konto (+ Exportpflicht)
  shard: users                          # eigene FalkorDB / eigener Scope
```

### 3.2 Betriebsform

- **P0 (heute):** Registry als ConfigMap `kb-registry` (Namespace
  `openedusuite`, Data-Key `registry.yaml`); Validator in `tests/kb` erzwingt
  `layer` ∈ L0..L5 und `access_model` ∈ Enum.
- **P1:** kleiner FastAPI-/CNPG-Service als Registry (CRUD, Validierung,
  Revisions-Zeiger), aus dem `scopes.json` für das Gateway **generiert** wird
  (`scripts/kb/kb-access.sh scopes --registry …`) — nie von Hand gepflegt.

---

## 4. Gruppen-KBs: Rollen, Zugriff, Ableitung

### 4.1 Rollen (Keycloak-Gruppen pro KB)

| Rolle | KC-Gruppe | Rechte |
|---|---|---|
| lesend | `kb-<slug>-viewers` | Suchen, Manifest-Eintrag, Revisionsexporte abrufen |
| schreibend | `kb-<slug>-editors` | Episoden schreiben (**Agenten immer nur hier**) |
| kuratierend | `kb-<slug>-curators` | Freigabe `active`, Typ-/Schema-Pflege, Delegation (nur viewer/editor derselben KB) |

Agenten-Token erhalten **nie** Curator. Curator-Aktionen bleiben
Mensch-Aufgaben (MCP-Tool-Oberfläche spiegelt das).

### 4.2 Zugriffsquellen (`access_model`)

| Schicht | Viewer-Herkunft | Quelle |
|---|---|---|
| L0 | Realm-Default (jeder Login) | realm-default |
| L1/L2 | Org-Baum-Zugehörigkeit | ldap-org-unit (ldap-proxy) |
| L3 | Kursliste (Eingeschriebene/Lehrende getrennt) | kurskatalog (ILIAS/SOPOS) |
| L5 | Mitgliederliste im Registry-Eintrag | selbst-service / Projektleitung |

**Prinzip „Quelle vor Liste“:** Wo LDAP/Kurskatalog die Mitgliedschaft liefert,
wird nichts manuell gepflegt (sonst Drift). Sync-Skripte sind idempotent.

### 4.3 Durchsetzung am MCP-Gateway

Das bestehende MCP-Gateway setzt das Default-Deny-Modell um (produktiv seit
2026-12):

```
Nutzer ─Bearer KC-Token─> MCP-Gateway
                            │ 1. Introspect Token (KC)
                            │ 2. allowed_group_ids(token, scopes):
                            │      Schnittmenge KC-Gruppen × Registry-Allowlist
                            │ 3. Token-Exchange (FGAP v1) → gescopetes MCP-Credential
                            ▼
                        Graphiti-MCP (:8100)
                            └─ liest/nur schreibt erlaubte group_id(s)
```

Zwei Erweiterungshinweise aus der Praxis (R16-OW-KB-PIPE):

1. **Scope-Injektion, nicht nur -Enforcement.** Das Gateway muss die erlaubten
   `group_id`s nicht nur prüfen, sondern in den Request-Body des Lese-Tools
   einspeisen. Reines Default-Deny ohne Injektion führt zu „0 Fakten“-Antworten,
   sobald ein Client (z. B. Open WebUI-Pipe) `group_ids: []` per Vertrag mitschickt.
2. **Audit-Log je `tools/call`:** Timestamp, Principal (`sub`), Tool, erlaubter
   Group-Scope → Loki. Für User-KBs ist das der Nachweis „Zugriff nur durch
   Inhaber“.

---

## 5. User-KBs (persönliche Wissensbasen) — die Erweiterung

### 5.1 Warum überhaupt pro Nutzer?

Das Wissensbasis-Modell ist intentional kollaborativ — aber drei Anwendungsfälle
brauchen einen personenscharfen Raum:

| Anwendungsfall | Braucht | Status |
|---|---|---|
| Geteiltes Fachwissen | Gruppen-Scope | gebaut |
| **Persönliche Notizen / Agenten-Erinnerungen / Lesezeichen** | Personen-Scope | **neu (Konzept)** |
| Audit „wer hat was gefragt“ | Principal im Log | gebaut |

### 5.2 Mechanik

Pro Nutzer existiert **kein Deployment** und **kein manueller Registry-Eintrag** —
die Gruppe `kb_user_<sub>` entsteht implizit beim ersten Schreiben (wie jede
Graphiti-Gruppe). Der Weg zum privaten Graphen:

1. **Principal aus dem Token:** Das Gateway leitet `sub` aus dem KC-Token ab
   (kein Trust in Client-Felder).
2. **Allowlist-Regel:** `allowed_group_ids` erlaubt `kb_user_<sub>` **nur**
   wenn `sub` im Token == `sub` im Gruppennamen. Diese eine Regel ersetzt
   sämtliche Registry-Einträge.
3. **Issuance:** Der Token-Exchange mint das MCP-Credential mit genau dieser
   einen `group_id` → selbst ein Fehler im Upstream könnte keine fremde
   User-KB öffnen (Default-Deny nach außen unverändert).
4. **Agenten im Auftrag des Nutzers:** `pi_unkernel`/Agenten-Jobs tragen als
   Erstes ein `owner: <sub>`-Label (Jobs ohne Principal sind nicht auditierbar),
   dann erhalten sie per Facade-Exchange dieselbe gescopte `group_id`.

### 5.3 Abgrenzungen (was User-KBs **nicht** sind)

- **Kein Zugriff für andere Nutzer**, auch nicht für Curatoren/Admins einer
  Gruppen-KB — Delegation an Dritte ist explizit ausgeschlossen (V1).
- **Nicht gemischt** mit kollaborativen Gruppen: Ein Agent, der eine Gruppen-KB
  und die eigene User-KB schreibt, braucht **zwei** gescopte Calls — die
  `group_id`s bleiben disjunkt. Verhindert Kreuzkontamination und macht das
  Audit pro Call eindeutig.
- **Kein LLM-Training auf privaten Daten:** User-KB-Inhalte fließen nicht in
  Shared-Episoden, Exports oder Veröffentlichungen.

### 5.4 Data-Lifecycle (DSGVO)

| Pflicht | Umsetzung |
|---|---|
| Auskunft | `scripts/kb/snapshot.py --group kb_user_<sub>` → JSONL-Export (maschinenlesbar) |
| Löschung | `GRAPH.DELETE kb_user_<sub>` auf der User-FalkorDB; PVC-Ziel: keine physischen Kopien |
| Export bei Kontoschluss | Snapshot vor Löschung → S3, Aufbewahrung nach Frist |
| Isolation | User-KBs auf eigener FalkorDB (Namespace `kb`, Deployment+PVC, NetworkPolicy nur Gateway) — DSGVO-Blast-Radius getrennt von kuratiertem Inhalt |

---

## 6. Trennung personenbezogener Daten (L4/User-KBs)

Eine gemeinsame FalkorDB ist für Gruppen-KBs die richtige Skalierung. Für
**personenbezogene Graphen** gilt eine striktere Regel:

- **Eigene FalkorDB** (gleicher Namespace, eigenes Deployment+PVC) **oder**
  eigener `shard` mit NetworkPolicy, die nur das MCP-Gateway erreicht.
- Begründung: private Graphen dürfen nicht denselben Blast-Radius wie
  kuratierte Inhalte teilen. Ein Backup-/RESTORE-/Upgrade-Fehler auf der
  geteilten Instanz darf keine privaten Daten kompromittieren.
- **Löschung = Graph löschen**, keine Kreuzkontamination, kein TTL-Trick.

---

## 7. Revisionen, Snapshots, Review

Unverändert aus dem Bestand, hier nur die Einordnung ins Gruppenmodell:

1. **Runtime:** Episoden append-only; Kanten werden invalidiert (bi-temporal) →
   Blame & Rollback im Live-Graph.
2. **Revisionen:** `scripts/kb/snapshot.py` exportiert pro Gruppe deterministisch
   (JSONL: Episode/Entity/Edge, sortiert, gzip mtime=0), adressiert per
   `sha256`, legt ab nach `kb-revisions/<kb>/<utc>-<sha>.jsonl.gz` in MinIO,
   pflegt `_current.json`. **Eine Gruppe = ein Snapshot-Artefakt.**
3. **Review (kuratierte KBs):** Änderungen als Forgejo-**PR auf dem Export**;
   ein Reconcile-Job übernimmt nach Curator-Freigabe. Für User-KBs entfällt
   dieser Schritt (Inhaber schreibt direkt; Revisionen bleiben als
   Lösch-/Wiederherstellungs-Baseline).

---

## 8. Lebenszyklus & Retention

| Schicht | Bei Ereignis | Aktion |
|---|---|---|
| L3 (Kurse) | Semesterende | Revision nach S3-Archiv (`retention`), Live-Gruppe löschen |
| L4/User | Kontolöschung | Export (Auskunft) → S3, dann `GRAPH.DELETE` |
| L1/L2 | OE fusioniert/umbenannt | Umbenennen via Registry (neue `group_id`, Alt-Graph archiviert), Canonical-Name = Org-Baum |
| L5 | Projektende | Archivierung + optional RDF/JSON-LD-Publikation |

---

## 9. Betrieb & Skalierung

- **Eine FalkorDB** für alle `kb_*`: tausende Gruppen, 10⁵–10⁶ Knoten.
  Gruppen-Dumps (`GRAPH.DUMP` je Gruppe) + PVC-Snapshots als Backup.
- **User-KBs auf eigener FalkorDB** — dieselbe Backup-Logik, aber getrennt.
- **Monitoring:** Prometheus (FalkorDB/MCP), Loki-Alarme bei
  Schreibraten-Anomalien (Prompt-Injection-Erkennung), täglicher Snapshot.
- **Cache/Verteilung:** Bei sehr großen Mandanten später `shard`-Routing
  (Registry-Feld vorhanden); Weaviate-Multi-Tenant als Vektor-Backend hinter
  derselben Registry bleibt Option, wenn das Volumen es verlangt.

---

## 10. Umsetzungsphasen

| Phase | Inhalt | Aufwand |
|---|---|---|
| **P0** (produktiv) | Namensregel `kb_`; Registry-ConfigMap; `snapshot.py`; Baseline+L1-Seeds; MCP-Gateway Default-Deny | ✓ erledigt |
| **P0+** | Gateway **Scope-Injektion** (R16 fix); `owner`-Label auf pi_unkernel-Jobs | Tage |
| **P1** | FastAPI-Registry; `kb-access.sh sync-access` (LDAP/Kurskatalog → KC-Gruppen); Portal-App „Wissen“ | Wochen |
| **P1.5** | **User-KB-Rahmen**: `user_kbs`-Regel in Registry, `kb_user_<sub>`-Allowlist, eigene FalkorDB, snapshot-basierter Export | ~1 Woche |
| **P2** | Agent-Facade Exchange → gescopte User-KB für pi_unkernel; Curator-PR-Reconciler; Retention-Jobs | Wochen |
| **P3** | RDF/JSON-LD + DOI-Publikation; institutionsexterne L5-Sharing-Revisionen; Weaviate bei Bedarf | — |

---

## 11. Offene Fragen

1. **Treiber für User-KBs?** Reine Agenten-Erinnerung (dann reicht
   `kb_user_<sub>` schreibend) oder persönliche Sammlungen mit Lese-UI
   (dann zusätzlich Lesepfad + Portal-Tile)?
2. **Dürfen Agenten überhaupt private KBs lesen?** Ein `pi_unkernel`-Job, der
   fremden Code ausführt, sollte die User-KB des Auftraggebers **nicht** sehen —
   eher subtraktiv scopen (nur wenn explizit gefordert).
3. **Lebensdauer von Job-Credentials:** pi_unkernel-Jobs laufen bis 900 s;
   Token-Exchange-Ergebnis muss das überstehen oder erneuerbar sein.
4. **Quoten:** Empfehlung `10k Episoden / 5k Knoten` je User-KB. Abweichung →
   Rollup in persönliche Sammel-KB (L5-as-personal) statt Größenwachstum.

---

## 12. Referenzen

- Technisches Design: openedusuite `docs/knowledge-bases.md` (Registry, Revisionen, Agent-Attach)
- Berechtigungen/Stufen: openedusuite `docs/kb-taxonomie-berechtigung.md`
- Hochschulweiter Betrieb: openedusuite `docs/kb-hochschulweit.md`
- Pro-Nutzer-Analyse: openedusuite `docs/graphiti-per-user-pi-unkernel.md`
- Auth-Modell: openedusuite `docs/mcp-auth-architecture.md`
- Katalog: openedusuite `docs/kb-wiki/kb-katalog.md`
- Laufende Verifikationen: Memory „SCG-007 fleet triage + gate semantics“, „KB
  design: Graphiti groups + registry“, „R16-OW-KB-PIPE“, „Graphiti-pro-User“
  (2026-12-15)
