// SPDX-FileCopyrightText: 2026 openEduSuite Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Locale hygiene: every service description must fit the tile — hard cap
// 128 chars (2026-12-14, user request "limit all descriptions to 128
// chars"). Applies to all four locales (de/en/fr/zh) and every service
// entry. Tile CSS truncates visually, but source-length discipline keeps
// the meaning inside the visible area instead of relying on ellipsis.
import { describe, expect, it } from 'vitest';
import de from './locales/de.json';
import en from './locales/en.json';
import fr from './locales/fr.json';
import zh from './locales/zh.json';

const BUNDLES = { de, en, fr, zh } as const;
type Lang = keyof typeof BUNDLES;
const LIMIT = 128;

describe('locale service descriptions', () => {
  for (const lang of Object.keys(BUNDLES) as Lang[]) {
    it(`${lang}: every service description is <= ${LIMIT} chars`, () => {
      const services = (BUNDLES[lang] as Record<string, Record<string, unknown>>).services ?? {};
      const tooLong: string[] = [];
      for (const [id, sv] of Object.entries(services)) {
        if (typeof sv !== 'object' || sv === null) continue;
        const desc = (sv as { description?: string }).description ?? '';
        if (desc.length > LIMIT) tooLong.push(`${id} (${desc.length})`);
      }
      expect(tooLong, `over-limit in ${lang}: ${tooLong.join(', ')}`).toEqual([]);
    });

    it(`${lang}: every service entry has a non-empty description`, () => {
      const services = (BUNDLES[lang] as Record<string, Record<string, unknown>>).services ?? {};
      const missing: string[] = [];
      for (const [id, sv] of Object.entries(services)) {
        if (typeof sv !== 'object' || sv === null) continue;
        const desc = (sv as { description?: string }).description ?? '';
        if (desc.trim().length === 0) missing.push(id);
      }
      expect(missing, `missing description in ${lang}: ${missing.join(', ')}`).toEqual([]);
    });
  }
});
