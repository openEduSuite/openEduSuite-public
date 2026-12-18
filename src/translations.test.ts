import { describe, expect, it } from 'vitest';
// @ts-ignore — @types/node ist im Dashboard bewusst nicht installiert (keine
// Node-APIs im Produktivcode). Der Manifest-Abgleich läuft nur unter
// Vitest/Node, wo 'node:fs' nativ aufgelöst wird (gleiches Muster wie in
// src/data/customIntegrations.test.ts).
import { readFileSync } from 'node:fs';
import en from './locales/en.json';
import de from './locales/de.json';
import fr from './locales/fr.json';
import zh from './locales/zh.json';
import { DEFAULT_CONFIG } from './config';

/**
 * Service-Ids aus dem Live-Deployments-Manifest
 * (k8s/openedusuite/configmap-portal.yaml, YAML-Double-Quote-JSON).
 * Vitest laeuft im Repo-Root-Kontext; das Manifest liegt ausserhalb von
 * collab-dashboard/src — daher node:fs statt eines statischen Imports.
 */
function toSurrogate(cpHex: string): string {
  const cp = Number.parseInt(cpHex, 16);
  if (cp < 0x10000) return '\\u' + cp.toString(16).padStart(4, '0');
  const hi = Math.floor((cp - 0x10000) / 0x400) + 0xd800;
  const lo = ((cp - 0x10000) % 0x400) + 0xdc00;
  return '\\u' + hi.toString(16) + '\\u' + lo.toString(16);
}

// Repo-Root relativ zu dieser Datei (collab-dashboard/src/ → Repo-Root);
// gleiches Muster wie src/data/customIntegrations.test.ts.
const REPO_ROOT = (() => {
  let p = decodeURIComponent(new URL('../../../', import.meta.url).pathname);
  if (p.startsWith('/@fs/')) p = p.slice('/@fs'.length);
  if (!p.endsWith('/')) p += '/';
  return p;
})();

function liveManifestServiceIds(): { services: string[]; staffServices: string[] } {
  // Im Image-Build (Dockerfile-Context = nur collab-dashboard/) liegt das
  // Repo-Root mit k8s/ NICHT vor — dann faellt die Manifest-Quelle aus und
  // der Test wird zum No-op (wie in customIntegrations.test.ts).
  const path = `${REPO_ROOT}k8s/openedusuite/configmap-portal.yaml`;
  let src: string;
  try {
    src = readFileSync(path, 'utf8');
  } catch {
    return { services: [], staffServices: [] };
  }
  const m = src.match(/config\.json:\s*"((?:[^"\\]|\\.)*)"/);
  if (!m) throw new Error('config.json nicht aus configmap-portal.yaml extrahierbar');
  const raw = m[1]
    .replace(/\\x([0-9a-fA-F]{2})/g, (_h: string, hex: string) => '\\u00' + hex)
    .replace(/\\U([0-9a-fA-F]{8})/g, (_h: string, cp: string) => toSurrogate(cp));
  const cfg = JSON.parse(JSON.parse('"' + raw + '"')) as {
    services?: { id: string }[];
    staffServices?: { id: string }[];
  };
  return {
    services: (cfg.services ?? []).map((s) => s.id),
    staffServices: (cfg.staffServices ?? []).map((s) => s.id),
  };
}

const LIVE_MANIFEST_SERVICE_IDS = liveManifestServiceIds();

const LOCALES: Record<string, unknown> = { en, de, fr, zh };
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

function flatten(obj: unknown, prefix = ''): string[] {
  if (typeof obj === 'string') return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    flatten(v, prefix ? prefix + '.' + k : k),
  );
}

function baseKeys(obj: unknown): string[] {
  return [...new Set(flatten(obj).map((k) => k.replace(PLURAL_SUFFIX, '')))].sort();
}

function walk(obj: unknown, prefix = ''): Array<[string, string]> {
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) => {
    const path = prefix ? prefix + '.' + k : k;
    return typeof v === 'string' ? [[path, v]] : walk(v, path);
  });
}

