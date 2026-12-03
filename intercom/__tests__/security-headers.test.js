/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 *
 * Proves every response — public, protected, and metrics — carries the
 * security headers set by intercom/middlewares/securityHeaders.js.
 */
const request = require("supertest");

// Hoisted so the top-level describes can reach the app instance booted by
// the 'Express app' beforeAll (mirrors __tests__/app.test.js).
let app;

describe("security headers", () => {
  beforeAll(() => {
    jest.resetModules();
    process.env.ISSUER_BASE_URL = "http://keycloak.test:8080/auth/realms/test";
    process.env.ORIGIN_REGEX = ".*";
    process.env.BASE_URL = "http://ics.test:8080";
    process.env.CLIENT_ID = "test-client";
    process.env.CLIENT_SECRET = "test-secret";
    process.env.SECRET = "a".repeat(32);
    process.env.LOG_LEVEL = "silent";
    process.env.ENABLE_SESSION_COOKIE = "true";
    process.env.OC_ENABLED = "true";
    process.env.OC_URL = "https://opencloud.example.com";

    app = require("../app");
  });

  const EXPECTED_HEADERS = {
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "referrer-policy": "strict-origin-when-cross-origin",
  };

  function expectSecurityHeaders(res) {
    for (const [name, value] of Object.entries(EXPECTED_HEADERS)) {
      expect(res.headers[name]).toBe(value);
    }
  }

  test("GET / (public) carries all security headers", async () => {
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
  });

  test("GET /health (public) carries all security headers", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
  });

  test("GET /metrics carries all security headers", async () => {
    const res = await request(app).get("/metrics");
    expect(res.status).toBe(200);
    expectSecurityHeaders(res);
  });

  test("protected route responses carry all security headers", async () => {
    const res = await request(app).get("/oc");
    expect(res.status).not.toBe(200);
    expectSecurityHeaders(res);
  });
});
