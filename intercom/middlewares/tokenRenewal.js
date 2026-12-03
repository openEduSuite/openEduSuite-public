/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2024-2025 Univention GmbH
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 */

const {
  verifyJWT,
  JWKS,
  fetchOIDCToken,
  fetchMatrixToken,
  logger,
} = require("../utils");
const { issuerBaseUrl, userUniqueMapper, matrix } = require("../config");

/**
 * Clock-skew safety margin for every expiry check in this module, in seconds.
 *
 * The IdP (Keycloak), this BFF and the integrated services each run on their
 * own clock, while `isExpired()` and jose's `exp` check compare against this
 * host's clock with zero tolerance. A token that still looks valid here can
 * therefore already be rejected downstream when our clock lags behind. A token
 * is hence treated as expired this many seconds before its real `exp`, so the
 * refresh happens before anybody can reject it. Cost: one extra refresh per
 * token lifetime (the refreshed token starts again with a full lifetime).
 */
const CLOCK_SKEW_MARGIN_SECONDS = 60;

const nowInSeconds = () => Math.floor(Date.now() / 1000);

/**
 * True when a token with `secondsLeft` whole seconds until its `exp` (negative
 * when already expired) has to be refreshed now to stay outside the margin.
 * Unknown expiry information (undefined/NaN) never triggers a refresh.
 */
const isWithinRefreshWindow = (secondsLeft) =>
  Number.isFinite(secondsLeft) && secondsLeft <= CLOCK_SKEW_MARGIN_SECONDS;

/** Seconds until the NumericDate `exp`, or undefined when it is not a number. */
const secondsUntil = (exp) =>
  Number.isFinite(exp) ? exp - nowInSeconds() : undefined;

/**
 * Exchange the intercom access token for a fresh integration token and store
 * it in the session. A failed exchange (the fetcher resolves to undefined or
 * rejects; utils/keycloak swallows HTTP errors and returns undefined) keeps the
 * previously cached token instead of storing undefined: that would strip the
 * bearer token from the request in flight even when the cached one was still
 * inside the clock-skew margin, and the old code logged "refreshed
 * successfully" on top. The next request retries the exchange either way.
 */
const exchangeOIDCToken = async (req, config) => {
  try {
    const token = await fetchOIDCToken(
      req.appSession.access_token,
      config.audience
    );
    if (!token) {
      logger.error(
        "%s access_token refresh returned no token, keeping the cached one",
        config.name
      );
      return;
    }
    req.appSession[config.session_storage_key] = token;
    logger.info("%s access_token refreshed successfully", config.name);
  } catch (error) {
    logger.error(
      "%s access_token refresh failed, keeping the cached one",
      config.name
    );
    logger.debug(error);
  }
};

const refreshIntercomTokenIfNeeded = async (req, _, next) => {
  try {
    const accessToken = req.oidc && req.oidc.accessToken;
    if (!accessToken) {
      // e.g. an ID-token-only session: there is nothing to refresh, and
      // nothing failed either.
      logger.debug("No ICS access_token in session, nothing to refresh");
      return;
    }
    const { expires_in: secondsLeft, isExpired, refresh } = accessToken;
    if (isExpired() || isWithinRefreshWindow(secondsLeft)) {
      const { access_token } = await refresh();
      req.appSession.access_token = access_token;
      logger.debug(
        "Refreshing ICS access_token (expired or within the %ds clock-skew margin)",
        CLOCK_SKEW_MARGIN_SECONDS
      );
    }
  } catch (err) {
    logger.error("Refreshing ICS expired access_token failed");
  } finally {
    next();
  }
};

const refreshOIDCTokenIfNeeded = (config) => {
  return async (req, _, next) => {
    if (!req.appSession[config.session_storage_key] && !config.enabled) {
      logger.debug(
        "%s access_token not found in session, and integration is not enabled. Not fetching new token.",
        config.name
      );
      next();
      return;
    }
    try {
      const payload = await verifyJWT(
        req.appSession[config.session_storage_key],
        issuerBaseUrl,
        JWKS
      );
      if (isWithinRefreshWindow(secondsUntil(payload && payload.exp))) {
        // verifyJWT accepted the token, but it dies within the clock-skew
        // margin: refresh it now instead of handing a nearly dead token to
        // the integration on the next request(s).
        logger.warn(
          "%s access_token expires within %d s, refreshing",
          config.name,
          CLOCK_SKEW_MARGIN_SECONDS
        );
        await exchangeOIDCToken(req, config);
      } else {
        logger.debug("%s access_token is valid", config.name);
      }
    } catch (error) {
      const code = error && error.code;
      if (code == "ERR_JWT_EXPIRED" || code == "ERR_JWS_INVALID") {
        logger.warn("%s access_token expired, refreshing", config.name);
        logger.warn("Catched info:", error);
        await exchangeOIDCToken(req, config);
      } else {
        logger.warn(
          "%s access_token could not be verified (%s), keeping the cached token",
          config.name,
          code
        );
        logger.debug(error);
      }
    } finally {
      next();
    }
  };
};

const refreshMatrixTokenIfNeeded = async (req, _, next) => {
  if (!matrix.enabled) {
    logger.debug(
      "%s integration is not enabled, not fetching new token.",
      matrix.name
    );
    next();
    return;
  }
  if (!req.appSession[matrix.session_storage_key]) {
    logger.debug(
      "%s access_token not found in session, fetching new token.",
      matrix.name
    );
    let entryUUID = req.decodedAccessToken[userUniqueMapper];
    req.appSession[matrix.session_storage_key] = await fetchMatrixToken(
      entryUUID
    );
    logger.info("Fetched new %s access_token successfully", matrix.name);
    next();
    return;
  }
  next();
};

module.exports = {
  refreshIntercomTokenIfNeeded,
  refreshOIDCTokenIfNeeded,
  refreshMatrixTokenIfNeeded,
  CLOCK_SKEW_MARGIN_SECONDS,
};
