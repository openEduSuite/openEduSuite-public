import defaultConfig from './config.default.json';

export interface PortalService {
  id: string;
  category: string;
  /** Optional legacy field (ignored by the UI; availability is monitored). */
  status?: 'live' | 'beta' | 'planned';
  launchUrl: string;
  /**
   * Legacy field (ignored by the UI — the blue SSO badges were removed).
   * SSO is now universal: every catalog app is Keycloak-SSO-protected, which
   * is enforced by the blackbox suite (tests/sso/pw/pw-*-sso.mjs,
   * check-sso-matrix.mjs) and the static portal-config contract
   * (tests/sso/repo-hygiene.mjs). Kept optional so legacy runtime configs
   * that still carry it (or omit it) remain valid.
   */
  ssoEnabled?: boolean;
  icon: string;
}

/** A named section rendering its service tiles in placement order (flat grid). */
export interface PortalSection {
  id: string;
  title: string;
  icon?: string;
  /** Service ids in display order. */
  services: string[];
}

export interface NewsFeed {
  id: string;
  title: string;
  /** Same-origin proxy path (nginx rewrites to the remote RSS/Atom feed). */
  path: string;
  max?: number;
  /**
   * Generic tile renderer (deployment-neutral): `atom` (default) parses an
   * RSS/Atom document, `json` renders a plain list from a JSON array (e.g. an
   * OpenMensa meal plan), `html` extracts rows from an HTML document (e.g.
   * the Studierendenwerk Speisekarte page — rows carry
   * `data-canteen`/`data-date` attributes; `canteen` selects the location).
   * Which renderer runs is purely config-driven, so the portable image stays
   * free of any deployment-specific data source.
   */
  type?: 'atom' | 'json' | 'html';
  /**
   * For `type: 'html'` tiles: value of the row's `data-canteen` attribute
   * (Studierendenwerk Marburg canteen ids, e.g. 340 = Mensa Lahnberge,
   * 330 = Mensa Erlenring). Required for html tiles.
   */
  canteen?: string;
  /**
   * Optional link the tile heading opens in a new tab (e.g. the full
   * Speisekarte page behind a mensa tile).
   */
  link?: string;
  /**
   * Field mapping for `type: 'json'` tiles. Defaults to `name`, `category`,
   * `price`, so a bare { name, category, price } array works out of the box.
   * Keys may be dotted paths (e.g. `prices.students`).
   */
  fields?: { name?: string; category?: string; price?: string; href?: string };
  /**
   * Query param that carries the client's local date (YYYY-MM-DD) for
   * per-day sources. Nginx forwards it to the upstream (OpenMensa needs a
   * day URL, e.g. /days/$arg_date/meals). Default: `date`.
   */
  dateParam?: string;
}

/** Optional deployment-configured external link tab(s) rendered in the header. */
export interface NavItem {
  id: string;
  label: string;
  href: string;
}

export interface PortalConfig {
  sso: { loginUrl: string; accountUrl: string };
  docsUrl: string;
  /** Ziel des eingebetteten Raumplans (IndoorMapFrame); leer => Fallback URL. */
  indoorMapUrl?: string;
  branding: { operator: string; institution: string };
  services: PortalService[];
  staffServices: PortalService[];
  /**
   * Optional flat placement (the classic openDesk portal layout). When present,
   * Home renders exactly these sections in order — otherwise it falls back to
   * the category-grouped layout.
   */
  layout?: {
    sections: PortalSection[];
  };
  /**
   * Optional deployment-local header tabs (link-out), e.g. a university
   * jubilee campaign site. Rendered only when configured; never bundled.
   */
  nav?: NavItem[];
  /** Optional widgets row (weather + university news feeds). */
  widgets?: {
    weather?: { enabled: boolean; src: string; title: string };
    news?: { enabled: boolean; feeds: NewsFeed[] };
  };
  /**
   * VM self-service form (vm-provisioning). catalogUrl and engineWebhook are
   * same-origin nginx paths; the real files/backend are wired via ConfigMaps
   * on the portal deployment (see k8s/openedusuite/portal/deploy-portal.yaml).
   */
  vmRequest?: {
    enabled: boolean;
    catalogUrl: string;
    engineWebhook: string;
  };
}

const DEFAULT_CONFIG = defaultConfig as unknown as PortalConfig;

let current: PortalConfig = DEFAULT_CONFIG;

/**
 * Load the deployment-specific runtime config from /config.json (served by
 * nginx; a ConfigMap mounts the real values over the image's placeholder).
 * Falls back to the bundled default when unavailable (offline/dev/tests).
 * Resolved before React renders so components can read getConfig() sync.
 */
export async function loadConfig(): Promise<PortalConfig> {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}config.json`, { cache: 'no-store' });
    if (res.ok) {
      const remote = (await res.json()) as Partial<PortalConfig>;
      current = {
        ...DEFAULT_CONFIG,
        ...remote,
        branding: { ...DEFAULT_CONFIG.branding, ...remote.branding },
      };
    }
  } catch {
    // keep default (fresh boot with no /config.json)
    current = DEFAULT_CONFIG;
  }
  return current;
}

export function getConfig(): PortalConfig {
  return current;
}

/** Config used when /config.json is absent (also exported for tests/spec). */
export { DEFAULT_CONFIG };
