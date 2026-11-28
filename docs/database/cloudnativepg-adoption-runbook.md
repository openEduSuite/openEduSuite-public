<!--
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
SPDX-License-Identifier: Apache-2.0
-->
# Runbook: CNPG-Adoption der openEduSuite-Postgres-Backends

Migration der 7 eigenständigen PostgreSQL-Deployments im Namespace `openedusuite`
auf CloudNativePG (CNPG) — discourse, openproject, dify, indico, toss, bbb, greenlight.
OpenSpec: `openspec/changes/cnpg-adopt-postgres-backends/`.

## Zielarchitektur

- Neue ArgoCD-App `openedusuite-cnpg` (Pfad `k8s/openedusuite-cnpg/`), Label-Tracking +
  ServerSideApply, klon des `operaton-cnpg`-App-Musters. Verwaltet **nur** Cluster /
  ObjectStore / ScheduledBackup (plus Database-CRs für bbb).
- Operator + CRDs + RBAC + barman-cloud-Plugin bleiben clusterweit bei der App
  `operaton-cnpg` (`k8s/operaton/cnpg-operator`) — keine Duplikate.
- Pro DB: ein Cluster (instances: 1), eine ObjectStore-CR (`barmancloud.cnpg.io/v1`,
  `s3://k8up-backups-v2/cnpg/<db>/`, retention 30d, WAL gzip), ein ScheduledBackup
  (`0 30 1 * * *` — 6 Felder mit Sekunden!), Secret `<db>-db-creds` out-of-band.
- Consumer stellen auf die CNPG-`-rw`-Services um (`<db>-rw`).

## Bilder (Fleet-Registry `192.0.2.10:5002`)

| DB | Image | Stand |
|---|---|---|
| openproject, dify, toss, bbb, greenlight | `openedusuite-nix/postgresql:16.16-nix` | vorhanden |
| discourse | `openedusuite-nix/postgresql-pgvector:16.16-nix` | neu, 2026-11-27 gepusht |
| indico | `openedusuite-nix/postgresql-17:17.12-nix` | neu, 2026-11-27 gepusht |

Neue Derivationen: `nix/images/infra/cnpg-postgresql-pgvector.nix` (PG 16.16 + pgvector
0.8.7 via withPackages), `cnpg-postgresql-17.nix` (PG 17.12). Beide uid/gid 26, barman,
CNPG-tauglich. pgvector funktional getestet (CREATE EXTENSION vector, DISTANCE-Operator).

Warum 17 für Indico: Indico läuft live auf PG17; `pg_restore` verlangt Ziel ≥ Quell-Major.
Warum pgvector für Discourse: Discourse nutzt `vector` (+ pg_trgm, unaccent, hstore);
die Legacy-`discourse-postgres`-Derivation ist ein Deployment-Image (eigener Entrypoint,
uid 999) und CNPG-inkompatibel.

Push-Pfad (falls Bilder neu gebaut werden): nix build → gzip -dc → rsync auf
`user@192.0.2.10:/tmp/` → `docker run --rm --network host -v /tmp:/tmp
quay.io/skopeo/stable:latest copy --dest-tls-verify=false docker-archive:/tmp/<img>.tar
docker://127.0.0.1:5002/openedusuite-nix/<img>:<tag>`.

## Geheimnisse (out-of-band, nie in Git)

Pro DB `<db>-db-creds` (Muster `operaton-db-creds`, Kubernertes basic-auth):

```sh
kubectl create secret generic <db>-db-creds -n openedusuite \
  --from-literal=username=<app-user> --from-literal=password=<app-db-password>
```

Password = bestehendes App-DB-Passwort (damit Consumer-Credentials unverändert bleiben).

| DB | App-User | Passwort-Herkunft |
|---|---|---|
| discourse | discourse | Secret `discourse-db` → `postgres-password` |
| openproject | openproject | Secret `openproject-postgres` → `postgres-password` |
| dify | dify | configmap-dify.yaml (`DB_USERNAME`) |
| indico | indico | Secret `pg-password` / `pg-user` |
| toss | toss | `toss-secrets` (out-of-band, setup-toss-secrets.sh) |
| bbb | postgres (Superuser!) | `bbb-common` → `POSTGRES_PASSWORD` |
| greenlight | greenlight | `greenlight-postgres` → `postgres-password` |

