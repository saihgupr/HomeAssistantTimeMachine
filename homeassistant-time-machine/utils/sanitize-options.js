const SECRET_KEY_PATTERN = /token|password|secret/i;

function isPlainObject(value) {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneAndRedact(value, seen) {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }

  if (Array.isArray(value)) {
    seen.add(value);
    const result = value.map(item => cloneAndRedact(item, seen));
    seen.delete(value);
    return result;
  }

  if (!isPlainObject(value)) {
    return value;
  }

  seen.add(value);
  const result = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key) && entryValue) {
      result[key] = 'REDACTED';
    } else {
      result[key] = cloneAndRedact(entryValue, seen);
    }
  }
  seen.delete(value);
  return result;
}

function sanitizeOptionsForLog(options) {
  if (!options || typeof options !== 'object') {
    return options;
  }
  return cloneAndRedact(options, new WeakSet());
}

module.exports = {
  sanitizeOptionsForLog,
};
