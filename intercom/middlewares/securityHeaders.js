/*
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 */

/**
 * Sets hardening security headers on every response.
 *
 * Mounted first (before auth, cors, csrf) so no response — including error
 * pages, redirects, and the /metrics endpoint — leaves the service without
 * them. Uses res.setHeader, which is safe even for early-terminated /
 * already-writeable responses, so rendering (e.g. silent.ejs) is unaffected.
 */
const securityHeaders = (req, res, next) => {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains",
  );
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
};

module.exports = securityHeaders;
