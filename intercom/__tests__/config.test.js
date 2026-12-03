describe('config', () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...OLD_ENV };
    delete process.env.OC_ENABLED;
    delete process.env.OC_URL;
    delete process.env.OC_AUDIENCE;
    delete process.env.SOGO_ENABLED;
    delete process.env.SOGO_URL;
    delete process.env.SOGO_AUDIENCE;
    delete process.env.ILIAS_ENABLED;
    delete process.env.ILIAS_URL;
    delete process.env.ILIAS_AUDIENCE;
    delete process.env.XWIKI_ENABLED;
    delete process.env.XWIKI_URL;
    delete process.env.XWIKI_AUDIENCE;
    delete process.env.NC_ENABLED;
    delete process.env.NC_URL;
    delete process.env.NC_AUDIENCE;
    delete process.env.CLOUD_ENABLED;
    delete process.env.CLOUD_URL;
    delete process.env.CLOUD_AUDIENCE;
    delete process.env.CLOUD_BACKEND;
    delete process.env.ORIGIN_REGEX;
    delete process.env.LOG_LEVEL;
    delete process.env.ENABLE_SESSION_COOKIE;
    delete process.env.MATRIX_ENABLED;
  });

  afterAll(() => {
    process.env = OLD_ENV;
  });

  describe('default values', () => {
    test('opencloud defaults to disabled when OC_ENABLED is not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { opencloud } = require('../config');
      expect(opencloud.enabled).toBe(false);
    });

    test('opencloud.audience defaults to openedusuite-opencloud', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { opencloud } = require('../config');
      expect(opencloud.audience).toBe('openedusuite-opencloud');
    });

    test('opencloud.url is undefined when not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { opencloud } = require('../config');
      expect(opencloud.url).toBeUndefined();
    });

    test('sogo defaults to disabled when SOGO_ENABLED is not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { sogo } = require('../config');
      expect(sogo.enabled).toBe(false);
    });

    test('sogo.audience defaults to openedusuite-sogo', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { sogo } = require('../config');
      expect(sogo.audience).toBe('openedusuite-sogo');
    });

    test('ilias defaults to disabled when ILIAS_ENABLED is not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { ilias } = require('../config');
      expect(ilias.enabled).toBe(false);
    });

    test('ilias.audience defaults to openedusuite-ilias', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { ilias } = require('../config');
      expect(ilias.audience).toBe('openedusuite-ilias');
    });

    test('xwiki defaults to disabled when XWIKI_ENABLED is not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { xwiki } = require('../config');
      expect(xwiki.enabled).toBe(false);
    });

    test('nextcloud defaults to disabled when NC_ENABLED is not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { nextcloud } = require('../config');
      expect(nextcloud.enabled).toBe(false);
    });

    test('cloud defaults to disabled when CLOUD_ENABLED is not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { cloud } = require('../config');
      expect(cloud.enabled).toBe(false);
    });

    test('cloud.audience defaults to openedusuite-opencloud', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { cloud } = require('../config');
      expect(cloud.audience).toBe('openedusuite-opencloud');
    });

    test('cloud.backend defaults to opencloud', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { cloud } = require('../config');
      expect(cloud.backend).toBe('opencloud');
    });

    test('cloud.url is undefined when not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { cloud } = require('../config');
      expect(cloud.url).toBeUndefined();
    });

    test('matrix defaults to disabled when MATRIX_ENABLED is not set', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { matrix } = require('../config');
      expect(matrix.enabled).toBe(false);
    });

    test('session storage keys are set correctly for all services', () => {
      process.env.ORIGIN_REGEX = '.*';
      const config = require('../config');
      expect(config.opencloud.session_storage_key).toBe('oc_access_token');
      expect(config.sogo.session_storage_key).toBe('sogo_access_token');
      expect(config.ilias.session_storage_key).toBe('ilias_access_token');
      expect(config.xwiki.session_storage_key).toBe('xwiki_access_token');
      expect(config.nextcloud.session_storage_key).toBe('nc_access_token');
      expect(config.cloud.session_storage_key).toBe('cloud_access_token');
      expect(config.matrix.session_storage_key).toBe('matrix_access_token');
    });
  });

  describe('env var mapping', () => {
    test('OC_ENABLED=true enables opencloud', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.OC_ENABLED = 'true';
      process.env.OC_URL = 'https://opencloud.example.com';
      process.env.OC_AUDIENCE = 'custom-opencloud';
      const { opencloud } = require('../config');
      expect(opencloud.enabled).toBe(true);
      expect(opencloud.url).toBe('https://opencloud.example.com');
      expect(opencloud.audience).toBe('custom-opencloud');
    });

    test('SOGO_ENABLED=true enables sogo', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.SOGO_ENABLED = 'true';
      process.env.SOGO_URL = 'https://sogo.example.com';
      process.env.SOGO_AUDIENCE = 'custom-sogo';
      const { sogo } = require('../config');
      expect(sogo.enabled).toBe(true);
      expect(sogo.url).toBe('https://sogo.example.com');
      expect(sogo.audience).toBe('custom-sogo');
    });

    test('ILIAS_ENABLED=true enables ilias', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.ILIAS_ENABLED = 'true';
      process.env.ILIAS_URL = 'https://ilias.example.com';
      process.env.ILIAS_AUDIENCE = 'custom-ilias';
      const { ilias } = require('../config');
      expect(ilias.enabled).toBe(true);
      expect(ilias.url).toBe('https://ilias.example.com');
      expect(ilias.audience).toBe('custom-ilias');
    });

    test('XWIKI_ENABLED=true enables xwiki', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.XWIKI_ENABLED = 'true';
      process.env.XWIKI_URL = 'https://xwiki.example.com';
      process.env.XWIKI_AUDIENCE = 'custom-xwiki';
      const { xwiki } = require('../config');
      expect(xwiki.enabled).toBe(true);
      expect(xwiki.url).toBe('https://xwiki.example.com');
      expect(xwiki.audience).toBe('custom-xwiki');
    });

    test('NC_ENABLED=true enables nextcloud (legacy compat)', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.NC_ENABLED = 'true';
      process.env.NC_URL = 'https://nc.example.com';
      process.env.NC_AUDIENCE = 'custom-nc';
      const { nextcloud } = require('../config');
      expect(nextcloud.enabled).toBe(true);
      expect(nextcloud.url).toBe('https://nc.example.com');
      expect(nextcloud.audience).toBe('custom-nc');
    });

    test('CLOUD_ENABLED=true enables cloud storage', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.CLOUD_ENABLED = 'true';
      process.env.CLOUD_URL = 'https://cloud.example.com';
      process.env.CLOUD_AUDIENCE = 'custom-cloud';
      process.env.CLOUD_BACKEND = 'nextcloud';
      const { cloud } = require('../config');
      expect(cloud.enabled).toBe(true);
      expect(cloud.url).toBe('https://cloud.example.com');
      expect(cloud.audience).toBe('custom-cloud');
      expect(cloud.backend).toBe('nextcloud');
    });

    test('MATRIX_ENABLED=true enables matrix', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.MATRIX_ENABLED = 'true';
      process.env.MATRIX_URL = 'https://matrix.example.com';
      const { matrix } = require('../config');
      expect(matrix.enabled).toBe(true);
      expect(matrix.url).toBe('https://matrix.example.com');
    });
  });

  describe('intercom config', () => {
    test('reads intercom client credentials from env', () => {
      process.env.ORIGIN_REGEX = '.*';
      process.env.CLIENT_ID = 'my-client';
      process.env.CLIENT_SECRET = 'my-secret';
      process.env.SECRET = 'my-long-enough-secret-here!!!!';
      process.env.BASE_URL = 'https://ics.example.com';
      const { intercom } = require('../config');
      expect(intercom.clientId).toBe('my-client');
      expect(intercom.clientSecret).toBe('my-secret');
      expect(intercom.secret).toBe('my-long-enough-secret-here!!!!');
      expect(intercom.baseUrl).toBe('https://ics.example.com');
    });
  });

  describe('cors options', () => {
    test('corsOptions has credentials enabled', () => {
      process.env.ORIGIN_REGEX = '.*';
      const { corsOptions } = require('../config');
      expect(corsOptions.credentials).toBe(true);
    });
  });

  describe('validateConfig', () => {
    const loadConfig = () => require('../config');

    test('passes on the default test env', () => {
      const { validateConfig } = loadConfig();
      expect(validateConfig()).toEqual([]);
    });

    test('flags a missing issuer with the env var NAME', () => {
      delete process.env.ISSUER_BASE_URL;
      delete process.env.KEYCLOAK_URL;
      delete process.env.REALM_NAME;
      const { validateConfig } = loadConfig();
      const problems = validateConfig();
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('ISSUER_BASE_URL');
      // the literal "undefined" of the broken fallback must not be echoed either
      expect(problems[0]).not.toContain('undefined');
    });

    test('never echoes secret values, only names', () => {
      const { validateConfig } = loadConfig();
      const problems = validateConfig({
        issuerBaseUrl: 'https://id.example.com/realms/test',
        intercom: {
          clientId: 'sentinel-client-id',
          clientSecret: 'sentinel-client-secret',
          secret: 'sentinel-session-secret-32-chars-long',
          baseUrl: '',
        },
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('BASE_URL');
      expect(problems.join('\n')).not.toContain('sentinel');
    });

    test('reports a too-short SECRET by name and without its value', () => {
      process.env.SECRET = 's3cr3t';
      const { validateConfig } = loadConfig();
      const problems = validateConfig();
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('SECRET');
      expect(problems[0]).not.toContain('s3cr3t');
    });

    test('requires integration keys only while the integration is enabled', () => {
      let config = loadConfig();
      // OpenCloud is disabled: the missing URL is not a problem
      expect(config.validateConfig()).toEqual([]);

      process.env.OC_ENABLED = 'true';
      jest.resetModules();
      config = loadConfig();
      const problems = config.validateConfig();
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('OC_URL');
      expect(problems[0]).toContain('OC_ENABLED');
    });

    test('reports every missing key of an enabled integration', () => {
      process.env.MATRIX_ENABLED = 'true';
      const { validateConfig } = loadConfig();
      const problems = validateConfig();
      expect(problems).toHaveLength(2);
      expect(problems.join('\n')).toContain('MATRIX_URL');
      expect(problems.join('\n')).toContain('MATRIX_AS_SECRET');
    });

    test('accepts an explicit config object instead of the module config', () => {
      const { validateConfig } = loadConfig();
      expect(validateConfig({})).toEqual(
        expect.arrayContaining([
          expect.stringContaining('ISSUER_BASE_URL'),
          expect.stringContaining('CLIENT_ID'),
          expect.stringContaining('CLIENT_SECRET'),
          expect.stringContaining('SECRET'),
          expect.stringContaining('BASE_URL'),
        ]),
      );
      expect(
        validateConfig({
          issuerBaseUrl: 'https://id.example.com/realms/test',
          intercom: {
            clientId: 'test-client',
            clientSecret: 'test-secret',
            secret: 'x'.repeat(32),
            baseUrl: 'https://ics.example.com',
          },
        }),
      ).toEqual([]);
    });

    test('never throws, whatever it is handed', () => {
      const { validateConfig } = loadConfig();
      expect(() => validateConfig(null)).not.toThrow();
      expect(() => validateConfig({ intercom: null })).not.toThrow();
      expect(validateConfig(null)).toEqual(
        expect.arrayContaining([expect.stringContaining('ISSUER_BASE_URL')]),
      );
    });
  });
});
