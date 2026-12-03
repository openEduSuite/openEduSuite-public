/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2024-2025 Univention GmbH
 * SPDX-FileCopyrightText: 2026 openEDU Team
 *
 * openEDU fork — extended with OpenCloud, SOGo, and ILIAS proxy routes.
 */

/*
 * Simple Backend for the Browser: OIDC Login, some Methods to call
 */
/* global process */
// The env file location is overridable via DOTENV_PATH so the service can be
// started from any working directory (e.g. systemd, a container entrypoint).
// Default stays "./.env.prod" for backwards compatibility.
require("dotenv").config({ path: process.env.DOTENV_PATH || "./.env.prod" });
const express = require("express");
var app = express();
app.set("view engine", "ejs");
const {
  auth,
  requiresAuth,
  attemptSilentLogin,
} = require("express-openid-connect");
const csrfDSC = require("express-csrf-double-submit-cookie");
const cookieParser = require("cookie-parser");
const jose = require("jose");

var cors = require("cors");

const {
  corsOptions,
  issuerBaseUrl,
  sessionRollingDuration,
  enableSessionCookie,
  intercom,
  xwiki,
  nextcloud,
  opencloud,
  cloud,
  sogo,
  ilias,
  matrix,
  userUniqueMapper,
  validateConfig,
} = require("./config");

// Fail fast on a mis-configured deployment instead of fataling deep inside
// express-openid-connect (or serving a half-configured proxy). The check runs
// before any route/util module — and their import-time side effects (Redis
// connection, IdP JWKS lookup) — are loaded, and the diagnostics name missing
// settings only: secret values are never logged.
const configProblems = validateConfig();
if (configProblems.length > 0) {
  // ./utils/logger only builds the winston logger, unlike ./utils which also
  // opens the Redis connection and resolves the IdP JWKS on import.
  const { logger: configLogger } = require("./utils/logger");
  configProblems.forEach((problem) => configLogger.error(problem));
  process.exit(1);
}

const {
  fetchMatrixToken,
  fetchOIDCToken,
  JWKS,
  redisStore,
  redisClient,
  logger,
  metricsMiddleware,
  metricsHandler,
} = require("./utils");

const {
  backchannelLogout,
  fs,
  oc,
  wiki,
  nob,
  navigation,
  silent,
  uuid,
  sogo: sogoRoute,
  ilias: iliasRoute,
  nc: ncRoute,
  webdav,
} = require("./routes");

const {
  oidcVerifyDecodeAccessToken,
  oidcVerifyDecodeIdentityToken,
  refreshIntercomTokenIfNeeded,
  refreshOIDCTokenIfNeeded,
  updateSessionState,
  refreshMatrixTokenIfNeeded,
} = require("./middlewares");

// One fixed-window limiter per client IP, shared by the auth-sensitive routes
// (/backchannel-logout, /silent, /uuid, POST /nob/ai/summarize). It runs
// before the auth middlewares so unauthenticated floods are rejected cheaply.
// /health and /metrics deliberately stay unlimited for monitoring scrapes.
const { rateLimit: authRateLimit } = require("./middlewares/rateLimit");
const securityHeaders = require("./middlewares/securityHeaders");

const csrfProtection = csrfDSC({ cookie: { sameSite: "none", secure: true } });

app.use(express.urlencoded({ extended: true }));

// Hardening security headers on every response — mounted before auth, cors
// and csrf so redirects, error pages and public endpoints (/, /health,
// /metrics) are covered too.
app.use(securityHeaders);

