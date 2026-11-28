<!--
SPDX-FileCopyrightText: 2026 openEduSuite Contributors
SPDX-License-Identifier: Apache-2.0
-->
# Evaluation: CloudNativePG für openEduSuite (2026-11-27)

Frage: Sollten wir die PostgreSQL-Bereitstellungen auf **CloudNativePG (CNPG)**
vereinheitlichen — der Operator ist seit 2026 bereits für einzelne Cluster im
Einsatz (operaton-db, dependencytrack-db).

Kurzantwort: **Ja, gezielt für die „verwaisten" Standalone-PostgreSQL; nicht
für MySQL/MariaDB (ist gar nicht möglich) und nicht als Sofort-Umbau aller
Dienste.** CNPG ist PostgreSQL-only; die MySQL/MariaDB-Gruppe (galera,
mariadb-archive, sogo, rt, ilias, invoiceninja, xwiki, piler) bleibt
unberührt und braucht eine eigene Antwort.

---

## Ist-Zustand (Stand 2026-11-27, k8s-Manifeste openEduSuite-private)

| Gruppe | Dienste | Betriebsart | Backup |
|---|---|---|---|
| **CNPG-Cluster** | operaton-db, dependencytrack-db (+ litellm-db laut #Summary) | Operator 1.30.1, barman-cloud-plugin v0.15.1, `postgresql:16.16-nix` (0 CRIT/HIGH) | ScheduledBackup via objectstore ✅ |
| **Standalone PostgreSQL** (Deployment, RWO-PVC) | discourse-postgres (pg15-nix), indico-db (17.5-nix), greenlight-postgres (`postgres:16-alpine` ⚠ upstream!), openproject-postgres (15.13-nix), toss-postgres (15.13-nix), dify-postgres (15.13-nix) | Single-Instanz, `imagePullPolicy`-wechselnd | meist **kein** Scheduled-Backup; teils eigene CronJobs (z. B. rt-db-backup) |
| **MySQL/MariaDB** | mariadb-galera (StatefulSet), mariadb-archive, sogo, rt, ilias, invoiceninja, xwiki, piler | StatefulSet/Deployment, RWO-PVC | heterogen, teils galera-Replikation |

## Was CNPG konkret bringt (2026, v1.30.x)

- **Managte Volumes + Replikation:** Primary/Replica via Postgres-Standard-
  Streaming; automatische Failover-Promotion, Read-Write-Split durch HA.
- **ScheduledBackup + PITR:** ein CR statt eigener CronJobs; WAL-Archivierung
  ins S3-kompatible Objectstore (barman-cloud) — wir betreiben das bereits
  für operaton-db und haben das plugin gepinnt.
- **Rolling-Upgrade der Images:** Postgres-Minor-/Major-Wege operator-
  unterstützt (statt Hand-Bounce der Deployments).
- **Declarativ & GitOps-tauglich:** CRs passen perfekt zu unserem ArgoCD-
  Modell (im Gegensatz zu `docker.io/library/postgres`-Deployments mit
  InitContainern).
- **Monitoring:** metrics-Endpoint pro Pod (pg_exporter) — für Prometheus-
  Scraping ohne Sidecar-Schrauberei.

## Kosten / Risiken

- Nur **PostgreSQL**; MySQL/MariaDB-Gruppe ausgenommen (kein Kandidat).
- **Datenmigration** je Dienst nötig (pg_dump/Logical-Replication →
  CNPG-Cluster), Downtime-Fenster je App; danach Einhängen des PVC nicht
  mehr möglich (CNPG besitzt die Volumes).
- Zusätzlicher Operator (läuft bereits seit 2026 für operaton — kein neues
  Stück Plattform).
- Greenlight nutzt `postgres:16-alpine` (upstream!) statt unserer nix-
  Images → vor CNPG-Migration erst auf ein gepinntes nix/postgres-Härtungs-
  Image heben (SCG-009-Kontext).
- CNPG-Cluster brauchen ~3 Pods (oder Single) + PVCs; kleine Dienste
  (dify, toss) sind Single-Instanz ok, aber bringen dann trotzdem den
  Backup/PITR-Vorteil.

## Empfehlung (Reihenfolge)

1. **Nicht rückabwickeln / nicht alles auf einmal.** Fokus: die 6
   verwaisten Standalone-PostgreSQL (discourse-db, indico-db,
   openproject, toss, dify, greenlight).
2. **Niedrig hängende Früchte zuerst:** interne Dienste ohne Nutzer-
   Downtime-Sensibilität und ohne MySQL-Abhängigkeit — z. B. indikative
   Reihenfolge: toss-postgres (klein) → dify-postgres → indico-db →
   discourse-db → openproject → greenlight (dort erst Bild-Härtung).
3. **Pro Dienst**: CNPG `Cluster`-CR (pinned `16.16-nix` oder
   app-native Major), `ScheduledBackup` (barman, bestehendes Objectstore),
   Datenmigration via pg_dump/pg_restore im Wartungsfenster, ArgoCD-
   Skelleton wie `k8s/operaton/cnpg-operator/operaton-db.yaml` als Kopiervorlage.
4. **MySQL-Gruppe separat behandeln** (nicht CNPG-fähig): aktueller Stand
   galera/rt/ilias/Sogo dokumentieren; Backup-Lücken dort schließen —
   unabhängig von diesem CNPG-Track.

## Nicht zu tun
- Kein „alles auf CNPG"-Großprojekt; kleine SQLite/Datei-Dienste
  (hedgedoc, caldav, overleaf) bleiben unberührt.
- Kein Einsatz für MySQL/MariaDB — technisch unmöglich.

Quellen: k8s-Manifeste openEduSuite-private `k8s/operaton/cnpg-operator/*`,
`k8s/dependencytrack/db-cluster.yaml`; cloudnative-pg docs 2026 (Operator
v1.30.x, ScheduledBackup, barman-cloud)
