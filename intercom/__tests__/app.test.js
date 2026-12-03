const request = require('supertest');

// Hoisted so the top-level metrics describe can reach the app instance
// booted by the 'Express app' beforeAll.
let app;

describe('Express app', () => {
  beforeAll(() => {
    jest.resetModules();
    process.env.ISSUER_BASE_URL = 'http://keycloak.test:8080/auth/realms/test';
    process.env.ORIGIN_REGEX = '.*';
    process.env.BASE_URL = 'http://ics.test:8080';
    process.env.CLIENT_ID = 'test-client';
    process.env.CLIENT_SECRET = 'test-secret';
    process.env.SECRET = 'a'.repeat(32);
    process.env.LOG_LEVEL = 'silent';
    process.env.ENABLE_SESSION_COOKIE = 'true';
    process.env.OC_ENABLED = 'true';
    process.env.OC_URL = 'https://opencloud.example.com';

    app = require('../app');
  });

  describe('public endpoints (no auth)', () => {
    test('GET / returns 200 with Hello', async () => {
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.text).toContain('Hello');
    });

    test('GET /health returns 200 with status ok', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
    });
  });

  describe('protected endpoints reject unauthenticated requests', () => {
    test('GET /oc requires auth (returns non-200)', async () => {
      const res = await request(app).get('/oc');
      expect(res.status).not.toBe(200);
    });

    test('GET /sogo requires auth (returns non-200)', async () => {
      const res = await request(app).get('/sogo');
      expect(res.status).not.toBe(200);
    });

    test('GET /ilias requires auth (returns non-200)', async () => {
      const res = await request(app).get('/ilias');
      expect(res.status).not.toBe(200);
    });

    test('GET /wiki requires auth (returns non-200)', async () => {
      const res = await request(app).get('/wiki');
      expect(res.status).not.toBe(200);
    });

    test('GET /fs requires auth (returns non-200)', async () => {
      const res = await request(app).get('/fs');
      expect(res.status).not.toBe(200);
    });

    test('GET /uuid requires auth (returns non-200)', async () => {
      const res = await request(app).get('/uuid');
      expect(res.status).not.toBe(200);
    });

    test('GET /navigation.json requires auth (returns non-200)', async () => {
      const res = await request(app).get('/navigation.json');
      expect(res.status).not.toBe(200);
    });
  });
});

  describe('metrics endpoint (no auth)', () => {
    test('GET /metrics returns the prometheus text format', async () => {
      const res = await request(app).get('/metrics');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/plain/);
      expect(res.text).toContain('intercom_http_requests_total');
      expect(res.text).toContain('intercom_http_request_duration_seconds');
      expect(res.text).toContain('intercom_proxy_requests_total');
      expect(res.text).toContain('intercom_redis_connected');
    });

    test('GET /metrics does not require auth and is not counted itself', async () => {
      const res1 = await request(app).get('/metrics');
      expect(res1.status).toBe(200);
      // no /metrics route label may ever be recorded
      expect(res1.text).not.toMatch(/intercom_http_requests_total\{[^}]*route="\/metrics"/);
    });
  });

describe('dotenv loading', () => {
  const originalDotenvPath = process.env.DOTENV_PATH;
  let dotenvConfig;

  const bootApp = () => {
    jest.isolateModules(() => {
      require('../app');
    });
  };

  beforeEach(() => {
    dotenvConfig = jest.fn();
    // dotenv is stubbed so no env file is read from disk (the suite relies on
    // __tests__/setup.js instead); ./utils is stubbed because it opens the
    // Redis connection and the remote JWKS on import, which would leak
    // sockets when the app is booted repeatedly.
    jest.doMock('dotenv', () => ({ config: dotenvConfig }));
    jest.doMock('../utils', () => ({
      fetchMatrixToken: jest.fn(),
      fetchOIDCToken: jest.fn(),
      JWKS: {},
      // express-openid-connect promisifies the session store methods when the
      // auth middleware is built, so the stub has to expose them.
      redisStore: {
        get: jest.fn(() => Promise.resolve()),
        set: jest.fn(() => Promise.resolve()),
        destroy: jest.fn(() => Promise.resolve()),
      },
      redisClient: null,
      logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
      metricsMiddleware: (req, res, next) => next(),
      metricsHandler: (req, res) => res.end(),
    }));
  });

  afterEach(() => {
    jest.dontMock('dotenv');
    jest.dontMock('../utils');
    if (originalDotenvPath === undefined) {
      delete process.env.DOTENV_PATH;
    } else {
      process.env.DOTENV_PATH = originalDotenvPath;
    }
  });

  test('defaults to ./.env.prod when DOTENV_PATH is unset', () => {
    delete process.env.DOTENV_PATH;
    bootApp();
    expect(dotenvConfig).toHaveBeenCalledTimes(1);
    expect(dotenvConfig).toHaveBeenCalledWith({ path: './.env.prod' });
  });

  test('reads the env file named by DOTENV_PATH instead', () => {
    process.env.DOTENV_PATH = '/etc/intercom/intercom.env';
    bootApp();
    expect(dotenvConfig).toHaveBeenCalledTimes(1);
    expect(dotenvConfig).toHaveBeenCalledWith({ path: '/etc/intercom/intercom.env' });
  });
});

