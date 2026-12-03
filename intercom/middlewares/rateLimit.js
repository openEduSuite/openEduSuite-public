/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 */

/*
 * Fixed-window rate limiter for auth-sensitive intercom endpoints.
 *
 * The four routes it guards (/backchannel-logout, /silent, /uuid and
 * POST /nob/ai/summarize) all drive OIDC session/token machinery, so an
 * unauthenticated client hammering them can burn CPU, Redis round-trips and
 * IdP calls. A per-IP fixed window is enough to blunt those bursts.
 *
 * The store is a plain in-process Map. That is deliberate: intercom is
 * deployed as a single replica today, so process-local state is authoritative
 * and no extra dependency is needed. CAVEAT: with more than one replica each
 * process keeps its own counters, so the effective limit becomes
 * `replicas * max` and a shared store (e.g. the existing Redis) must replace
 * this Map before scaling horizontally.
 *
 * Configuration (read once, when the middleware is created):
 *   INTERCOM_RATE_LIMIT_WINDOW_MS — window length in ms (default 60000)
 *   INTERCOM_RATE_LIMIT_MAX       — requests per IP per window (default 100)
 *
 * The factory also accepts explicit `{ windowMs, max, now, keyGenerator }`
 * options so tests can inject a clock and a key function instead of waiting
 * on real time.
 */

"use strict";

/* global process */

const DEFAULT_WINDOW_MS = 60000;
const DEFAULT_MAX = 100;

/** Parse a non-negative integer; fall back when unset, blank or invalid. */
function parseCount(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

/** Resolve the effective window/limit from options first, then env, then defaults. */
function resolveOptions(options = {}) {
  const windowMs =
    options.windowMs !== undefined
      ? parseCount(options.windowMs, DEFAULT_WINDOW_MS)
      : parseCount(process.env.INTERCOM_RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS);
  const max =
    options.max !== undefined
      ? parseCount(options.max, DEFAULT_MAX)
      : parseCount(process.env.INTERCOM_RATE_LIMIT_MAX, DEFAULT_MAX);

  // A window of 0 (or less) would make no progress; fall back to the default.
  return { windowMs: windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS, max };
}

/** Default bucket key: the client IP, with a socket-level fallback. */
function defaultKeyGenerator(req) {
  return (
    req.ip ||
    (req.socket && req.socket.remoteAddress) ||
    "unknown"
  );
}

/**
 * Build a fixed-window rate-limit middleware.
 *
 * @param {object} [options]
 * @param {number} [options.windowMs]  Window length in ms (env/60s default).
 * @param {number} [options.max]       Requests per IP per window (env/100 default).
 * @param {() => number} [options.now] Clock injectable for tests (Date.now).
 * @param {(req: object) => string} [options.keyGenerator] Bucket key (req.ip).
 * @returns {import("express").RequestHandler}
 */
function createRateLimiter(options = {}) {
  const { windowMs, max } = resolveOptions(options);
  const now = typeof options.now === "function" ? options.now : Date.now;
  const keyGenerator =
    typeof options.keyGenerator === "function"
      ? options.keyGenerator
      : defaultKeyGenerator;

  /** ip -> { start, count } — only the current window per key is kept. */
  const buckets = new Map();
  let lastPruneAt = 0;

  /**
   * Drop buckets whose window has fully elapsed. Runs lazily, at most once
   * per window, so the Map stays bounded without a timer that would keep the
   * event loop (and jest) alive.
   */
  function prune(currentTime) {
    if (currentTime - lastPruneAt < windowMs) {
      return;
    }
    lastPruneAt = currentTime;
    for (const [key, bucket] of buckets) {
      if (currentTime - bucket.start >= windowMs) {
        buckets.delete(key);
      }
    }
  }

  // max === 0 explicitly disables limiting (handy for local development).
  if (max === 0) {
    return function rateLimitDisabled(req, res, next) {
      next();
    };
  }

  return function rateLimit(req, res, next) {
    const currentTime = now();
    prune(currentTime);

    const key = keyGenerator(req);
    let bucket = buckets.get(key);
    if (!bucket || currentTime - bucket.start >= windowMs) {
      // First hit for this IP, or the previous window elapsed: start a new one.
      bucket = { start: currentTime, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    const resetAt = bucket.start + windowMs;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((resetAt - currentTime) / 1000),
    );

    // Standard rate-limit response headers (values are per IP + window).
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, max - bucket.count)));
    res.setHeader("RateLimit-Reset", String(retryAfterSeconds));

    if (bucket.count > max) {
      res.setHeader("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({
        error: "Too many requests, please try again later.",
        retryAfter: retryAfterSeconds,
      });
    }

    next();
  };
}

/** Default instance, configured from env at require time (app.js uses this). */
const rateLimit = createRateLimiter();

module.exports = {
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX,
  createRateLimiter,
  rateLimit,
};
