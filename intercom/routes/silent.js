/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2024-2025 Univention GmbH
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 */

const express = require("express");
const { logger } = require("../utils");
const { issuerBaseUrl, intercom } = require("../config");
const router = express.Router();

/**
 * Message contract reported to the embedding (portal) window via postMessage:
 *
 *   {"type":"intercom-silent","loggedIn":<bool>,"detail":"<why>",
 *    "csrfToken":<string|empty>}
 *
 * `detail` is "session" when an access token is present and "no-session"
 * otherwise, so the opener can tell *why* it got the answer it got.
 */
const MESSAGE_TYPE = "intercom-silent";
const DETAIL_SESSION = "session";
const DETAIL_NO_SESSION = "no-session";

/**
 * Origin ("scheme://host[:port]") of an http(s) URL, or null for everything
 * else (missing values, "null", other schemes such as javascript:, junk).
 */
const toWebOrigin = (value) => {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  try {
    const { origin, protocol } = new URL(value.trim());
    if (protocol !== "http:" && protocol !== "https:") {
      return null;
    }
    return origin === "null" ? null : origin;
  } catch (error) {
    return null;
  }
};

/**
 * Origin used when the request carries no usable Origin header: the issuer
 * (IdP) the service is configured for, then the service's own base URL.
 */
const fallbackOrigin =
  toWebOrigin(issuerBaseUrl) || toWebOrigin(intercom?.baseUrl) || "";

/**
 * Explicit postMessage target origin for one request: the origin of the
 * embedding page (Origin request header) when it is a well-formed http(s)
 * origin, else the configured issuer origin. Never "*".
 *
 * The Origin header is attacker-controllable in the sense that any site may
 * frame this route; using it as target origin still guarantees that the
 * message (which carries the CSRF token) is only ever delivered to the origin
 * that actually embedded us, instead of being broadcast. Restricting the set
 * of allowed embedding origins further is a CORS/allowlist concern
 * (config.corsOptions.origin), not something this route can decide alone.
 */
const resolveTargetOrigin = (req) => {
  const headerOrigin =
    typeof req.get === "function" ? req.get("origin") : undefined;
  return toWebOrigin(headerOrigin) || fallbackOrigin;
};

/**
 * JSON for direct embedding into a <script> block. `<`, `>` and `&` plus the
 * JS line/paragraph separators are escaped, so no value — the CSRF cookie is
 * client-controlled — can close the script tag or inject markup, while the
 * result stays valid JSON/JS.
 */
const toScriptJson = (value) =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

/**
 * @name /silent
 * @desc
 * Performs a "silent login", eg logs the user into the intercom service without interaction
 * if the user is already logged in to keycloak.
 *
 * Reports the Session Status via window.postMessage to window.parent using an
 * explicit target origin (see resolveTargetOrigin) — never "*", so the CSRF
 * token handed to the opener cannot leak to an unrelated origin.
 *
 * Open redirect: this route honours no redirect/return_to/state parameter and
 * never navigates anywhere; any such query parameter is simply ignored, so
 * there is nothing to sanitise (asserted in __tests__/silent.test.js).
 */
router.get("/", (req, res) => {
  const session = req.appSession || {};
  const loggedIn = "access_token" in session;
  const targetOrigin = resolveTargetOrigin(req);
  const message = {
    type: MESSAGE_TYPE,
    loggedIn,
    detail: loggedIn ? DETAIL_SESSION : DETAIL_NO_SESSION,
    csrfToken: (req.cookies && req.cookies._csrf_token) || "",
  };

  logger.info(`Silent login, logged in ${loggedIn} (${message.detail})`);

  res.render("pages/silent", {
    sessionStatus: loggedIn,
    detail: message.detail,
    messageJson: toScriptJson(message),
    targetOrigin,
    targetOriginJson: toScriptJson(targetOrigin),
  });
}
);

module.exports = router;
