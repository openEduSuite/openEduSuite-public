/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 */

/**
 * Auth matrix — every router under routes/ is mounted exactly the way app.js
 * mounts it and must refuse to serve an unauthenticated caller:
 *
 *   * a browser (Accept: text/html) is redirected to the IdP login → 302
 *   * an API/XHR caller (Accept: application/json) is rejected      → 401
 *
 * 403 would also be acceptable (no component uses it today). Everything else
 * is a failure: 200 hands out data, 500 is a crash, and 404 would mean the
 * mount lost its auth guard and fell through to the "integration disabled"
 * guard of routes/base.js instead.
 *
 * The mount list is *derived*: app.js is scanned for `app.use("<prefix>", …)`
 * and routes/ is scanned for modules, so a new route cannot be added without
 * being classified here as either guarded or explicitly public. Public
 * exceptions carry a one-line reason.
 *
 * app.js is loaded for real (like __tests__/app.test.js does); the only test
 * double is a stand-in for the Keycloak discovery endpoint, because
 * express-openid-connect needs the IdP metadata to build the 302 login
 * redirect — without it an unauthenticated browser request can only 500.
 */
/* global describe, test, expect, beforeAll, afterAll, jest, process, __dirname */
const fs = require("fs");
const http = require("http");
const path = require("path");
const request = require("supertest");

const ROUTES_DIR = path.join(__dirname, "..", "routes");
const APP_JS = path.join(__dirname, "..", "app.js");
const ISSUER_PATH = "/realms/test";
const BASE_URL = "http://ics.test:8080";

/** Statuses that mean "denied, nothing was handed out". */
const DENIED = [401, 403, 302];

/**
 * Shapes of real credentials: an OAuth/JWT token value or a JSON token field.
 * Deliberately value-based — a plain word such as "appSession" may legitimately
 * appear in a stack trace or header name.
 */
const SECRET_PATTERNS = [
  /"access_token"\s*:/i,
  /"id_token"\s*:/i,
  /Bearer\s+[A-Za-z0-9\-._~+/]{8,}/i,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // JWT
];

/** True when the body carries something that looks like a credential. */
function leaksCredentials(body) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(String(body || "")));
}

/**
 * Minimal stand-in for the Keycloak discovery endpoint: enough metadata for
 * express-openid-connect to build the authorization redirect.
 */
function startStubIdP() {
  const server = http.createServer((req, res) => {
    const issuer = `http://127.0.0.1:${server.address().port}${ISSUER_PATH}`;
    if (req.url.includes(".well-known")) {
      res.setHeader("content-type", "application/json");
      return res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
          token_endpoint: `${issuer}/protocol/openid-connect/token`,
          jwks_uri: `${issuer}/protocol/openid-connect/certs`,
          userinfo_endpoint: `${issuer}/protocol/openid-connect/userinfo`,
          end_session_endpoint: `${issuer}/protocol/openid-connect/logout`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
        }),
      );
    }
    if (req.url.includes("/certs")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ keys: [] }));
    }
    res.statusCode = 404;
    return res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/**
 * Guarded mounts: app.js mounts each of these behind requiresAuth(), so the
 * whole subtree — not just the representative path below — is protected.
 */
const PROTECTED_MOUNTS = [
  {
    module: "fs",
    mount: "/fs",
    requests: [
      { method: "get", url: "/fs/remote.php/dav/files/alice/" },
      { method: "post", url: "/fs/remote.php/dav/files/alice/" },
    ],
  },
  {
    module: "oc",
    mount: "/oc",
    requests: [
      { method: "get", url: "/oc/dav/files/alice/" },
      { method: "post", url: "/oc/dav/files/alice/" },
    ],
  },
  {
    module: "wiki",
    mount: "/wiki",
    requests: [
      { method: "get", url: "/wiki/bin/view/Main/WebHome" },
      { method: "post", url: "/wiki/bin/edit/Main/WebHome" },
    ],
  },
  {
    module: "nob",
    mount: "/nob",
    requests: [
      { method: "get", url: "/nob/" },
      { method: "post", url: "/nob/ai/summarize" },
    ],
  },
  {
    module: "nc",
    mount: "/nextcloud",
    requests: [
      { method: "get", url: "/nextcloud/apps/files/" },
      { method: "post", url: "/nextcloud/remote.php/dav/files/alice/" },
    ],
  },
  {
    module: "sogo",
    mount: "/sogo",
    requests: [
      { method: "get", url: "/sogo/SOGo/so/alice/Calendar/" },
      { method: "post", url: "/sogo/SOGo/so/alice/Calendar/" },
    ],
  },
  {
    module: "ilias",
    mount: "/ilias",
    requests: [
      { method: "get", url: "/ilias/api/v1/courses" },
      { method: "post", url: "/ilias/api/v1/courses" },
    ],
  },
  {
    module: "navigation",
    mount: "/navigation.json",
    requests: [
      { method: "get", url: "/navigation.json" },
      { method: "post", url: "/navigation.json" },
    ],
  },
  {
    module: "uuid",
    mount: "/uuid",
    requests: [
      { method: "get", url: "/uuid" },
      { method: "post", url: "/uuid" },
    ],
  },
  {
    module: "webdav",
    mount: "/cloud/webdav",
    requests: [
      { method: "get", url: "/cloud/webdav/dav/files/alice/" },
      { method: "post", url: "/cloud/webdav/dav/files/alice/" },
    ],
  },
];