describe('auth-sensitive routes are rate limited (app.js mount)', () => {
  const originalMax = process.env.INTERCOM_RATE_LIMIT_MAX;
  const originalWindow = process.env.INTERCOM_RATE_LIMIT_WINDOW_MS;
  let limitedApp;
  let ipCounter = 0;

  beforeAll(() => {
    jest.resetModules();
    process.env.ISSUER_BASE_URL = 'http://keycloak.test:8080/auth/realms/test';
    process.env.ORIGIN_REGEX = '.*';
    process.env.BASE_URL = 'http://ics.test:8080';
    process.env.CLIENT_ID = 'test-client';
    process.env.CLIENT_SECRET = 'test-secret';
    process.env.SECRET = 'a'.repeat(32);
    process.env.LOG_LEVEL = 'silent';
    process.env.ENABLE_SESSION_COOKIE = 'true';
    process.env.OC_ENABLED = 'true';
    process.env.OC_URL = 'https://opencloud.example.com';
    // Low budget so the mount can be exercised with three requests per route.
    process.env.INTERCOM_RATE_LIMIT_MAX = '2';
    process.env.INTERCOM_RATE_LIMIT_WINDOW_MS = '60000';

    limitedApp = require('../app');
    // supertest connects from 127.0.0.1; trust proxy lets every test case
    // simulate a distinct client IP via X-Forwarded-For.
    limitedApp.set('trust proxy', true);
  });

  afterAll(() => {
    if (originalMax === undefined) {
      delete process.env.INTERCOM_RATE_LIMIT_MAX;
    } else {
      process.env.INTERCOM_RATE_LIMIT_MAX = originalMax;
    }
    if (originalWindow === undefined) {
      delete process.env.INTERCOM_RATE_LIMIT_WINDOW_MS;
    } else {
      process.env.INTERCOM_RATE_LIMIT_WINDOW_MS = originalWindow;
    }
  });

  const nextIp = () => {
    ipCounter += 1;
    return `198.51.100.${ipCounter}`;
  };

  test('GET /health and GET /metrics stay unlimited', async () => {
    for (let i = 0; i < 5; i += 1) {
      const health = await request(limitedApp).get('/health');
      expect(health.status).toBe(200);
      expect(health.body).toEqual({ status: 'ok' });

      const metrics = await request(limitedApp).get('/metrics');
      expect(metrics.status).toBe(200);
      expect(metrics.text).toContain('intercom_http_requests_total');
    }
  });

  test.each([
    ['post', '/backchannel-logout'],
    ['get', '/silent'],
    ['get', '/uuid'],
    ['post', '/nob/ai/summarize'],
  ])('%s %s returns 429 once the per-IP budget is used up', async (method, url) => {
    const ip = nextIp();
    const send = () => request(limitedApp)[method](url).set('X-Forwarded-For', ip);

    // Under the limit: the route behaves exactly as before.
    const first = await send();
    const second = await send();
    expect(first.status).not.toBe(429);
    expect(second.status).not.toBe(429);

    // Over the limit: rejected with 429 before any auth work happens.
    const third = await send();
    expect(third.status).toBe(429);
    expect(third.headers['retry-after']).toMatch(/^\d+$/);
    expect(third.body.error).toMatch(/too many requests/i);
  });
});