describe('translation catalogs', () => {
  it('every locale has exactly the same key set as en', () => {
    const enKeys = baseKeys(en);
    for (const [lng, data] of Object.entries(LOCALES)) {
      expect(baseKeys(data), lng + ' key set must match en').toEqual(enKeys);
    }
  });

  it('no value is empty or a bare placeholder', () => {
    const nonEmpty = (v: string) => v.trim().length > 0 && !/^[{}<>]+$/.test(v);
    for (const [lng, data] of Object.entries(LOCALES)) {
      for (const [k, v] of walk(data)) {
        expect(nonEmpty(v), lng + '.' + k + ' empty').toBe(true);
      }
    }
  });

  it('all count-interpolated strings keep their {{count}} placeholder', () => {
    for (const [lng, data] of Object.entries(LOCALES)) {
      const ui = (data as { ui: Record<string, string> }).ui;
      for (const [k, v] of Object.entries(ui)) {
        if (k.startsWith('servicesLive') || k.startsWith('ssoEnabled')) {
          expect(v, lng + '.' + k + ' must keep {{count}}').toContain('{{count}}');
        }
      }
    }
  });

  it('fr _many plural text matches fr _other (only intl rules differ, wording does not)', () => {
    const fr = LOCALES.fr as { ui: Record<string, string> };
    expect(fr.ui.servicesLive_many).toBe(fr.ui.servicesLive_other);
    expect(fr.ui.ssoEnabled_many).toBe(fr.ui.ssoEnabled_other);
  });

  it('pluralization shapes: en/de/fr have _one/_other, fr also _many, zh has the base key only', () => {
    for (const lng of ['en', 'de'] as const) {
      expect(LOCALES[lng]).toMatchObject({
        ui: { servicesLive_one: expect.any(String), servicesLive_other: expect.any(String) },
      });
    }
    expect(LOCALES.fr).toMatchObject({
      ui: {
        servicesLive_one: expect.any(String),
        servicesLive_many: expect.any(String),
        servicesLive_other: expect.any(String),
      },
    });
    expect(zh).toMatchObject({ ui: { servicesLive: expect.any(String) } });
  });

  it('services catalog covers every tile id in the default config', () => {
    const ids = [...DEFAULT_CONFIG.services, ...DEFAULT_CONFIG.staffServices].map((s) => s.id);
    expect(ids.length).toBeGreaterThan(0);
    for (const lng of Object.keys(LOCALES)) {
      const catalog = (LOCALES[lng] as { services: Record<string, unknown> }).services;
      for (const id of ids) {
        expect(catalog[id], lng + ' missing service ' + id).toBeDefined();
      }
    }
  });

  it('services catalog covers every tile id of the LIVE deployment manifest', () => {
    // Regression 2026-12-14 ("bluespice seems to miss translations"): bluespice
    // existierte nur in der Live-ConfigMap (k8s/openedusuite/configmap-portal.yaml),
    // nicht im Default-Katalog — der translations-Test prüfte bisher nur
    // DEFAULT_CONFIG und blieb deshalb gruen. Die Manifest-Ids sind jetzt
    // ebenfalls abgedeckt: ein Tile im Deployments-Manifest ohne Locale-Eintrag
    // laesst diesen Test rot werden (Name/Beschreibung wuerden sonst als
    // Roh-ID im Portal gerendert).
    const manifestIds = [
      ...LIVE_MANIFEST_SERVICE_IDS.services,
      ...LIVE_MANIFEST_SERVICE_IDS.staffServices,
    ];
    if (manifestIds.length === 0) return; // Image-Build-Kontext ohne Repo-Root.
    expect(manifestIds).toContain('bluespice');
    for (const lng of Object.keys(LOCALES)) {
      const catalog = (LOCALES[lng] as { services: Record<string, unknown> }).services;
      for (const id of manifestIds) {
        expect(catalog[id], lng + ' missing service ' + id).toBeDefined();
      }
    }
  });
});