**bbb-Sonderfall:** bbb-apps (hasura/graphql) verbinden als `postgres`-Superuser mit
`POSTGRES_PASSWORD` aus `bbb-common`. Deshalb im Cluster
`enableSuperuserAccess: true` + `superuserSecret: bbb-db-creds` (username=postgres,
password=POSTGRES_PASSWORD). Die DBs `bbb_graphql` + `hasura_app` erzeugt CNPG über
`Database`-CRs (Database-Owner `postgres`) — ersetzt den Legacy-Init-Container
`bbb-postgres-init` aus bbb-core.yaml. Der Restore der beiden DBs erfolgt getrennt
(`--role=postgres`).

## Fenster-Ablauf je DB (§4.9-Verfahren, engine-Downtime ~10–15 min)

Reihenfolge: **discourse → openproject → dify → indico → toss → bbb → greenlight**
(je DB eine eigene Task-Gruppe im OpenSpec-Change; alle Fenster einzeln).

0. **Auto-Sync der betroffenen App aus**
   (für Legacy-Stack: `openedusuite-db`, für CNPG: `openedusuite-cnpg`):
   `kubectl -n argocd ...` bzw.
   `kubectl patch -n argocd application <app> --type=merge -p '{"spec":{"syncPolicy":{"automated":null}}}'`
   (bei Bedarf auch `openedusuite`), sonst pruned `selfHeal`/`prune` Alt-Objekte mitten im Umzug.
   Legacy-Stack auf 0 skalieren:
   `kubectl -n openedusuite scale deploy <legacy-postgres> --replicas=0`

1. **Dump ziehen** (zählbare Baseline, custom-Format):
   ```sh
   # App-User via TCP (PGPASSWORD aus Secret):
   kubectl -n openedusuite exec deploy/<legacy-postgres> -- \
     bash -c 'export PGPASSWORD=...; pg_dump -Fc -U <user> -h 127.0.0.1 -d <db>' \
     > ~/backups/<db>-<ts>.dump
   # Superuser via Socket-Peer-Auth (falls nötig):
   kubectl -n openedusuite exec deploy/<legacy-postgres> -- \
     pg_dump -Fc -U postgres -d <db> > ~/backups/<db>-<ts>.dump
   ```
   Gegenprobe: `pg_restore -l < <dump> | grep -c '^[0-9]'` → Objektzahl notieren
   (Baseline). bbb: drei DBs (postgres leer, bbb_graphql, hasura_app) separat dumpen.

2. **Cluster entsteht leer** (Schritt 0 der Manifest-Phase, schon via ArgoCD-Sync):
   `kubectl -n openedusuite get cluster <db>-db` → `phase: Cluster in healthy state`,
   `<db>-db-1` Pod Ready. (Muss vor dem Fenster geschehen sein; Bestandteil Task 1.2–1.3.)

3. **Restore** vor App-Start (damit die App ihre Schema-/Liquibase-Schritte nicht
   überschreibt; bei discourse/openproject läuft vor App-Start nur der Restore):
   ```sh
   kubectl -n openedusuite exec -i <db>-db-1 -c postgres -- \
     pg_restore -Fc --no-owner --no-privileges --role=<owner> -U postgres -d <db> < <dump>
   ```
   Vorher Owner-Passwort deterministisch setzen:
   `kubectl -n openedusuite exec <db>-db-1 -c postgres -- psql -U postgres -c "ALTER ROLE <owner> PASSWORD '<app-db-password>'"`.
   bbb: `pg_restore … --role=postgres -d bbb_graphql` bzw. `-d hasura_app` (je eigenes Dump).