/**
 * Explicit allow-list: endpoints that must stay reachable without a user
 * session, each with the reason why.
 */
const PUBLIC_MOUNTS = [
  {
    module: "silent",
    mount: "/silent",
    // Silent-login handshake for the portal iframe: an anonymous caller is
    // forwarded to the IdP with prompt=none (or told "not logged in"), it
    // never receives user data.
    reason:
      "silent-login handshake — answers the portal iframe and redirects anonymous callers to the IdP",
    requests: [{ method: "get", url: "/silent", expectStatus: [200, 302] }],
  },
  {
    module: "backchannelLogout",
    mount: "/backchannel-logout",
    // OIDC Backchannel Logout is called by the IdP, which has no browser
    // session; the request is authenticated by its signed logout_token.
    reason:
      "OIDC Backchannel Logout — the IdP calls it without a session and authenticates with a signed logout_token",
    requests: [
      // Without a verifiable logout_token nothing is deleted and no data leaks.
      { method: "post", url: "/backchannel-logout", expectStatus: [400] },
      { method: "get", url: "/backchannel-logout", expectStatus: [404] },
    ],
  },
];

/**
 * Modules under routes/ that are not routers and are therefore not mounted by
 * app.js; each still has to be accounted for so the matrix stays exhaustive.
 */
const NOT_A_ROUTER = [
  {
    // Factory every component proxy is built from; it is never mounted as-is.
    module: "base",
    reason: "factory for the component proxies — never mounted itself",
  },
  {
    // Header helpers used by routes/ilias.js (B1 SSO bridge), no routes.
    module: "ilias-remote-user",
    reason: "X-Remote-User / proxy-secret header helpers for routes/ilias.js",
  },
  {
    // Barrel re-exporting the routers for app.js.
    module: "index",
    reason: "barrel that re-exports the routers to app.js",
  },
];

/** App-level endpoints that live in app.js and are public on purpose. */
const PUBLIC_APP_ENDPOINTS = [
  // Liveness probe for Kubernetes.
  { url: "/health", reason: "liveness probe" },
  // Prometheus scrape endpoint (documented as public in app.js).
  { url: "/metrics", reason: "Prometheus metrics scrape" },
  // CORS/smoke-test landing page, no data behind it.
  { url: "/", reason: "smoke test / CORS check" },
];

/** Caller flavours an unauthenticated request can arrive in. */
const CALLER_FLAVOURS = [
  { name: "browser", accept: "text/html" },
  { name: "api", accept: "application/json" },
];

function listRouteModules() {
  return fs
    .readdirSync(ROUTES_DIR)
    .filter((file) => file.endsWith(".js"))
    .map((file) => path.basename(file, ".js"))
    .sort();
}

function readAppSource() {
  return fs.readFileSync(APP_JS, "utf8");
}

/** Every `app.use("<prefix>", …)` mount of app.js, in mount order. */
function listAppMounts() {
  const source = readAppSource();
  const mounts = [];
  const pattern = /app\.use\(\s*"([^"]+)"/g;
  let match = pattern.exec(source);
  while (match !== null) {
    mounts.push(match[1]);
    match = pattern.exec(source);
  }
  return mounts;
}

/** An express router is a function with a `stack` of layers. */
function isRouter(module) {
  return typeof module === "function" && Array.isArray(module.stack);
}

function send(app, { method, url }, accept) {
  const req = request(app)[method](url);
  return accept ? req.set("Accept", accept) : req;
}

