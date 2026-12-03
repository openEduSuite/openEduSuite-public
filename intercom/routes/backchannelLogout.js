/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2024-2025 Univention GmbH
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 */

const express = require("express");
const router = express.Router();

const jose = require("jose");

const { issuerBaseUrl } = require("../config");
const { JWKS, redisClient, logger } = require("../utils");

/** Maximum age of an accepted logout_token, settable via env. */
const DEFAULT_TOKEN_MAX_AGE = "10 seconds";
const tokenMaxAge =
  process.env.INTERCOM_LOGOUT_TOKEN_MAX_AGE || DEFAULT_TOKEN_MAX_AGE;

/**
 * In-process replay-protection window for already-seen logout_token `jti`
 * values (jti -> expiry timestamp in ms).
 *
 * Why an in-process Map is acceptable here: the intercom service is deployed
 * as a single replica today and the relying party is idempotent-ish (deleting
 * an already-deleted session key is a no-op), so this Map catches accidental
 * duplicate deliveries by the OpenID Provider without adding a dependency.
 *
 * CAVEAT: with multiple replicas each process keeps its own Map, so a token
 * could still be replayed against a different replica. A shared store (e.g.
 * the existing Redis) must back this once the service is scaled horizontally.
 */
const seenJti = new Map();

/** Drop expired replay-protection entries. Called before every check. */
function pruneSeenJti(now = Date.now()) {
  for (const [jti, expiry] of seenJti) {
    if (expiry <= now) {
      seenJti.delete(jti);
    }
  }
}

/**
 * @name /backchannel-logout
 * @desc
 * OpenID Connect Backchannel Logout implementation to delete the session from the store
 */
router.post("/", async (req, res) => {
  try {
    const { payload } = await jose.jwtVerify(
      // decode and validates claims set
      req.body.logout_token,
      JWKS,
      {
        issuer: issuerBaseUrl,
        // to avoid replay attack too far after issued_at
        maxTokenAge: tokenMaxAge,
      },
    );

    // Keep the Map bounded: drop jti entries whose token can no longer be
    // replayed (it is either expired or outside the accepted age window).
    pruneSeenJti();

    const jti = payload.jti;
    if (jti) {
      if (seenJti.has(jti)) {
        // The token was already used: reject BEFORE the session lookup so we
        // do not delete (or try to delete) the session a second time.
        logger.warn("Backchannel logout token replay detected");
        return res.status(400).json({ error: "invalid_request" });
      }
      // Track until the token can no longer pass verification (its exp), at
      // which point pruneSeenJti() removes the entry on a later request.
      const expiryMs =
        typeof payload.exp === "number"
          ? payload.exp * 1000
          : Date.now() + 60000;
      seenJti.set(jti, expiryMs);
    }

    redisClient.get(payload.sid, async (err, session_id) => {
      await redisClient.del("sess:" + session_id);
      await redisClient.del(payload.sid);
      logger.info("Backchannel logout");
      res.send("Done");
    });
  } catch (error) {
    // A malformed or replayed logout_token must get a prompt 400, not a
    // request that hangs forever (unhandled rejection under Express 4).
    logger.error("Backchannel logout token verification failed");
    logger.debug(error);
    res.status(400).send("Bad request");
  }
});

module.exports = router;
