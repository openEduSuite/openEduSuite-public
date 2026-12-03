/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 *
 * Rate limiting (middlewares/rateLimit.js): fixed window per client IP for the
 * auth-sensitive endpoints. Proves the three contract points: bursts over the
 * limit get 429, requests under the limit keep their normal status, and the
 * window resets once it elapses.
 */
const express = require("express");
const request = require("supertest");

const {
  createRateLimiter,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX,
} = require("../middlewares/rateLimit");

/** Tiny app: the limiter under test plus a few deterministic endpoints. */
function buildApp(limiter, { trustProxy = false } = {}) {
  const app = express();
  if (trustProxy) {
    app.set("trust proxy", true);
  }
  app.use(limiter);
  app.get("/ok", (req, res) => res.json({ ok: true }));
  app.get("/teapot", (req, res) => res.status(418).json({ teapot: true }));
  app.post("/echo", (req, res) => res.status(201).json({ created: true }));
  app.use((req, res) => res.status(404).json({ error: "not found" }));
  return app;
}

describe("middlewares/rateLimit", () => {
  describe("configuration", () => {
    test("documents the 60s / 100-per-IP defaults", () => {
      expect(DEFAULT_WINDOW_MS).toBe(60000);
      expect(DEFAULT_MAX).toBe(100);
    });

    test("reads window and limit from the env when no options are given", async () => {
      const previousWindow = process.env.INTERCOM_RATE_LIMIT_WINDOW_MS;
      const previousMax = process.env.INTERCOM_RATE_LIMIT_MAX;
      process.env.INTERCOM_RATE_LIMIT_WINDOW_MS = "1234";
      process.env.INTERCOM_RATE_LIMIT_MAX = "2";

      let moduleUnderTest;
      jest.isolateModules(() => {
        moduleUnderTest = require("../middlewares/rateLimit");
      });

      try {
        const app = buildApp(moduleUnderTest.rateLimit);
        const responses = await Promise.all([
          request(app).get("/ok"),
          request(app).get("/ok"),
          request(app).get("/ok"),
        ]);

        expect(responses[0].status).toBe(200);
        expect(responses[0].headers["ratelimit-limit"]).toBe("2");
        expect(responses[1].status).toBe(200);
        expect(responses[2].status).toBe(429);
      } finally {
        if (previousWindow === undefined) {
          delete process.env.INTERCOM_RATE_LIMIT_WINDOW_MS;
        } else {
          process.env.INTERCOM_RATE_LIMIT_WINDOW_MS = previousWindow;
        }
        if (previousMax === undefined) {
          delete process.env.INTERCOM_RATE_LIMIT_MAX;
        } else {
          process.env.INTERCOM_RATE_LIMIT_MAX = previousMax;
        }
      }
    });

    test("falls back to the defaults for invalid env values", async () => {
      const previousWindow = process.env.INTERCOM_RATE_LIMIT_WINDOW_MS;
      const previousMax = process.env.INTERCOM_RATE_LIMIT_MAX;
      process.env.INTERCOM_RATE_LIMIT_WINDOW_MS = "not-a-number";
      process.env.INTERCOM_RATE_LIMIT_MAX = "-5";

      let moduleUnderTest;
      jest.isolateModules(() => {
        moduleUnderTest = require("../middlewares/rateLimit");
      });

      try {
        const app = buildApp(moduleUnderTest.rateLimit);
        const res = await request(app).get("/ok");

        expect(res.status).toBe(200);
        expect(res.headers["ratelimit-limit"]).toBe(String(DEFAULT_MAX));
      } finally {
        if (previousWindow === undefined) {
          delete process.env.INTERCOM_RATE_LIMIT_WINDOW_MS;
        } else {
          process.env.INTERCOM_RATE_LIMIT_WINDOW_MS = previousWindow;
        }
        if (previousMax === undefined) {
          delete process.env.INTERCOM_RATE_LIMIT_MAX;
        } else {
          process.env.INTERCOM_RATE_LIMIT_MAX = previousMax;
        }
      }
    });
  });

  test("a burst over the limit gets HTTP 429 with Retry-After", async () => {
    const app = buildApp(createRateLimiter({ max: 3, windowMs: 60000 }));

    for (let i = 0; i < 3; i += 1) {
      const res = await request(app).get("/ok");
      expect(res.status).toBe(200);
      expect(res.headers["ratelimit-limit"]).toBe("3");
      expect(res.headers["ratelimit-remaining"]).toBe(String(2 - i));
    }

    const blocked = await request(app).get("/ok");
    expect(blocked.status).toBe(429);
    expect(blocked.headers["ratelimit-limit"]).toBe("3");
    expect(blocked.headers["ratelimit-remaining"]).toBe("0");
    expect(blocked.headers["ratelimit-reset"]).toMatch(/^\d+$/);
    expect(blocked.headers["retry-after"]).toMatch(/^\d+$/);
    expect(blocked.body.error).toMatch(/too many requests/i);
    expect(blocked.body.retryAfter).toBeGreaterThan(0);

    // Still blocked inside the same window.
    const stillBlocked = await request(app).get("/ok");
    expect(stillBlocked.status).toBe(429);
  });

  test("requests under the limit pass through with their normal status", async () => {
    const app = buildApp(createRateLimiter({ max: 10, windowMs: 60000 }));

    expect((await request(app).get("/ok")).status).toBe(200);
    expect((await request(app).post("/echo")).status).toBe(201);
    expect((await request(app).get("/teapot")).status).toBe(418);
    expect((await request(app).get("/does-not-exist")).status).toBe(404);

    // Well within the budget: none of the responses above was throttled.
    const last = await request(app).get("/ok");
    expect(last.status).toBe(200);
    // 10 - 5 requests (ok, echo, teapot, 404, ok) = 5 left.
    expect(last.headers["ratelimit-remaining"]).toBe("5");
  });

  test("the window resets once it elapses (injected clock)", async () => {
    let clock = 1_000_000;
    const app = buildApp(
      createRateLimiter({ max: 2, windowMs: 1000, now: () => clock }),
    );

    expect((await request(app).get("/ok")).status).toBe(200);
    expect((await request(app).get("/ok")).status).toBe(200);
    expect((await request(app).get("/ok")).status).toBe(429);

    // Just short of the window boundary: still blocked.
    clock += 999;
    expect((await request(app).get("/ok")).status).toBe(429);

    // One ms later the window has elapsed and a fresh budget applies.
    clock += 1;
    const fresh = await request(app).get("/ok");
    expect(fresh.status).toBe(200);
    expect(fresh.headers["ratelimit-remaining"]).toBe("1");
    expect((await request(app).get("/ok")).status).toBe(200);
    expect((await request(app).get("/ok")).status).toBe(429);
  });

  test("limits are tracked per client IP, not globally", async () => {
    const app = buildApp(createRateLimiter({ max: 2, windowMs: 60000 }), {
      trustProxy: true,
    });
    const client = (ip) => request(app).get("/ok").set("X-Forwarded-For", ip);

    // Client A exhausts its own budget...
    expect((await client("203.0.113.10")).status).toBe(200);
    expect((await client("203.0.113.10")).status).toBe(200);
    expect((await client("203.0.113.10")).status).toBe(429);

    // ...while client B is unaffected.
    const other = await client("198.51.100.20");
    expect(other.status).toBe(200);
    expect(other.headers["ratelimit-remaining"]).toBe("1");
  });

  test("max=0 disables the limiter", async () => {
    const app = buildApp(createRateLimiter({ max: 0, windowMs: 60000 }));

    for (let i = 0; i < 5; i += 1) {
      expect((await request(app).get("/ok")).status).toBe(200);
    }
  });

  test("separate limiter instances keep separate counters", async () => {
    const first = buildApp(createRateLimiter({ max: 1, windowMs: 60000 }));
    const second = buildApp(createRateLimiter({ max: 1, windowMs: 60000 }));

    expect((await request(first).get("/ok")).status).toBe(200);
    expect((await request(first).get("/ok")).status).toBe(429);

    // A different instance has its own Map and therefore a fresh budget.
    expect((await request(second).get("/ok")).status).toBe(200);
  });
});