describe("auth matrix: every mounted route denies unauthenticated callers", () => {
  let app;
  let stubIdP;

  beforeAll(async () => {
    stubIdP = await startStubIdP();
    process.env.NODE_ENV = "test";
    process.env.ISSUER_BASE_URL = `http://127.0.0.1:${stubIdP.address().port}${ISSUER_PATH}`;
    process.env.BASE_URL = BASE_URL;
    process.env.CLIENT_ID = "test-client";
    process.env.CLIENT_SECRET = "test-secret";
    process.env.SECRET = "a".repeat(32);
    process.env.LOG_LEVEL = "silent";
    process.env.ENABLE_SESSION_COOKIE = "true";
    process.env.ORIGIN_REGEX = ".*";
    jest.resetModules();
    app = require("../app");
  });

  afterAll(async () => {
    await new Promise((resolve) => stubIdP.close(resolve));
  });

  describe("the matrix is exhaustive", () => {
    test("every module under routes/ is classified", () => {
      const classified = new Set([
        ...PROTECTED_MOUNTS.map((entry) => entry.module),
        ...PUBLIC_MOUNTS.map((entry) => entry.module),
        ...NOT_A_ROUTER.map((entry) => entry.module),
      ]);
      expect(listRouteModules().filter((mod) => !classified.has(mod))).toEqual(
        [],
      );
    });

    test("every matrix entry names a real module under routes/", () => {
      const onDisk = new Set(listRouteModules());
      const classified = [
        ...PROTECTED_MOUNTS,
        ...PUBLIC_MOUNTS,
        ...NOT_A_ROUTER,
      ].map((entry) => entry.module);
      expect(classified.filter((mod) => !onDisk.has(mod))).toEqual([]);
    });

    test("every mount of app.js is covered by the matrix", () => {
      const covered = new Set(
        [...PROTECTED_MOUNTS, ...PUBLIC_MOUNTS].map((entry) => entry.mount),
      );
      expect(
        listAppMounts().filter((mount) => !covered.has(mount)),
      ).toEqual([]);
    });

    test("every guarded mount really is mounted by app.js", () => {
      const mounted = new Set(listAppMounts());
      expect(
        PROTECTED_MOUNTS.filter((entry) => !mounted.has(entry.mount)),
      ).toEqual([]);
    });

    // The exclusion may not hide a real router: anything that does export a
    // router must be mounted (and therefore guarded) instead.
    NOT_A_ROUTER.forEach((entry) => {
      test(`routes/${entry.module}.js is not a mounted router (${entry.reason})`, () => {
        const loaded = require(path.join(ROUTES_DIR, `${entry.module}.js`));
        expect(isRouter(loaded)).toBe(false);
      });
    });
  });

  describe("guarded mounts deny anonymous callers", () => {
    PROTECTED_MOUNTS.forEach((entry) => {
      CALLER_FLAVOURS.forEach((flavour) => {
        entry.requests.forEach((spec) => {
          test(`${spec.method.toUpperCase()} ${spec.url} (${flavour.name}) is denied`, async () => {
            const res = await send(app, spec, flavour.accept);
            expect(DENIED).toContain(res.status);
            expect(leaksCredentials(res.text)).toBe(false);

            if (res.status === 302) {
              // The redirect must lead to the configured IdP and come back to
              // this service — never to a caller-supplied URL.
              const location = res.headers.location;
              expect(location).toContain(process.env.ISSUER_BASE_URL);
              expect(decodeURIComponent(location)).toContain(BASE_URL);
            }
          });
        });
      });
    });

    test("a browser is redirected while an API caller gets 401", async () => {
      const browser = await send(
        app,
        { method: "get", url: "/oc/dav/files/alice/" },
        "text/html",
      );
      const api = await send(
        app,
        { method: "get", url: "/oc/dav/files/alice/" },
        "application/json",
      );
      expect(browser.status).toBe(302);
      expect(api.status).toBe(401);
    });
  });

  describe("allow-listed public endpoints", () => {
    PUBLIC_MOUNTS.forEach((entry) => {
      entry.requests.forEach((spec) => {
        test(`${spec.method.toUpperCase()} ${entry.mount} stays public (${entry.reason})`, async () => {
          const res = await send(app, spec, "text/html");
          expect(spec.expectStatus).toContain(res.status);
          expect(res.status).not.toBe(500);
          expect(leaksCredentials(res.text)).toBe(false);
        });
      });

      test(`${entry.mount} does not hand out user data to anonymous callers`, async () => {
        const res = await send(
          app,
          { method: "get", url: entry.mount },
          "application/json",
        );
        expect(res.status).not.toBe(500);
        expect(leaksCredentials(res.text)).toBe(false);
      });
    });

    PUBLIC_APP_ENDPOINTS.forEach((endpoint) => {
      test(`GET ${endpoint.url} is public on purpose (${endpoint.reason})`, async () => {
        const res = await send(app, { method: "get", url: endpoint.url }, null);
        expect(res.status).toBe(200);
        expect(leaksCredentials(res.text)).toBe(false);
      });
    });
  });
});
