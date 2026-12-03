/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2024-2025 Univention GmbH
 * SPDX-FileCopyrightText: 2026 openEDU Team
 *
 * openEDU fork — extended with OpenCloud, SOGo, and ILIAS support.
 */

const issuerBaseUrl =
  process.env.ISSUER_BASE_URL ??
  `${process.env.KEYCLOAK_URL}/auth/realms/${process.env.REALM_NAME}`;

/** Split a comma/space separated env list into trimmed non-empty entries. */
const parseList = (value) =>
  String(value ?? "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

// Human lane rooms (docs/plans/2026-11-13-integration-priorities.md P2b).
const DEFAULT_AI_ROOMS = [
  "#ops-alerts",
  "#edu-lifecycle",
  "#billing",
  "#support",
];
const aiRooms = parseList(process.env.AI_ROOMS);

const config = {
  corsOptions: {
    methods: "GET,POST,PUT,DELETE,PROPFIND,MKCOL",
    credentials: true,
    exposedHeaders: [
      "etag",
      "dav",
      "Content-Security-Policy",
      "Location",
      "Authorization",
      "depth",
      "content-type",
      "ocs-apirequest",
    ],
    origin: new RegExp(process.env.ORIGIN_REGEX),
  },
  issuerBaseUrl,
  logLevel: `${process.env.LOG_LEVEL}`.toLowerCase() ?? "info",
  enableSessionCookie: JSON.parse(
    (process.env.ENABLE_SESSION_COOKIE ?? "false").toLowerCase(),
  ),
  sessionRollingDuration: JSON.parse(
    process.env.SESSION_ROLLING_DURATION ?? 86400,
  ),
  userUniqueMapper: process.env.USER_UNIQUE_MAPPER ?? "entryuuid",
  usernameClaim: process.env.USERNAME_CLAIM ?? "openedusuite_username",
  nordeck: {
    url: process.env.NORDECK_URL,
  },
  // LiteLLM AI gateway (docs/services-llm.md). `key` is the value of secret
  // `litellm` key `intercom-key` (env LITELLM_KEY) — never a literal in Git.
  litellm: {
    url: process.env.LITELLM_URL,
    model: process.env.LITELLM_MODEL ?? "qwen3-30b",
    key: process.env.LITELLM_KEY,
  },
  // Matrix bot AI summary in the /nob route (docs/services-intercom-ai.md).
  // Opt-in (default false); `aiRooms` is the allow-list of rooms whose threads
  // may be summarised after an explicit "!ai" trigger.
  aiSummaryEnabled: JSON.parse(
    (process.env.AI_SUMMARY_ENABLED ?? "false").toLowerCase(),
  ),
  aiRooms: aiRooms.length ? aiRooms : DEFAULT_AI_ROOMS,
  aiTrigger: process.env.AI_TRIGGER ?? "!ai",
  aiMessageLimit: Number.parseInt(process.env.AI_MESSAGE_LIMIT ?? "50", 10),
  // Safety guardrail for AI summaries (docs/services-intercom-ai.md).
  // Opt-in and OFF by default: with AI_SUMMARY_GUARD unset, summaries are
  // returned exactly as before. When set, the value names the LiteLLM
  // moderation model alias the finished summary is screened through before
  // it is returned (fleet default alias: `qwen3guard`). It reuses
  // `litellm.url`/`litellm.key`, so no extra credentials are needed.
  aiSummaryGuard: process.env.AI_SUMMARY_GUARD ?? "",
  portal: {
    url: process.env.PORTAL_URL,
    secret: process.env.PORTAL_API_KEY,
  },
  xwiki: {
    enabled: JSON.parse((process.env.XWIKI_ENABLED ?? "false").toLowerCase()),
    name: "XWiki",
    url: process.env.XWIKI_URL,
    audience: process.env.XWIKI_AUDIENCE,
    session_storage_key: "xwiki_access_token",
  },
  // Nextcloud (upstream compatibility — kept for legacy setups)
  nextcloud: {
    enabled: JSON.parse((process.env.NC_ENABLED ?? "false").toLowerCase()),
    name: "Nextcloud",
    url: process.env.NC_URL,
    audience: process.env.NC_AUDIENCE,
    session_storage_key: "nc_access_token",
  },
  // Generic cloud storage (WebDAV) — backend switchable between OpenCloud and Nextcloud
  cloud: {
    enabled: JSON.parse((process.env.CLOUD_ENABLED ?? "false").toLowerCase()),
    name: "Cloud",
    url: process.env.CLOUD_URL,
    audience: process.env.CLOUD_AUDIENCE ?? "openedusuite-opencloud",
    backend: process.env.CLOUD_BACKEND ?? "opencloud",
    session_storage_key: "cloud_access_token",
  },
  // OpenCloud (openEDU primary file service)
  opencloud: {
    enabled: JSON.parse((process.env.OC_ENABLED ?? "false").toLowerCase()),
    name: "OpenCloud",
    url: process.env.OC_URL,
    audience: process.env.OC_AUDIENCE ?? "openedusuite-opencloud",
    session_storage_key: "oc_access_token",
  },
  // SOGo Groupware (CalDAV, CardDAV, mail)
  sogo: {
    enabled: JSON.parse((process.env.SOGO_ENABLED ?? "false").toLowerCase()),
    name: "SOGo",
    url: process.env.SOGO_URL,
    audience: process.env.SOGO_AUDIENCE ?? "openedusuite-sogo",
    session_storage_key: "sogo_access_token",
  },
  // ILIAS Learning Management System (Phase 2)
  ilias: {
    enabled: JSON.parse((process.env.ILIAS_ENABLED ?? "false").toLowerCase()),
    name: "ILIAS",
    url: process.env.ILIAS_URL,
    audience: process.env.ILIAS_AUDIENCE ?? "openedusuite-ilias",
    session_storage_key: "ilias_access_token",
    // B1 SSO bridge: ID-token claim holding the ILIAS login name (email).
    remote_user_claim: process.env.ILIAS_REMOTE_USER_CLAIM ?? "email",
    // Shared secret sent as X-OpenDesk-Proxy-Secret; ILIAS Apache only
    // trusts X-Remote-User when this matches (anti-spoof). Set via env
    // ILIAS_PROXY_SECRET; empty means the secret header is not sent.
    proxy_secret: process.env.ILIAS_PROXY_SECRET ?? "",
  },
  intercom: {
    clientId: process.env.CLIENT_ID,
    clientSecret: process.env.CLIENT_SECRET,
    proxy: JSON.parse((process.env.PROXY ?? "false").toLowerCase()),
    secret: process.env.SECRET,
    baseUrl: process.env.BASE_URL,
  },
  matrix: {
    enabled: JSON.parse((process.env.MATRIX_ENABLED ?? "false").toLowerCase()),
    name: "Matrix",
    url: process.env.MATRIX_URL,
    appServiceSecret: process.env.MATRIX_AS_SECRET,
    session_storage_key: "matrix_access_token",
  },
  redis: {
    user: process.env.REDIS_USER ?? "default",
    password: process.env.REDIS_PASSWORD,
    host: process.env.REDIS_HOST ?? "redis-intercom",
    port: process.env.REDIS_PORT ?? 6379,
    caPath: process.env.NODE_EXTRA_CA_CERTS ?? "...",
    mTLS: JSON.parse((process.env.REDIS_MTLS ?? "false").toLowerCase()),
    SSL: JSON.parse((process.env.REDIS_SSL ?? "false").toLowerCase()),
  },
};

// ---------------------------------------------------------------------------
// Startup validation
//
// config.js only *collects* env values; whether they add up to a usable
// deployment is checked here, so a mis-configured container refuses to start
// with a named list of missing settings instead of fataling deep inside
// express-openid-connect (or worse: serving a half-configured proxy).
//
// Diagnostics only ever contain the *names* of settings (env var and config
// path). Values — above all secrets — never appear in a message, so the
// result is safe to log.
// ---------------------------------------------------------------------------

/** Resolve a dotted config path such as "intercom.clientId"; undefined when absent. */
const getConfigValue = (cfg, path) =>
  String(path)
    .split(".")
    .reduce((node, key) => (node == null ? undefined : node[key]), cfg);

/** True for undefined, null, "" and whitespace-only strings. */
const isBlank = (value) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.trim() === "");

