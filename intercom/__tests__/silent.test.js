/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 *
 * Silent login (routes/silent.js + views/pages/silent.ejs): the frame reports
 * the session state to window.parent via postMessage with an explicit target
 * origin — never the wildcard.
 */
const path = require("path");
const express = require("express");
const request = require("supertest");

/** Origin of ISSUER_BASE_URL from __tests__/setup.js — the documented fallback. */
const ISSUER_ORIGIN = "http://keycloak.test:8080";
const PORTAL_ORIGIN = "https://portal.example";

/** The exact postMessage call rendered for a logged-in user framed by the portal. */
const LOGGED_IN_SNIPPET =
  "parent.postMessage({\"type\":\"intercom-silent\",\"loggedIn\":true,\"detail\":\"session\"," +
  "\"csrfToken\":\"csrf-1\"}, \"https://portal.example\");";

/** The exact postMessage call rendered for an anonymous user framed by the portal. */
const LOGGED_OUT_SNIPPET =
  "parent.postMessage({\"type\":\"intercom-silent\",\"loggedIn\":false,\"detail\":\"no-session\"," +
  "\"csrfToken\":\"\"}, \"https://portal.example\");";

/** Mounting pattern borrowed from routes.test.js / simple-routes.test.js. */
function createAppForRoute(routePath, routeModule, { appSession, cookies } = {}) {
  const app = express();
  app.set("view engine", "ejs");
  app.set("views", path.join(__dirname, "..", "views"));
  app.use((req, res, next) => {
    req.appSession = appSession;
    req.cookies = cookies;
    next();
  });
  app.use(routePath, routeModule);
  return app;
}

/** Fresh router with the Redis/JWKS-heavy ./utils stubbed out. */
function loadSilent() {
  jest.resetModules();
  jest.doMock("../utils", () => ({
    logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  }));
  return require("../routes/silent");
}

/** The literal postMessage call rendered into the page, plus its arguments. */
function extractPostMessage(html) {
  const match = html.match(
    /parent\.postMessage\((\{[^\n]*?\}), ("(?:[^"\\]|\\.)*")\);/,
  );
  if (!match) {
    return null;
  }
  return {
    call: match[0],
    message: JSON.parse(match[1]),
    targetOrigin: JSON.parse(match[2]),
  };
}

describe("routes/silent", () => {
  test("reports a logged-in session to the request origin", async () => {
    const app = createAppForRoute("/silent", loadSilent(), {
      appSession: { access_token: "at" },
      cookies: { _csrf_token: "csrf-1" },
    });
    const res = await request(app).get("/silent").set("Origin", PORTAL_ORIGIN);
    expect(res.status).toBe(200);

    expect(res.text).toContain(LOGGED_IN_SNIPPET);
    const posted = extractPostMessage(res.text);
    expect(posted.message).toEqual({
      type: "intercom-silent",
      loggedIn: true,
      detail: "session",
      csrfToken: "csrf-1",
    });
    expect(posted.targetOrigin).toBe(PORTAL_ORIGIN);
  });

  test("reports an anonymous session to the request origin", async () => {
    const app = createAppForRoute("/silent", loadSilent(), {
      appSession: { id_token: "it" },
      cookies: {},
    });
    const res = await request(app).get("/silent").set("Origin", PORTAL_ORIGIN);
    expect(res.status).toBe(200);

    expect(res.text).toContain(LOGGED_OUT_SNIPPET);
    const posted = extractPostMessage(res.text);
    expect(posted.message).toEqual({
      type: "intercom-silent",
      loggedIn: false,
      detail: "no-session",
      csrfToken: "",
    });
    expect(posted.targetOrigin).toBe(PORTAL_ORIGIN);
  });

  test("reports an anonymous session without any appSession", async () => {
    const app = createAppForRoute("/silent", loadSilent(), {
      appSession: {},
      cookies: {},
    });
    const res = await request(app).get("/silent").set("Origin", PORTAL_ORIGIN);
    expect(extractPostMessage(res.text).message.detail).toBe("no-session");
  });

  test("falls back to the configured issuer origin without an Origin header", async () => {
    const app = createAppForRoute("/silent", loadSilent(), {
      appSession: { access_token: "at" },
      cookies: { _csrf_token: "csrf-1" },
    });
    const res = await request(app).get("/silent");
    expect(res.status).toBe(200);
    expect(extractPostMessage(res.text).targetOrigin).toBe(ISSUER_ORIGIN);
    expect(res.text).toContain(`, "${ISSUER_ORIGIN}");`);
  });

  test("ignores Origin headers that are not an http(s) origin", async () => {
    for (const origin of ["null", "*", "javascript:alert(1)", "not-an-origin"]) {
      const app = createAppForRoute("/silent", loadSilent(), {
        appSession: { access_token: "at" },
        cookies: { _csrf_token: "csrf-1" },
      });
      const res = await request(app).get("/silent").set("Origin", origin);
      expect(extractPostMessage(res.text).targetOrigin).toBe(ISSUER_ORIGIN);
    }
  });

  test("never posts to the wildcard origin", async () => {
    const app = createAppForRoute("/silent", loadSilent(), {
      appSession: { access_token: "at" },
      cookies: { _csrf_token: "csrf-1" },
    });
    const res = await request(app).get("/silent").set("Origin", PORTAL_ORIGIN);
    expect(res.text).not.toContain("\"*\"");
    expect(res.text).not.toMatch(/postMessage\([^)]*,\s*["']\*["']\s*\)/);
  });

  test("keeps the CSRF token hand-off but escapes it for the script context", async () => {
    const hostile = "\"><script>alert(1)</script>";
    const app = createAppForRoute("/silent", loadSilent(), {
      appSession: { access_token: "at" },
      cookies: { _csrf_token: hostile },
    });
    const res = await request(app).get("/silent").set("Origin", PORTAL_ORIGIN);
    expect(res.status).toBe(200);

    // The token still reaches the opener verbatim …
    expect(extractPostMessage(res.text).message.csrfToken).toBe(hostile);
    // … but it cannot break out of the script block.
    expect(res.text).not.toContain(hostile);
    expect(res.text.match(/<script/g)).toHaveLength(1);
  });

  test("honours no redirect/state parameter (no open redirect)", async () => {
    const app = createAppForRoute("/silent", loadSilent(), {
      appSession: { access_token: "at" },
      cookies: { _csrf_token: "csrf-1" },
    });
    const res = await request(app)
      .get("/silent")
      .query({
        redirect: "https://evil.example/phish",
        return_to: "//evil.example",
        state: "https://evil.example/state",
      })
      .set("Origin", PORTAL_ORIGIN);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("evil.example");
    expect(res.headers.location).toBeUndefined();
    expect(extractPostMessage(res.text).targetOrigin).toBe(PORTAL_ORIGIN);
  });
});
