/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEduSuite Contributors
 *
 * Unit tests for middlewares/tokenRenewal.js: the BFF refresh window for the
 * intercom access token (express-openid-connect `req.oidc.accessToken`), the
 * token-exchange renewal of the per-integration OIDC tokens and the Matrix
 * appservice login. ../utils and ../config are mocked the same way as in
 * middlewares.test.js; the clock is frozen with jest fake timers so the 60 s
 * clock-skew margin can be exercised exactly, including its boundary.
 */

/**
 * Load the middleware module with mocks for ../utils and ../config.
 */
function loadTokenRenewal({ utils, config }) {
  jest.resetModules();
  jest.doMock("../utils", () => utils);
  jest.doMock("../config", () => config);
  return require("../middlewares/tokenRenewal");
}

function fakeLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
}

function fakeUtils(overrides = {}) {
  const logger = fakeLogger();
  return {
    verifyJWT: jest.fn(),
    JWKS: { key: "jwks" },
    fetchOIDCToken: jest.fn(),
    fetchMatrixToken: jest.fn(),
    redisClient: { set: jest.fn().mockResolvedValue("OK") },
    logger,
    ...overrides,
  };
}

const baseConfig = {
  issuerBaseUrl: "https://id.example.com/realms/master",
  userUniqueMapper: "openedusuite_useruuid",
  matrix: {
    name: "Matrix",
    enabled: true,
    url: "https://matrix.example.org",
    appServiceSecret: "as",
    session_storage_key: "matrix_access_token",
  },
};

const opencloud = {
  name: "OpenCloud",
  enabled: true,
  session_storage_key: "oc_access_token",
  audience: "aud-oc",
};

/** Fixed "now" for the frozen clock: 2026-01-15T12:00:00Z. */
const NOW_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
const nowSeconds = () => Math.floor(Date.now() / 1000);

const jwtError = (code, message = code) =>
  Object.assign(new Error(message), { code });

/**
 * Stand-in for express-openid-connect's `req.oidc.accessToken` (lib/context.js):
 * a snapshot carrying `expires_in` — whole seconds until `exp`, never negative,
 * exactly like openid-client's TokenSet — plus an `isExpired()` that takes no
 * argument and flips to true once `expires_in` reaches 0. `secondsLeft` is
 * measured against the (faked) clock when the token is handed out, so the
 * snapshot ages exactly like the TokenSet rebuilt from the session on every
 * request.
 */
function fakeAccessToken({
  access_token = "intercom-current",
  secondsLeft,
  refresh = jest.fn(),
} = {}) {
  const expiresAt = nowSeconds() + secondsLeft;
  const token = {
    access_token,
    token_type: "Bearer",
    get expires_in() {
      return Math.max(expiresAt - nowSeconds(), 0);
    },
    refresh,
  };
  token.isExpired = jest.fn(() => token.expires_in === 0);
  return token;
}

function intercomRequest(accessToken, access_token = "intercom-current") {
  return { appSession: { access_token }, oidc: { accessToken } };
}

const defaultOidcSession = {
  oc_access_token: "oc-current",
  access_token: "intercom-subject",
};

function oidcRequest(appSession = { ...defaultOidcSession }) {
  return { appSession };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW_MS });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("middlewares/tokenRenewal clock-skew margin", () => {
  test("is a named, exported 60 s constant", () => {
    const mw = loadTokenRenewal({ utils: fakeUtils(), config: baseConfig });
    expect(mw.CLOCK_SKEW_MARGIN_SECONDS).toBe(60);
  });

  test("is shared by the intercom and the integration token refresh paths", async () => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const margin = mw.CLOCK_SKEW_MARGIN_SECONDS;

    // Intercom token: isExpired() is false but only `margin` seconds are left.
    const refresh = jest.fn().mockResolvedValue({ access_token: "intercom-fresh" });
    const accessToken = fakeAccessToken({ secondsLeft: margin, refresh });
    await mw.refreshIntercomTokenIfNeeded(
      intercomRequest(accessToken),
      {},
      jest.fn()
    );
    expect(refresh).toHaveBeenCalledTimes(1);

    // Integration token: verifyJWT accepts it, but exp is only `margin` seconds away.
    utils.verifyJWT.mockResolvedValue({ exp: nowSeconds() + margin });
    utils.fetchOIDCToken.mockResolvedValue("oc-fresh");
    const req = oidcRequest();
    await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, jest.fn());
    expect(utils.fetchOIDCToken).toHaveBeenCalledTimes(1);
    expect(req.appSession.oc_access_token).toBe("oc-fresh");
  });
});