app.use(
  auth({
    issuerBaseURL: issuerBaseUrl,
    baseURL: intercom.baseUrl,
    clientID: intercom.clientId,
    clientSecret: intercom.clientSecret,
    authRequired: false,
    secret: intercom.secret,
    idpLogout: true,
    authorizationParams: {
      response_type: "code",
      scope: "openid offline_access",
    },
    session: {
      store: redisStore,
      rollingDuration: sessionRollingDuration,
      cookie: {
        transient: enableSessionCookie,
      },
    },
    afterCallback: async (req, res, session) => {
      try {
        var ret = {};

        // The per-service token exchanges are independent, so run them
        // concurrently with Promise.allSettled: one slow or failing exchange
        // must neither delay nor abort the others. Each exchange keeps its
        // original `!(key in session) && enabled` guard, and a rejected
        // exchange is contained per-promise (allSettled never rejects) and
        // only logs instead of aborting the remaining exchanges.
        const exchanges = [];

        // Token exchange for XWiki
        if (!(xwiki.session_storage_key in session) && xwiki.enabled) {
          exchanges.push(
            fetchOIDCToken(session.access_token, xwiki.audience).then(
              (token) => {
                ret[xwiki.session_storage_key] = token;
              },
              (error) => {
                logger.error(`XWiki token exchange failed: ${error}`);
              },
            ),
          );
        }

        // Token exchange for Nextcloud (legacy)
        if (!(nextcloud.session_storage_key in session) && nextcloud.enabled) {
          exchanges.push(
            fetchOIDCToken(session.access_token, nextcloud.audience).then(
              (token) => {
                ret[nextcloud.session_storage_key] = token;
              },
              (error) => {
                logger.error(`Nextcloud token exchange failed: ${error}`);
              },
            ),
          );
        }

        // Token exchange for OpenCloud
        if (!(opencloud.session_storage_key in session) && opencloud.enabled) {
          exchanges.push(
            fetchOIDCToken(session.access_token, opencloud.audience).then(
              (token) => {
                ret[opencloud.session_storage_key] = token;
              },
              (error) => {
                logger.error(`OpenCloud token exchange failed: ${error}`);
              },
            ),
          );
        }

        // Token exchange for SOGo
        if (!(sogo.session_storage_key in session) && sogo.enabled) {
          exchanges.push(
            fetchOIDCToken(session.access_token, sogo.audience).then(
              (token) => {
                ret[sogo.session_storage_key] = token;
              },
              (error) => {
                logger.error(`SOGo token exchange failed: ${error}`);
              },
            ),
          );
        }

        // Token exchange for ILIAS
        if (!(ilias.session_storage_key in session) && ilias.enabled) {
          exchanges.push(
            fetchOIDCToken(session.access_token, ilias.audience).then(
              (token) => {
                ret[ilias.session_storage_key] = token;
              },
              (error) => {
                logger.error(`ILIAS token exchange failed: ${error}`);
              },
            ),
          );
        }

        // Token exchange for generic cloud storage (WebDAV)
        if (!(cloud.session_storage_key in session) && cloud.enabled) {
          exchanges.push(
            fetchOIDCToken(session.access_token, cloud.audience).then(
              (token) => {
                ret[cloud.session_storage_key] = token;
              },
              (error) => {
                logger.error(`Cloud token exchange failed: ${error}`);
              },
            ),
          );
        }

        const { payload } = await jose.jwtVerify(session.id_token, JWKS, {
          issuer: issuerBaseUrl,
        });
        let uid = payload[userUniqueMapper];

        if (!uid) {
          logger.warn(
            "Sorry can't find the preferred username/uuid, maybe the mapping is missing?",
          );
        }

        // Wait for every token exchange to settle before continuing. The
        // Matrix exchange below additionally depends on `uid`, so it stays
        // sequential after the settled batch.
        await Promise.allSettled(exchanges);

        if (!(matrix.session_storage_key in session) && matrix.enabled) {
          logger.debug("Fetching Matrix access_token");
          ret[matrix.session_storage_key] = await fetchMatrixToken(uid);
        }
      } catch (error) {
        logger.error("Error fetching tokens: " + error);
      }
      return { ...session, ...ret };
    },
  }),
);

app.use(cors(corsOptions));
app.use(cookieParser());
app.use(metricsMiddleware);
app.use(csrfProtection);
app.use(updateSessionState);

/**
 * Just a simple Endpoint to check if the service is there and for CORS testing
 */
app.get("/", function (req, res) {
  res.send("<p>Hello</p>");
});

app.get("/health", function (req, res) {
  res.json({ status: "ok" });
});

// Prometheus metrics — kept public and before auth so the monitoring stack
// can scrape it without a user session (mirrors the open /health endpoint).
app.get("/metrics", metricsHandler);

/**
 * @name /backchannel-logout
 * @desc
 * OpenID Connect Backchannel Logout implementation to delete the session from the store
 */
app.use("/backchannel-logout", authRateLimit, backchannelLogout);

/**
 * @name POST /nob/ai/summarize
 * @desc Rate-limited before the /nob proxy chain below (auth + CSRF), so the
 * AI-summary endpoint shares the auth-sensitive per-IP budget.
 */
app.post("/nob/ai/summarize", authRateLimit);

/**
 * @name /nob/
 * @desc
 * Proxy for the Nordeck Bot (or just the plain Matrix UserInfo Service in testing).
 * Adds the proper Authorization Header
 */
app.use(
  "/nob",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  csrfProtection.validate,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  refreshMatrixTokenIfNeeded,
  nob,
);