/**
 * True for values that only look set. The issuer fallback
 * `${KEYCLOAK_URL}/auth/realms/${REALM_NAME}` renders the literal
 * "undefined/auth/realms/undefined" when both variables are missing — a
 * truthy string that can never be a working issuer.
 */
const PLACEHOLDER_SEGMENT = /(^|\/)(undefined|null)(\/|$)/i;
const isPlaceholder = (value) =>
  typeof value === "string" && PLACEHOLDER_SEGMENT.test(value);

/**
 * Settings every deployment needs: express-openid-connect refuses to build
 * its auth middleware without them, so they are always required.
 */
const CORE_REQUIREMENTS = [
  {
    env: "ISSUER_BASE_URL",
    path: "issuerBaseUrl",
    hint: "set ISSUER_BASE_URL, or KEYCLOAK_URL and REALM_NAME to derive it",
  },
  { env: "CLIENT_ID", path: "intercom.clientId" },
  { env: "CLIENT_SECRET", path: "intercom.clientSecret" },
  // express-openid-connect rejects a session secret shorter than 8 characters.
  { env: "SECRET", path: "intercom.secret", minLength: 8 },
  { env: "BASE_URL", path: "intercom.baseUrl" },
];

/**
 * Integration blocks: their keys are only required while the block is
 * enabled, so a deployment that does not run e.g. Matrix is not forced to
 * configure it. Blocks without an `enabled` switch (portal, nordeck) disable
 * themselves when their URL is missing and are therefore not listed.
 */