4. **Zähler vergleichen**: Tabellen/Objekte vs. Baseline; Stichproben-Tabellen je App
   (z. B. discourse `schema_migrations`, openproject `ar_internal_metadata`, indico
   `events`, toss `django_migrations`, bbb hasura-Tabellen). Ownership prüfen
   (`\dt+` → alle `<owner>`).

5. **Consumer auf `-rw`-Service umstellen** (ein Commit): Env/Config so ändern, dass
   `DB_HOST`/`DATABASE_URL`/`PGHOST`/`serverName` auf `<db>-rw` zeigt. Bei
   greenlight/toss steht `DATABASE_URL` in **out-of-band-Secrets**
   (`greenlight-secrets`, `toss-secrets`) → Secret per Patch-Fenster-Schritt anpassen
   (nie permanent in Git). App wieder hochskalieren; Auto-Sync wieder an.

6. **Verifikation** (jede DB):
   - App-Probe via Blackbox `module=http_alive` → `probe_success 1`.
   - Login als App-User über den `-rw`-Service (PGPASSWORD gegen Secret).
   - Backup-Kette: einmalig manuelles `Backup`-CR (`spec.pluginConfiguration.name`)
     → `completed`; S3-Pfad `cnpg/<db>/` enthält Basis-Backup + WAL.

7. **Legacy entfernen** (nach erfolgreicher Verifikation, eigener Schritt):
   Deployment `<legacy-postgres>`, Service, PVC, ggf. Init-ConfigMap (bbb-postgres-init)
   und `dump-s3`-Cron für die migrierte DB aus Git remove + ArgoCD-Sync (Prune).
   Vorher prüfen, dass nichts mehr darauf zeigt (`DATABASE_URL`, `PGHOST` usw.).

**Rollback je DB:** Dump `~/backups/<db>-<ts>.dump` zurück in das Legacy-Deployment
spielen, Consumer-Manifeste revertieren, `openedusuite-cnpg`-Cluster löschen lassen,
`openedusuite`-App-Auto-Sync wieder an. Alternative: Point-in-Time aus dem
Barman-Repository `cnpg/<db>/` (Retention 30 d).

## Zusammenfassende Verifikation (nach allen 7)

- `kubectl -n openedusuite get clusters.postgresql.cnpg.io` → 10 Cluster gesund
  (operaton-db, dependencytrack-db (anderer NS), litellm-db (anderer NS) + 7 neue).
- `kubectl -n openedusuite get backups.postgresql.cnpg.io` → Test-Backups `completed`.
- `scripts/backup-coverage.sh` (bzw. Stand in `k8s/backup/components.yaml`): alle 7 DBs
  auf `mechanism: cnpg-s3` — keine Lücken mehr (PITR überall, außer bewusst ohne Backup).
- `docs/gitops-matrix.md` + `GAPS.md` aktualisiert.
- Keine Legacy-`postgres`-Deployments/PVCs mehr im NS (ArgoCD-Sync, Prune).
- `openspec validate --all` grün; Change archiviert.

## Stolperfallen (aus operaton-Erfahrung + dieser Migration)

- `kubectl get backup` trifft die **k8up**-CRD → immer `backups.postgresql.cnpg.io`.
- CNPG-`Backup` braucht `spec.pluginConfiguration.name`, sonst `cannot be empty …`.
- **6-Feld-Cron** (`0 30 1 * * *`): 5-Feld (`30 1 * * *`) misparst als stündlich.
- `pkill -f port-forward` killt die eigene Shell — Bracket-Trick oder PID nutzen.
- Bild-URL auf **:5002** (CNPG-zot), nicht :5001 (Fleet-Mirror) — :5002 ist nur vom
  Cluster erreichbar (Node zot), nie aus dem Dev-Box-Fenster direkt.
- bbb: `postgres`-Superuser-Passwort wird von CNPG per `superuserSecret` gesetzt;
  NICHT zusätzlich als initdb-owner verwenden (Konflikt mit verwaltetem Superuser).
- Registry-Push nur über den Node-Pfad (skopeo-Container mit --network host auf
  worker-a); Docker-29-Manifestvarianten lehnt zot ab — plain OCI via skopeo.