/**
 * @name /fs/
 * @desc
 * Proxy for Nextcloud (legacy upstream).
 * Adds the proper Authorization Header
 * @example PROPFIND http://ics.domain.test/fs/remote.php/dav/files/usera1/Photos
 */
app.use(
  "/fs",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  refreshOIDCTokenIfNeeded(nextcloud),
  fs,
);

/**
 * @name /oc/
 * @desc
 * Proxy for OpenCloud (openEDU primary file service).
 * Adds the proper Authorization Header via OIDC token exchange.
 * @example PROPFIND http://ics.domain.test/oc/dav/files/usera1/Photos
 */
app.use(
  "/oc",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  refreshOIDCTokenIfNeeded(opencloud),
  oc,
);

/**
 * @name /wiki/
 * @desc
 * Proxy for XWiki.
 * Adds the proper Authorization Header
 */
app.use(
  "/wiki",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  refreshOIDCTokenIfNeeded(xwiki),
  wiki,
);

/**
 * @name /sogo/
 * @desc
 * Proxy for SOGo Groupware (CalDAV, CardDAV, mail).
 * Adds the proper Authorization Header via OIDC token exchange.
 */
app.use(
  "/sogo",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  refreshOIDCTokenIfNeeded(sogo),
  sogoRoute,
);

/**
 * @name /ilias/
 * @desc
 * Proxy for ILIAS LMS (REST API, file upload/download).
 * Adds the proper Authorization Header via OIDC token exchange.
 */
app.use(
  "/ilias",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  // B1 SSO bridge: decode ID token so the route can derive the remote-user
  // identity (X-Remote-User) for ILIAS Apache-auth.
  oidcVerifyDecodeIdentityToken(attemptSilentLogin),
  refreshOIDCTokenIfNeeded(ilias),
  iliasRoute,
);

/**
 * @name /nextcloud/
 * @desc
 * Proxy for Nextcloud (openEDU file service).
 * Adds the proper Authorization Header via OIDC token exchange.
 */
app.use(
  "/nextcloud",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  refreshOIDCTokenIfNeeded(nextcloud),
  ncRoute,
);

/**
 * @name /cloud/webdav/
 * @desc
 * Generic cloud-storage WebDAV proxy (openEDU file service).
 * Backend is switchable via CLOUD_BACKEND ('opencloud' | 'nextcloud').
 * Adds the proper Authorization Header via OIDC token exchange.
 * @example PROPFIND http://ics.domain.test/cloud/webdav/dav/files/usera1/Photos
 */
app.use(
  "/cloud/webdav",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  refreshOIDCTokenIfNeeded(cloud),
  webdav,
);

/**
 * @name /navigation.json
 * @desc
 * Proxy to the portal for global Navigation Data.
 * Adds the proper Authorization Header
 */
app.use(
  "/navigation.json",
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  oidcVerifyDecodeIdentityToken(attemptSilentLogin),
  navigation,
);

/**
 * @name /silent
 * @desc
 * Performs a "silent login", eg logs the user into the intercom service without interaction
 * if the user is already logged in to keycloak.
 */
app.use(
  "/silent",
  authRateLimit,
  attemptSilentLogin(),
  oidcVerifyDecodeAccessToken(attemptSilentLogin),
  silent,
);

/**
 * @name /uuid
 * @desc returns the unique identifier claim of the logged in user
 */
app.use(
  "/uuid",
  authRateLimit,
  requiresAuth(),
  refreshIntercomTokenIfNeeded,
  oidcVerifyDecodeIdentityToken(attemptSilentLogin),
  uuid,
);

module.exports = app;

/* Only bind the port when run directly so jest's supertest mounts of the
 * routers don't open sockets (server.listen stays guarded by require.main). */
if (require.main === module) {
  var server = app.listen(process.env.PORT, function () {
    var host = server.address().address;
    var port = server.address().port;
    logger.info(`Intercom app listening at http://${host}:${port}`);
  });

  /* Graceful shutdown: stop accepting, drain in-flight requests, then exit 0;
   * a second signal (or falling past the drain window) force-exits 1. */
  let draining = false;
  function shutdown(signal) {
    if (draining) {
      logger.warn(`Second ${signal} received, forcing exit`);
      return process.exit(1);
    }
    draining = true;
    logger.info(`${signal} received, draining in-flight requests`);
    server.close(() => {
      if (redisClient && typeof redisClient.quit === "function") {
        try {
          Promise.resolve(redisClient.quit()).catch(() => {});
        } catch (err) {
          /* client already closed — best-effort quit */
        }
      }
      logger.info("Drain complete, exiting");
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