describe("middlewares/tokenRenewal refreshIntercomTokenIfNeeded", () => {
  test.each([
    ["no req.oidc at all", { appSession: { access_token: "intercom-current" } }],
    [
      "req.oidc.accessToken undefined (ID-token-only session)",
      { appSession: { access_token: "intercom-current" }, oidc: { accessToken: undefined } },
    ],
  ])("no session (%s): nothing to refresh, nothing failed, next() once", async (_case, req) => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const next = jest.fn();
    await mw.refreshIntercomTokenIfNeeded(req, {}, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.appSession.access_token).toBe("intercom-current");
    expect(utils.logger.error).not.toHaveBeenCalled();
    expect(utils.logger.debug).toHaveBeenCalledWith(
      "No ICS access_token in session, nothing to refresh"
    );
  });

  test("fresh token (5 min left): isExpired() is consulted, nothing is refreshed", async () => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const accessToken = fakeAccessToken({ secondsLeft: 300 });
    const req = intercomRequest(accessToken);
    const next = jest.fn();
    await mw.refreshIntercomTokenIfNeeded(req, {}, next);
    expect(accessToken.isExpired).toHaveBeenCalledTimes(1);
    expect(accessToken.isExpired.mock.results[0].value).toBe(false);
    expect(accessToken.refresh).not.toHaveBeenCalled();
    expect(req.appSession.access_token).toBe("intercom-current");
    expect(utils.logger.debug).not.toHaveBeenCalled();
    expect(utils.logger.error).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["61 s left, just outside the window", 61, false],
    ["exactly 60 s left, on the window boundary", 60, true],
    ["30 s left, inside the window while isExpired() is still false", 30, true],
    ["0 s left, already expired", 0, true],
    ["5 s past exp", -5, true],
  ])("token with %s (%d s) -> refreshed: %s", async (_case, secondsLeft, expectRefresh) => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const refresh = jest.fn().mockResolvedValue({ access_token: "intercom-fresh" });
    const accessToken = fakeAccessToken({ secondsLeft, refresh });
    const req = intercomRequest(accessToken);
    const next = jest.fn();

    expect(accessToken.isExpired()).toBe(secondsLeft <= 0);
    await mw.refreshIntercomTokenIfNeeded(req, {}, next);

    expect(refresh).toHaveBeenCalledTimes(expectRefresh ? 1 : 0);
    expect(req.appSession.access_token).toBe(
      expectRefresh ? "intercom-fresh" : "intercom-current"
    );
    expect(utils.logger.debug).toHaveBeenCalledTimes(expectRefresh ? 1 : 0);
    if (expectRefresh) {
      expect(utils.logger.debug).toHaveBeenCalledWith(
        "Refreshing ICS access_token (expired or within the %ds clock-skew margin)",
        60
      );
    }
    expect(utils.logger.error).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("the window is evaluated against the live clock: 90 s is fresh now and refreshed 31 s later", async () => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const refresh = jest.fn().mockResolvedValue({ access_token: "intercom-fresh" });
    const accessToken = fakeAccessToken({ secondsLeft: 90, refresh });
    const req = intercomRequest(accessToken);
    const next = jest.fn();

    expect(Date.now()).toBe(NOW_MS);
    expect(accessToken.expires_in).toBe(90);
    await mw.refreshIntercomTokenIfNeeded(req, {}, next);
    expect(refresh).not.toHaveBeenCalled();
    expect(req.appSession.access_token).toBe("intercom-current");

    jest.setSystemTime(NOW_MS + 31_000);
    expect(accessToken.expires_in).toBe(59);
    expect(accessToken.isExpired()).toBe(false);
    await mw.refreshIntercomTokenIfNeeded(req, {}, next);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(req.appSession.access_token).toBe("intercom-fresh");
    expect(utils.logger.error).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("renewal failure: refresh() rejecting is logged, the old token is kept, next() once", async () => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const refresh = jest.fn().mockRejectedValue(new Error("refresh_token revoked"));
    const accessToken = fakeAccessToken({ secondsLeft: 0, refresh });
    const req = intercomRequest(accessToken);
    const next = jest.fn();

    await expect(
      mw.refreshIntercomTokenIfNeeded(req, {}, next)
    ).resolves.toBeUndefined();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(req.appSession.access_token).toBe("intercom-current");
    expect(utils.logger.error).toHaveBeenCalledWith(
      "Refreshing ICS expired access_token failed"
    );
    expect(utils.logger.debug).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("middlewares/tokenRenewal refreshOIDCTokenIfNeeded", () => {
  test("no session and integration disabled: skips without verifying or fetching", async () => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest({ access_token: "intercom-subject" });
    const next = jest.fn();
    await mw.refreshOIDCTokenIfNeeded({ ...opencloud, enabled: false })(
      req,
      {},
      next
    );
    expect(utils.verifyJWT).not.toHaveBeenCalled();
    expect(utils.fetchOIDCToken).not.toHaveBeenCalled();
    expect(req.appSession.oc_access_token).toBeUndefined();
    expect(utils.logger.debug).toHaveBeenCalledWith(
      "%s access_token not found in session, and integration is not enabled. Not fetching new token.",
      "OpenCloud"
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("no session but enabled: jose rejects the missing token (ERR_JWS_INVALID); first token fetched", async () => {
    const utils = fakeUtils();
    utils.verifyJWT.mockRejectedValue(
      jwtError("ERR_JWS_INVALID", "Compact JWS must be a string or Uint8Array")
    );
    utils.fetchOIDCToken.mockResolvedValue("oc-fresh");
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest({ access_token: "intercom-subject" });
    const next = jest.fn();

    await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next);

    expect(utils.verifyJWT).toHaveBeenCalledWith(
      undefined,
      baseConfig.issuerBaseUrl,
      utils.JWKS
    );
    expect(utils.fetchOIDCToken).toHaveBeenCalledWith("intercom-subject", "aud-oc");
    expect(req.appSession.oc_access_token).toBe("oc-fresh");
    expect(utils.logger.warn).toHaveBeenCalledWith(
      "%s access_token expired, refreshing",
      "OpenCloud"
    );
    expect(utils.logger.info).toHaveBeenCalledWith(
      "%s access_token refreshed successfully",
      "OpenCloud"
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["5 min", 300],
    ["61 s, just outside the window", 61],
  ])("fresh token (exp in %s): verified and kept, no exchange", async (_case, secondsLeft) => {
    const utils = fakeUtils();
    utils.verifyJWT.mockResolvedValue({ sub: "u1", exp: nowSeconds() + secondsLeft });
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest();
    const next = jest.fn();

    await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next);

    expect(utils.verifyJWT).toHaveBeenCalledWith(
      "oc-current",
      baseConfig.issuerBaseUrl,
      utils.JWKS
    );
    expect(utils.fetchOIDCToken).not.toHaveBeenCalled();
    expect(req.appSession.oc_access_token).toBe("oc-current");
    expect(utils.logger.debug).toHaveBeenCalledWith("%s access_token is valid", "OpenCloud");
    expect(utils.logger.warn).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["exactly 60 s, on the window boundary", 60],
    ["30 s, inside the window", 30],
    ["1 s, about to expire", 1],
  ])("expiring token (exp in %s): exchanged although verifyJWT accepted it", async (_case, secondsLeft) => {
    const utils = fakeUtils();
    utils.verifyJWT.mockResolvedValue({ sub: "u1", exp: nowSeconds() + secondsLeft });
    utils.fetchOIDCToken.mockResolvedValue("oc-fresh");
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest();
    const next = jest.fn();

    await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next);

    expect(utils.fetchOIDCToken).toHaveBeenCalledWith("intercom-subject", "aud-oc");
    expect(req.appSession.oc_access_token).toBe("oc-fresh");
    expect(utils.logger.warn).toHaveBeenCalledWith(
      "%s access_token expires within %d s, refreshing",
      "OpenCloud",
      60
    );
    expect(utils.logger.info).toHaveBeenCalledWith(
      "%s access_token refreshed successfully",
      "OpenCloud"
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("verified token without a numeric exp claim is kept: no refresh decision is possible", async () => {
    const utils = fakeUtils();
    utils.verifyJWT.mockResolvedValue({ sub: "u1" });
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest();
    const next = jest.fn();

    await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next);

    expect(utils.fetchOIDCToken).not.toHaveBeenCalled();
    expect(req.appSession.oc_access_token).toBe("oc-current");
    expect(utils.logger.debug).toHaveBeenCalledWith("%s access_token is valid", "OpenCloud");
    expect(next).toHaveBeenCalledTimes(1);
  });

  test.each(["ERR_JWT_EXPIRED", "ERR_JWS_INVALID"])(
    "verifyJWT failing with %s: exchanged against the intercom subject token",
    async (code) => {
      const utils = fakeUtils();
      utils.verifyJWT.mockRejectedValue(jwtError(code));
      utils.fetchOIDCToken.mockResolvedValue("oc-fresh");
      const mw = loadTokenRenewal({ utils, config: baseConfig });
      const req = oidcRequest();
      const next = jest.fn();

      await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next);

      expect(utils.fetchOIDCToken).toHaveBeenCalledWith("intercom-subject", "aud-oc");
      expect(req.appSession.oc_access_token).toBe("oc-fresh");
      expect(utils.logger.warn).toHaveBeenCalledWith(
        "%s access_token expired, refreshing",
        "OpenCloud"
      );
      expect(utils.logger.error).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    }
  );

  test("renewal failure (exchange yields no token, as utils/keycloak does on HTTP errors): token kept", async () => {
    const utils = fakeUtils();
    utils.verifyJWT.mockRejectedValue(jwtError("ERR_JWT_EXPIRED"));
    utils.fetchOIDCToken.mockResolvedValue(undefined);
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest();
    const next = jest.fn();

    await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next);

    expect(utils.fetchOIDCToken).toHaveBeenCalledWith("intercom-subject", "aud-oc");
    expect(req.appSession.oc_access_token).toBe("oc-current");
    expect(utils.logger.error).toHaveBeenCalledWith(
      "%s access_token refresh returned no token, keeping the cached one",
      "OpenCloud"
    );
    expect(utils.logger.info).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("renewal failure (exchange rejects): logged, not re-thrown, cached token kept, next() once", async () => {
    const utils = fakeUtils();
    utils.verifyJWT.mockRejectedValue(jwtError("ERR_JWT_EXPIRED"));
    utils.fetchOIDCToken.mockRejectedValue(new Error("token endpoint down"));
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest();
    const next = jest.fn();

    await expect(
      mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next)
    ).resolves.toBeUndefined();

    expect(utils.fetchOIDCToken).toHaveBeenCalledTimes(1);
    expect(req.appSession.oc_access_token).toBe("oc-current");
    expect(utils.logger.error).toHaveBeenCalledWith(
      "%s access_token refresh failed, keeping the cached one",
      "OpenCloud"
    );
    expect(utils.logger.info).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("verifyJWT failing for another reason (issuer mismatch): warns, keeps the token, no exchange", async () => {
    const utils = fakeUtils();
    utils.verifyJWT.mockRejectedValue(
      jwtError("ERR_JWT_CLAIM_VALIDATION_FAILED", "unexpected iss claim value")
    );
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest();
    const next = jest.fn();

    await mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next);

    expect(utils.fetchOIDCToken).not.toHaveBeenCalled();
    expect(req.appSession.oc_access_token).toBe("oc-current");
    expect(utils.logger.warn).toHaveBeenCalledWith(
      "%s access_token could not be verified (%s), keeping the cached token",
      "OpenCloud",
      "ERR_JWT_CLAIM_VALIDATION_FAILED"
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("verifyJWT throwing a non-Error does not escape the middleware", async () => {
    const utils = fakeUtils();
    utils.verifyJWT.mockRejectedValue("boom");
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = oidcRequest();
    const next = jest.fn();

    await expect(
      mw.refreshOIDCTokenIfNeeded(opencloud)(req, {}, next)
    ).resolves.toBeUndefined();

    expect(utils.fetchOIDCToken).not.toHaveBeenCalled();
    expect(utils.logger.warn).toHaveBeenCalledWith(
      "%s access_token could not be verified (%s), keeping the cached token",
      "OpenCloud",
      undefined
    );
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("middlewares/tokenRenewal refreshMatrixTokenIfNeeded", () => {
  test("integration disabled: no fetch, next() once", async () => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({
      utils,
      config: { ...baseConfig, matrix: { ...baseConfig.matrix, enabled: false } },
    });
    const req = { appSession: { matrix_access_token: undefined } };
    const next = jest.fn();
    await mw.refreshMatrixTokenIfNeeded(req, {}, next);
    expect(utils.fetchMatrixToken).not.toHaveBeenCalled();
    expect(utils.logger.debug).toHaveBeenCalledWith(
      "%s integration is not enabled, not fetching new token.",
      "Matrix"
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("no token in session: fetches one for the mapped entryUUID and stores it", async () => {
    const utils = fakeUtils();
    utils.fetchMatrixToken.mockResolvedValue("matrix-token");
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = {
      appSession: { matrix_access_token: undefined },
      decodedAccessToken: { openedusuite_useruuid: "UUID-1" },
    };
    const next = jest.fn();
    await mw.refreshMatrixTokenIfNeeded(req, {}, next);
    expect(utils.fetchMatrixToken).toHaveBeenCalledWith("UUID-1");
    expect(req.appSession.matrix_access_token).toBe("matrix-token");
    expect(utils.logger.info).toHaveBeenCalledWith(
      "Fetched new %s access_token successfully",
      "Matrix"
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  test("fresh token cached in the session: no fetch, next() once", async () => {
    const utils = fakeUtils();
    const mw = loadTokenRenewal({ utils, config: baseConfig });
    const req = {
      appSession: { matrix_access_token: "matrix-token" },
      decodedAccessToken: { openedusuite_useruuid: "UUID-1" },
    };
    const next = jest.fn();
    await mw.refreshMatrixTokenIfNeeded(req, {}, next);
    expect(utils.fetchMatrixToken).not.toHaveBeenCalled();
    expect(req.appSession.matrix_access_token).toBe("matrix-token");
    expect(next).toHaveBeenCalledTimes(1);
  });
});
