/**
 * SPDX-License-Identifier: AGPL-3.0-only
 * SPDX-FileCopyrightText: 2026 openEDU Team
 *
 * Backchannel logout (routes/backchannelLogout.js): signs a real logout_token
 * with a real RS256 key and verifies the route deletes the Redis sessions.
 */
const express = require("express");
const request = require("supertest");
const jose = require("jose");

const ISSUER = "http://keycloak.test:8080/auth/realms/test";

describe("routes/backchannelLogout", () => {
  let redisClient;
  let logger;
  let privateKey;

  beforeEach(async () => {
    jest.resetModules();

    const { privateKey: pk, publicKey } = await jose.generateKeyPair("RS256");
    privateKey = pk;
    const jwk = await jose.exportJWK(publicKey);
    jwk.kid = "test-key";
    jwk.alg = "RS256";
    const JWKS = jose.createLocalJWKSet({ keys: [jwk] });

    redisClient = {
      get: jest.fn((key, cb) => cb(null, "cookie-id-42")),
      del: jest.fn().mockResolvedValue(1),
    };
    logger = {
      info: jest.fn(),
      error: jest.fn(),
      warn: jest.fn(),
      debug: jest.fn(),
    };

    jest.doMock("../config", () => ({ issuerBaseUrl: ISSUER }));
    jest.doMock("../utils", () => ({ JWKS, redisClient, logger }));
  });

  function loadRoute() {
    const logout = require("../routes/backchannelLogout");
    const app = express();
    app.use(express.json());
    app.use("/backchannel-logout", logout);
    return app;
  }

  async function signLogoutToken({ issuer = ISSUER, kid = "test-key", jti, issuedAt } = {}) {
    const signer = new jose.SignJWT({ sid: "sess-abc", aud: "test-client" });
    if (jti) {
      signer.setJti(jti);
    }
    signer
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer)
      .setExpirationTime("5s");
    if (issuedAt !== undefined) {
      signer.setIssuedAt(issuedAt);
    } else {
      signer.setIssuedAt();
    }
    return signer.sign(privateKey);
  }

  test("verifies the logout token and deletes both redis session keys", async () => {
    const app = loadRoute();
    const res = await request(app)
      .post("/backchannel-logout")
      .send({ logout_token: await signLogoutToken() });
    expect(res.status).toBe(200);
    expect(res.text).toBe("Done");

    expect(redisClient.get).toHaveBeenCalledWith("sess-abc", expect.any(Function));
    // get() resolves the session cookie id; both that session key (prefixed
    // "sess:") and the sid key itself are removed.
    expect(redisClient.del).toHaveBeenCalledWith("sess:cookie-id-42");
    expect(redisClient.del).toHaveBeenCalledWith("sess-abc");
    expect(logger.info).toHaveBeenCalledWith("Backchannel logout");
  });

  test("accepts a first valid token with a jti and returns 200 'Done'", async () => {
    const app = loadRoute();
    const res = await request(app)
      .post("/backchannel-logout")
      .send({ logout_token: await signLogoutToken({ jti: "jti-first" }) });
    expect(res.status).toBe(200);
    expect(res.text).toBe("Done");
    expect(redisClient.get).toHaveBeenCalledWith("sess-abc", expect.any(Function));
    expect(redisClient.del).toHaveBeenCalledWith("sess:cookie-id-42");
    expect(redisClient.del).toHaveBeenCalledWith("sess-abc");
  });

  test("rejects a replayed token with the same jti before deleting the session again", async () => {
    const app = loadRoute();
    const logoutToken = await signLogoutToken({ jti: "jti-replay" });

    const first = await request(app)
      .post("/backchannel-logout")
      .send({ logout_token: logoutToken });
    expect(first.status).toBe(200);
    expect(first.text).toBe("Done");

    // Fresh spy state so we can prove the replay is rejected BEFORE any
    // session lookup / deletion happens.
    redisClient.get.mockClear();
    redisClient.del.mockClear();

    const second = await request(app)
      .post("/backchannel-logout")
      .send({ logout_token: logoutToken });
    expect(second.status).toBe(400);
    expect(second.body).toEqual({ error: "invalid_request" });
    expect(redisClient.get).not.toHaveBeenCalled();
    expect(redisClient.del).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("Backchannel logout token replay detected");
  });

  test("rejects a token issued beyond the accepted maxTokenAge window", async () => {
    const app = loadRoute();
    const res = await request(app)
      .post("/backchannel-logout")
      .send({
        logout_token: await signLogoutToken({
          jti: "jti-expired",
          issuedAt: Math.floor(Date.now() / 1000) - 30,
        }),
      });
    expect(res.status).toBe(400);
    expect(res.text).toBe("Bad request");
    expect(redisClient.del).not.toHaveBeenCalled();
  });

  test("uses INTERCOM_LOGOUT_TOKEN_MAX_AGE to configure the accepted window", async () => {
    process.env.INTERCOM_LOGOUT_TOKEN_MAX_AGE = "2 seconds";
    try {
      const app = loadRoute();
      // Issued 5s ago: fine with the default 10s window, but outside the
      // configured 2s window, so jwtVerify must reject it.
      const res = await request(app)
        .post("/backchannel-logout")
        .send({
          logout_token: await signLogoutToken({
            jti: "jti-window",
            issuedAt: Math.floor(Date.now() / 1000) - 5,
          }),
        });
      expect(res.status).toBe(400);
      expect(res.text).toBe("Bad request");
      expect(redisClient.del).not.toHaveBeenCalled();
    } finally {
      delete process.env.INTERCOM_LOGOUT_TOKEN_MAX_AGE;
    }
  });

  test("rejects a token signed by an unknown key", async () => {
    const app = loadRoute();
    const res = await request(app)
      .post("/backchannel-logout")
      .send({ logout_token: await signLogoutToken({ kid: "other-key" }) });
    expect(res.status).toBe(400);
    expect(res.text).toBe("Bad request");
    expect(redisClient.del).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      "Backchannel logout token verification failed",
    );
  });

  test("rejects a token with a foreign issuer", async () => {
    const app = loadRoute();
    const res = await request(app)
      .post("/backchannel-logout")
      .send({
        logout_token: await signLogoutToken({ issuer: "http://evil.example.com/realms/x" }),
      });
    expect(res.status).toBe(400);
    expect(redisClient.del).not.toHaveBeenCalled();
  });
});