const INTEGRATION_REQUIREMENTS = [
  {
    name: "XWiki",
    switch: "XWIKI_ENABLED",
    block: "xwiki",
    keys: [
      { env: "XWIKI_URL", path: "xwiki.url" },
      { env: "XWIKI_AUDIENCE", path: "xwiki.audience" },
    ],
  },
  {
    name: "Nextcloud",
    switch: "NC_ENABLED",
    block: "nextcloud",
    keys: [
      { env: "NC_URL", path: "nextcloud.url" },
      { env: "NC_AUDIENCE", path: "nextcloud.audience" },
    ],
  },
  {
    name: "OpenCloud",
    switch: "OC_ENABLED",
    block: "opencloud",
    keys: [{ env: "OC_URL", path: "opencloud.url" }],
  },
  {
    name: "Cloud storage",
    switch: "CLOUD_ENABLED",
    block: "cloud",
    keys: [{ env: "CLOUD_URL", path: "cloud.url" }],
  },
  {
    name: "SOGo",
    switch: "SOGO_ENABLED",
    block: "sogo",
    keys: [{ env: "SOGO_URL", path: "sogo.url" }],
  },
  {
    name: "ILIAS",
    switch: "ILIAS_ENABLED",
    block: "ilias",
    keys: [{ env: "ILIAS_URL", path: "ilias.url" }],
  },
  {
    name: "Matrix",
    switch: "MATRIX_ENABLED",
    block: "matrix",
    keys: [
      { env: "MATRIX_URL", path: "matrix.url" },
      { env: "MATRIX_AS_SECRET", path: "matrix.appServiceSecret" },
    ],
  },
  {
    name: "LiteLLM AI summary",
    switch: "AI_SUMMARY_ENABLED",
    // Gated by the top-level aiSummaryEnabled flag, not by `litellm.enabled`.
    enabled: (cfg) => cfg?.aiSummaryEnabled === true,
    keys: [
      { env: "LITELLM_URL", path: "litellm.url" },
      { env: "LITELLM_KEY", path: "litellm.key" },
    ],
  },
];

/** True when an integration block is switched on (`<block>.enabled === true`). */
const isBlockEnabled = (cfg, block) => cfg?.[block]?.enabled === true;

/**
 * Validate a configuration object and return every problem found — an empty
 * list means the deployment is usable.
 *
 * Pure function of `cfg` (it reads no env and never throws); the returned
 * strings name settings only and never contain values, so they are safe to log.
 *
 * @param {object} [cfg=config] Configuration object to validate.
 * @returns {string[]} Human-readable problems, e.g. "CLIENT_ID is not set …".
 */
function validateConfig(cfg = config) {
  const problems = [];

  const check = (requirement, reason) => {
    const value = getConfigValue(cfg, requirement.path);

    if (isBlank(value) || isPlaceholder(value)) {
      problems.push(
        `${requirement.env} is not set (config: ${requirement.path})` +
          (reason ? ` — required because ${reason}` : "") +
          (requirement.hint ? `; ${requirement.hint}` : ""),
      );
      return;
    }

    if (requirement.minLength && String(value).length < requirement.minLength) {
      problems.push(
        `${requirement.env} is set but too short (config: ${requirement.path}) — ` +
          `at least ${requirement.minLength} characters are required`,
      );
    }
  };

  for (const requirement of CORE_REQUIREMENTS) {
    check(requirement);
  }

  for (const integration of INTEGRATION_REQUIREMENTS) {
    const enabled = integration.enabled
      ? integration.enabled(cfg)
      : isBlockEnabled(cfg, integration.block);
    if (!enabled) {
      continue;
    }
    for (const requirement of integration.keys) {
      check(
        requirement,
        `${integration.name} is enabled (${integration.switch} is true)`,
      );
    }
  }

  return problems;
}

config.validateConfig = validateConfig;

module.exports = config;
