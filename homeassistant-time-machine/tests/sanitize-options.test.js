const test = require('node:test');
const assert = require('node:assert/strict');

const { sanitizeOptionsForLog } = require('../utils/sanitize-options');

test('sanitizeOptionsForLog redacts token, password, and secret fields', () => {
  const options = {
    mode: 'addon',
    supervisor_token: 'super-secret-supervisor-token',
    long_lived_access_token: 'long-lived-secret',
    api_auth_password: 'my-password',
    nested: {
      webhook_secret: 'nested-secret',
      keep: 'visible',
    },
  };

  const sanitized = sanitizeOptionsForLog(options);

  assert.equal(sanitized.supervisor_token, 'REDACTED');
  assert.equal(sanitized.long_lived_access_token, 'REDACTED');
  assert.equal(sanitized.api_auth_password, 'REDACTED');
  assert.equal(sanitized.nested.webhook_secret, 'REDACTED');
  assert.equal(sanitized.nested.keep, 'visible');
});

test('sanitizeOptionsForLog preserves non-secret fields unchanged', () => {
  const options = {
    mode: 'addon',
    theme: 'dark',
    language: 'en',
    esphome: true,
    packages: false,
    backupFolderPath: '/media/timemachine',
    liveConfigPath: '/config',
    credentials_source: 'supervisor',
  };

  const sanitized = sanitizeOptionsForLog(options);

  assert.deepEqual(sanitized, options);
});

test('sanitizeOptionsForLog leaves null, empty, and undefined secret values untouched', () => {
  const options = {
    supervisor_token: '',
    long_lived_access_token: null,
    api_auth_password: undefined,
  };

  const sanitized = sanitizeOptionsForLog(options);

  assert.equal(sanitized.supervisor_token, '');
  assert.equal(sanitized.long_lived_access_token, null);
  assert.equal(sanitized.api_auth_password, undefined);
});

test('sanitizeOptionsForLog does not mutate the original object', () => {
  const options = {
    supervisor_token: 'keep-original',
    nested: {
      api_auth_password: 'keep-nested-original',
    },
  };

  const sanitized = sanitizeOptionsForLog(options);

  assert.equal(options.supervisor_token, 'keep-original');
  assert.equal(options.nested.api_auth_password, 'keep-nested-original');
  assert.equal(sanitized.supervisor_token, 'REDACTED');
  assert.equal(sanitized.nested.api_auth_password, 'REDACTED');
});

test('sanitizeOptionsForLog handles null and undefined without throwing', () => {
  assert.equal(sanitizeOptionsForLog(null), null);
  assert.equal(sanitizeOptionsForLog(undefined), undefined);
  assert.equal(sanitizeOptionsForLog('text'), 'text');
});
