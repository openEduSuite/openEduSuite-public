#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 openEduSuite Contributors
// SPDX-License-Identifier: Apache-2.0
//
// check-open-webui-guardrail.mjs — L2-Vertragstest: Qwen3Guard-Filter ist in
// der Open-WebUI-Instanz installiert und aktiv (Open WebUI v0.13.x API).
//
// Prüft gegen die LIVE-Instanz via Admin-API:
//   (a) Function id "qwen3guard" existiert (GET /api/v1/functions/id/{id}),
//   (b) type == "filter",
//   (c) is_active == true,
//   (d) Inhalt entspricht scripts/functions/qwen3guard_filter.py
//       (sha256 gegen Repo-Stand; Drift => Installer erneut ausführen).
//
// Token-Quelle: OPENWEBUI_ADMIN_TOKEN, sonst Cluster-Secret
// open-webui-guard/admin-token (ns llm) via kubectl. Ohne Token => SKIP (0).
// HTTP 403 auf der Functions-Route bedeutet: der Instanz-Schalter
// „API Keys" (config auth.enable_api_keys) ist aus => expliziter FAIL.
//
// Aufruf (aus Repo-Root):
//   node tests/sso/check-open-webui-guardrail.mjs
//   OPENWEBUI_BASE (optional, Default https://ai.example.org)
// Exit 0 = vertragserfüllend (oder SKIP); 2 = Vertrag verletzt.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const FILTER_FILE = join(ROOT, 'scripts', 'functions', 'qwen3guard_filter.py');
const FUNC_ID = 'qwen3guard';
const BASE = process.env.OPENWEBUI_BASE || 'https://ai.example.org';

let TOKEN = process.env.OPENWEBUI_ADMIN_TOKEN || '';
if (!TOKEN) {
  try {
    const b64 = execSync(
      `kubectl -n ${process.env.OPEN_WEBUI_NS || 'llm'} get secret open-webui-guard -o jsonpath='{.data.admin-token}'`,
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (b64) TOKEN = Buffer.from(b64, 'base64').toString('utf8');
  } catch { /* kein kubectl/Secret -> SKIP */ }
}

const problems = [];
let pass = 0;

if (!TOKEN) {
  console.log('SKIP  kein Token (Env openwebui_admin_token / Secret open-webui-guard) — Check übersprungen');
  process.exit(0);
}

const repoContent = readFileSync(FILTER_FILE, 'utf8').replace(/\n+$/, '');
const repoSha = createHash('sha256').update(repoContent).digest('hex');

let fn = null;
try {
  const res = await fetch(`${BASE}/api/v1/functions/id/${FUNC_ID}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 403) {
    console.log('FAIL  HTTP 403: API-Key-Nutzung in der Instanz deaktiviert (auth.enable_api_keys=false)');
    process.exit(2);
  }
  if (res.status === 401 || res.status === 404) {
    console.log(`FAIL  Function "${FUNC_ID}" fehlt in der Instanz (HTTP ${res.status})`);
    process.exit(2);
  }
  if (!res.ok) {
    console.log(`FAIL  GET /api/v1/functions/id/${FUNC_ID} -> HTTP ${res.status}`);
    process.exit(2);
  }
  fn = await res.json();
} catch (err) {
  console.log(`FAIL  Function nicht abrufbar: ${err.message}`);
  process.exit(2);
}

pass++;
console.log(`OK    Function "${FUNC_ID}" existiert`);

if (fn.type === 'filter') { pass++; console.log('OK    type == filter'); }
else { problems.push(`type ist "${fn.type}", erwartet "filter"`); }

if (fn.is_active) { pass++; console.log('OK    is_active == true'); }
else { problems.push('Funktion ist inaktiv'); }

if (fn.is_global) { pass++; console.log('OK    is_global == true (gilt fuer alle Nutzer:innen)'); }
else { problems.push('Funktion ist nicht global — gilt nicht fuer alle Nutzer:innen'); }

const liveSha = createHash('sha256').update((fn.content ?? '').replace(/\n+$/, '')).digest('hex');
if (liveSha === repoSha) { pass++; console.log(`OK    Inhalt == Repo (sha256 ${repoSha.slice(0, 12)}…)`); }
else { problems.push('Inhalts-Drift: Live != scripts/functions/qwen3guard_filter.py — Installer erneut ausführen'); }

if (problems.length) {
  for (const p of problems) console.log(`FAIL  ${p}`);
  console.log(`Ergebnis: ${pass} OK, ${problems.length} FAIL`);
  process.exit(2);
}
console.log(`Ergebnis: ${pass} OK — Qwen3Guard-Guardrail vertragskonform`);
