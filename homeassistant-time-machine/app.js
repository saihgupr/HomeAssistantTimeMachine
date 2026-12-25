const express = require('express');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const YAML = require('yaml');
const jsyaml = require('js-yaml');
const cron = require('node-cron');
const { fetch, Agent } = require('undici');
const readline = require('readline');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { resolveInside, isSafeRelativePath, isInside, realPathInside, realPathInsideParent } = require('./utils/path-safety');

const DATA_DIR = (() => {
  const addonDataRoot = '/data';
  if (fsSync.existsSync(addonDataRoot)) {
    const dir = path.join(addonDataRoot, 'homeassistant-time-machine');
    try {
      fsSync.mkdirSync(dir, { recursive: true });
    } catch (error) {
      console.error('[data-dir] Failed to ensure addon data directory exists:', error);
    }
    return dir;
  }

  const fallback = path.join(__dirname, 'data');
  try {
    fsSync.mkdirSync(fallback, { recursive: true });
  } catch (error) {
    console.error('[data-dir] Failed to ensure local data directory exists:', error);
  }
  return fallback;
})();

// ---------------------------------------------------------------------------
// Runtime mode and API authentication
//
// Standalone Docker installs are reachable on the network, so basic auth is on
// by default there. Inside a Home Assistant add-on the Supervisor/Ingress layer
// already authenticates users, so it defaults to off. HATM_API_AUTH always wins.
// ---------------------------------------------------------------------------
const isAddonMode = fsSync.existsSync('/data/options.json');
let addonOptions = {};
if (isAddonMode) {
  try {
    addonOptions = JSON.parse(fsSync.readFileSync('/data/options.json', 'utf-8')) || {};
  } catch (error) {
    console.error('[auth] Could not read /data/options.json:', error.message);
    addonOptions = {};
  }
}

function parseBooleanFlag(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (['off', 'false', '0', 'no'].includes(normalized)) return false;
  if (['on', 'true', '1', 'yes'].includes(normalized)) return true;
  return null;
}

const apiAuthEnvOverride = parseBooleanFlag(process.env.HATM_API_AUTH || '');
let apiAuthEnabled = apiAuthEnvOverride === null ? !isAddonMode : apiAuthEnvOverride;
if (addonOptions.api_auth === true || addonOptions.api_auth === 'true') {
  apiAuthEnabled = true;
}

const apiUsername = process.env.HATM_USERNAME || 'hatm';
const API_PASSWORD_FILE = path.join(DATA_DIR, 'api-password');
let apiPassword = null;

function resolveApiPassword() {
  const envPassword = process.env.HATM_PASSWORD;
  if (envPassword) return envPassword;

  if (typeof addonOptions.api_auth_password === 'string' && addonOptions.api_auth_password !== '') {
    return addonOptions.api_auth_password;
  }

  try {
    const stored = fsSync.readFileSync(API_PASSWORD_FILE, 'utf-8').trim();
    if (stored) return stored;
  } catch (error) {
    // No password file yet; generate one below.
  }

  const generated = crypto.randomBytes(18).toString('base64url');
  try {
    fsSync.mkdirSync(DATA_DIR, { recursive: true });
    fsSync.writeFileSync(API_PASSWORD_FILE, `${generated}\n`, { mode: 0o600 });
    fsSync.chmodSync(API_PASSWORD_FILE, 0o600);
  } catch (error) {
    console.error('[auth] Could not persist generated API password:', error.message);
  }
  return generated;
}

if (apiAuthEnabled) {
  const passwordIsConfigured = !!(process.env.HATM_PASSWORD ||
    (typeof addonOptions.api_auth_password === 'string' && addonOptions.api_auth_password !== ''));
  apiPassword = resolveApiPassword();
  console.log(`[auth] API basic auth enabled (user: ${apiUsername})`);
  if (passwordIsConfigured) {
    console.log('[auth] Using the configured API password');
  } else {
    console.log(`[auth] API password: ${apiPassword}`);
  }
}

function constantTimeEqual(left, right) {
  const leftHash = crypto.createHash('sha256').update(String(left ?? ''), 'utf8').digest();
  const rightHash = crypto.createHash('sha256').update(String(right ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(leftHash, rightHash);
}

// ---------------------------------------------------------------------------
// Cookie session fallback
//
// The Home Assistant Companion app runs the UI in a webview that never shows
// the browser Basic auth prompt, so a 401 from /api would leave the page dead.
// The login page sets a signed, stateless cookie instead. Basic auth remains
// first-class for scripts and cross-origin clients.
// ---------------------------------------------------------------------------
const SESSION_COOKIE = 'hatm_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function createSessionToken() {
  const expires = Date.now() + SESSION_TTL_MS;
  const mac = crypto.createHmac('sha256', String(apiPassword)).update(String(expires)).digest('base64url');
  return `${expires}.${mac}`;
}

function isValidSessionToken(value) {
  if (typeof value !== 'string') return false;
  const [expiryText, mac] = value.split('.');
  const expires = Number(expiryText);
  if (!Number.isFinite(expires) || expires < Date.now() || !mac) return false;
  const expected = crypto.createHmac('sha256', String(apiPassword)).update(String(expires)).digest('base64url');
  return constantTimeEqual(mac, expected);
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header === '') return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    const raw = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch (error) {
      return raw;
    }
  }
  return null;
}

function isSessionAuthenticated(req) {
  return apiAuthEnabled && isValidSessionToken(readCookie(req, SESSION_COOKIE));
}

function requestPrefix(res) {
  const raw = (res.locals && res.locals.ingressPath) || basePath || '';
  return typeof raw === 'string' && raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeNextPath(value) {
  if (typeof value !== 'string') return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  return value;
}

function renderLoginPage({ prefix, username, next, hasError }) {
  const action = `${escapeHtml(prefix)}/login`;
  const errorBlock = hasError
    ? '<p class="error" role="alert">Invalid username or password.</p>'
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Home Assistant Time Machine</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0f1216; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px; }
  .card { width: 100%; max-width: 360px; background: #161b22; border: 1px solid #262d36; border-radius: 14px; padding: 28px 24px; box-shadow: 0 18px 40px rgba(0, 0, 0, 0.45); }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .sub { margin: 0 0 20px; color: #8b98a5; font-size: 13px; }
  label { display: block; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: #8b98a5; margin-bottom: 6px; }
  input[type="text"], input[type="password"] { width: 100%; padding: 11px 12px; margin-bottom: 14px; border-radius: 9px; border: 1px solid #2c3540; background: #0d1117; color: #e6edf3; font-size: 15px; }
  input:focus { outline: none; border-color: #4493f8; box-shadow: 0 0 0 3px rgba(68, 147, 248, 0.2); }
  button { width: 100%; padding: 11px 12px; border: 0; border-radius: 9px; background: #2f81f7; color: #ffffff; font-size: 15px; font-weight: 600; cursor: pointer; }
  button:hover { background: #4493f8; }
  .error { margin: 0 0 16px; padding: 10px 12px; border-radius: 9px; background: #3d1418; border: 1px solid #6e2229; color: #ffb3b8; font-size: 13px; }
</style>
</head>
<body>
<main class="card">
  <h1>Home Assistant Time Machine</h1>
  <p class="sub">Sign in to continue</p>
  ${errorBlock}
  <form method="post" action="${action}">
    <label for="username">Username</label>
    <input id="username" name="username" type="text" value="${escapeHtml(username)}" autocomplete="username" required>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <button type="submit">Sign in</button>
  </form>
</main>
</body>
</html>`;
}

function basicAuth(req, res, next) {
  if (!apiAuthEnabled) return next();

  // CORS preflights never carry credentials.
  if (req.method === 'OPTIONS') return res.status(204).end();

  const header = req.headers.authorization || '';
  const separatorIndex = header.indexOf(' ');
  const scheme = separatorIndex === -1 ? '' : header.slice(0, separatorIndex);
  const encoded = separatorIndex === -1 ? '' : header.slice(separatorIndex + 1).trim();

  if (scheme.toLowerCase() === 'basic' && encoded) {
    let decoded = '';
    try {
      decoded = Buffer.from(encoded, 'base64').toString('utf8');
    } catch (error) {
      decoded = '';
    }

    // Only the first colon separates user from password (passwords may contain colons).
    const colonIndex = decoded.indexOf(':');
    if (colonIndex !== -1) {
      const username = decoded.slice(0, colonIndex);
      const password = decoded.slice(colonIndex + 1);
      if (constantTimeEqual(username, apiUsername) && constantTimeEqual(password, apiPassword)) {
        return next();
      }
    }
  }

  // Companion-app webviews cannot show the Basic auth prompt; accept the
  // login cookie there. Scripts and API clients keep using Basic auth.
  if (isSessionAuthenticated(req)) return next();

  // Do not trigger the browser's native dialog for the app's own fetch calls.
  // The app shows its own login form, which also works inside the Home
  // Assistant Companion webview where the native dialog is not available.
  const wantsJson = req.headers['x-requested-with'] === 'XMLHttpRequest' ||
    (req.headers.accept || '').includes('application/json');
  if (!wantsJson) {
    res.set('WWW-Authenticate', 'Basic realm="Home Assistant Time Machine", charset="UTF-8"');
  }
  return res.status(401).json({ success: false, error: 'Authentication required' });
}

function internalApiHeaders(extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  if (apiAuthEnabled && apiPassword) {
    headers.Authorization = 'Basic ' + Buffer.from(`${apiUsername}:${apiPassword}`).toString('base64');
  }
  return headers;
}

// Exact-match allowlist. Substring matching would let any origin containing an
// allowed value through.
const allowedOrigins = (process.env.HATM_ALLOWED_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(origin => origin.length > 0);

const version = '2.5.1';
const DEBUG_LOGS = process.env.DEBUG_LOGS === 'true' || process.env.HATM_DEBUG === '1';
const debugLog = (...args) => {
  if (DEBUG_LOGS) {
    console.log(...args);
  }
};

// Track the state of the last backup
let LAST_BACKUP_STATE = {
  status: 'never_run',
  timestamp: null,
  error: null,
  source: null
};

// Persistence helpers
const BACKUP_STATE_FILE = path.join(DATA_DIR, 'backup-state.json');

async function saveBackupState() {
  try {
    await fs.writeFile(BACKUP_STATE_FILE, JSON.stringify(LAST_BACKUP_STATE, null, 2));
    debugLog('[state] Saved backup state to disk');
  } catch (e) {
    console.error('[state] Failed to save backup state:', e.message);
  }
}

async function loadBackupState() {
  try {
    const data = await fs.readFile(BACKUP_STATE_FILE, 'utf-8');
    LAST_BACKUP_STATE = JSON.parse(data);
    debugLog('[state] Loaded backup state from disk:', LAST_BACKUP_STATE.status);
  } catch (e) {
    debugLog('[state] No saved backup state found, starting fresh');
    await saveBackupState();
  }
}

const TLS_CERT_ERROR_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED',
]);

const TLS_ERROR_TEXT_PATTERN = /self signed certificate|unable to verify the first certificate/i;

const isTlsCertificateError = (error) => {
  if (!error) return false;

  const nestedCandidates = [
    error,
    error.cause,
    error.reason,
    error.cause?.cause,
  ].filter(Boolean);

  for (const candidate of nestedCandidates) {
    if (candidate.code && TLS_CERT_ERROR_CODES.has(candidate.code)) {
      return true;
    }
    if (typeof candidate.message === 'string' && TLS_ERROR_TEXT_PATTERN.test(candidate.message)) {
      return true;
    }
  }

  return false;
};

const app = express();
const PORT = process.env.PORT || 54000;
const HOST = process.env.HOST || (isAddonMode ? '0.0.0.0' : '127.0.0.1');
const INGRESS_PATH = process.env.INGRESS_ENTRY || '';
const basePath = INGRESS_PATH || '';
const trustIngressHeaders = isAddonMode || process.env.HATM_TRUST_PROXY_HEADERS === '1';
const BODY_SIZE_LIMIT = '50mb';

// Security headers. Add-on mode runs inside an Ingress iframe, so framing is
// only denied for standalone installs.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!isAddonMode) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
  next();
});

// CORS for explicitly allowed cross-origin clients. The UI is served
// same-origin, so no CORS headers are needed for normal use.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const originAllowed = !!origin && allowedOrigins.includes(origin);

  if (originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
  }

  next();
});

// CSRF guard. Browsers send Sec-Fetch-Site on every request, so a cross-site
// mutation is always forged. Requests without the header are left alone.
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();

  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).json({ success: false, error: 'Cross-site request blocked' });
  }

  next();
});

// Ingress path detection and URL rewriting middleware. It runs before auth so
// a trusted prefix is stripped before the /api mount is matched.
app.use((req, res, next) => {
  debugLog(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl}`);

  // Proxy headers are client-controlled unless we are in add-on mode or the
  // operator explicitly opted in.
  const ingressPath = trustIngressHeaders
    ? (req.headers['x-ingress-path'] ||
      req.headers['x-forwarded-prefix'] ||
      req.headers['x-external-url'] ||
      '')
    : INGRESS_PATH;

  // Make ingress path available to templates  
  res.locals.ingressPath = ingressPath;
  res.locals.url = (path) => ingressPath + path;

  if (ingressPath) {
    debugLog(`[ingress] Detected: ${ingressPath}, Original URL: ${req.originalUrl}`);

    // Strip ingress prefix from URL for routing
    if (req.originalUrl.startsWith(ingressPath)) {
      req.url = req.originalUrl.substring(ingressPath.length) || '/';
      debugLog(`[ingress] Rewritten URL: ${req.url}`);
    }
  }

  next();
});

app.use(express.json());
// Login form posts are urlencoded. Registered here so /login works before the
// later, larger-limit body parsers.
app.use(express.urlencoded({ extended: false }));

// Cookie login fallback for webviews without a Basic auth prompt. Only the
// HTML login page is served here; /api failures stay JSON 401.
app.get('/login', (req, res) => {
  const prefix = requestPrefix(res);
  if (!apiAuthEnabled) return res.redirect(`${prefix}/`);

  res.set('Cache-Control', 'no-store');
  return res.type('html').send(renderLoginPage({
    prefix,
    username: apiUsername,
    next: typeof req.query.next === 'string' ? req.query.next : '',
    hasError: req.query.error === '1'
  }));
});

app.post('/login', (req, res) => {
  const prefix = requestPrefix(res);
  if (!apiAuthEnabled) return res.redirect(`${prefix}/`);

  const body = req.body || {};
  const username = typeof body.username === 'string' ? body.username : '';
  const password = typeof body.password === 'string' ? body.password : '';
  // Evaluate both comparisons so a wrong username costs the same as a wrong password.
  const usernameOk = constantTimeEqual(username, apiUsername);
  const passwordOk = constantTimeEqual(password, apiPassword);

  if (!usernameOk || !passwordOk) {
    return res.redirect(`${prefix}/login?error=1`);
  }

  res.cookie(SESSION_COOKIE, createSessionToken(), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_TTL_MS
  });
  return res.redirect(safeNextPath(body.next) || '/');
});

app.get('/logout', (req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  return res.redirect(`${requestPrefix(res)}/login`);
});

// API authentication runs before every /api route.
app.use('/api', basicAuth);



console.log('[data-dir] Using persistent data directory:', DATA_DIR);

// Set up stdin listener for hassio.addon_stdin service
// Toggle backup lock
app.post('/api/toggle-lock', async (req, res) => {
  try {
    const { backupPath } = req.body;
    if (!backupPath) {
      return res.status(400).json({ error: 'backupPath is required' });
    }

    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath
      || resolvedBackupPath === path.resolve(backupRoot)
      || !(await realPathInside(backupRoot, resolvedBackupPath))) {
      return res.status(403).json({ error: 'Invalid path' });
    }

    const lockFile = path.join(resolvedBackupPath, '.lock');
    let locked = false;

    try {
      await fs.access(lockFile);
      // If it exists, remove it
      await fs.unlink(lockFile);
      locked = false;
    } catch (e) {
      // If it doesn't exist, create it
      await fs.writeFile(lockFile, 'locked', 'utf-8');
      locked = true;
    }

    res.json({ success: true, locked });
  } catch (error) {
    console.error('[toggle-lock] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Helper to retry deletion on ENOTEMPTY
async function rmWithRetry(dirPath, retries = 3, delay = 1000) {
  for (let i = 0; i < retries; i++) {
    try {
      await fs.rm(dirPath, { recursive: true, force: true });
      return; // Success
    } catch (err) {
      if (err.code === 'ENOTEMPTY' && i < retries - 1) {
        console.log(`[rmWithRetry] ENOTEMPTY for ${dirPath}, retrying in ${delay}ms... (${i + 1}/${retries})`);
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      throw err; // Re-throw if not ENOTEMPTY or out of retries
    }
  }
}

app.post('/api/delete-backup', async (req, res) => {
  const { backupPath } = req.body;
  if (!backupPath) {
    return res.status(400).json({ error: 'backupPath is required' });
  }

  try {
    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath
      || resolvedBackupPath === path.resolve(backupRoot)
      || !(await realPathInside(backupRoot, resolvedBackupPath))) {
      return res.status(403).json({ error: 'Invalid path' });
    }

    // Check if locked
    const lockFile = path.join(resolvedBackupPath, '.lock');
    if (fsSync.existsSync(lockFile)) {
      return res.status(403).json({ error: 'This backup is protected and cannot be deleted.' });
    }

    console.log(`[api] Manually deleting backup: ${resolvedBackupPath}`);
    await rmWithRetry(resolvedBackupPath);
    clearBackupPathsCache();
    res.json({ success: true });
  } catch (error) {
    console.error('[api] Error deleting backup:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/export-backup', async (req, res) => {
  try {
    const backupPath = req.query.backupPath;
    if (!backupPath || typeof backupPath !== 'string') {
      return res.status(400).json({ error: 'backupPath is required' });
    }

    const { backupFolderPath } = await getConfiguredRoots();
    const configuredBackupRoot = resolveBackupRootPath(backupFolderPath);

    const resolvedBackupPath = resolveInside(configuredBackupRoot, backupPath, { allowRoot: true });
    if (!resolvedBackupPath || !(await realPathInside(configuredBackupRoot, resolvedBackupPath))) {
      return res.status(403).json({ error: 'Invalid backup path' });
    }

    const stats = await fs.stat(resolvedBackupPath);
    if (!stats.isDirectory()) {
      return res.status(400).json({ error: 'backupPath must be a directory' });
    }

    const parentDir = path.dirname(resolvedBackupPath);
    const folderName = path.basename(resolvedBackupPath);
    const safeName = folderName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const archiveName = `${safeName}.tar.gz`;

    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${archiveName}"`);

    const tarProcess = spawn('tar', ['-czf', '-', '-C', parentDir, folderName], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderrOutput = '';
    tarProcess.stderr.on('data', (chunk) => {
      stderrOutput += chunk.toString();
    });

    tarProcess.on('error', (error) => {
      console.error('[export-backup] Failed to spawn tar:', error.message);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to export backup archive' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    req.on('close', () => {
      if (!tarProcess.killed) {
        tarProcess.kill('SIGTERM');
      }
    });

    tarProcess.on('close', (code) => {
      if (code !== 0) {
        console.error('[export-backup] tar exited with code', code, stderrOutput.trim());
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to export backup archive' });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    tarProcess.stdout.pipe(res);
  } catch (error) {
    console.error('[export-backup] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// This allows triggering backups from Home Assistant automations/scripts
// Must be at top level to catch stdin before server starts
const setupStdinListener = () => {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });

  // Ensure stdin is flowing
  process.stdin.resume();

  console.log('[stdin] Listener initialized, waiting for commands (backup, backup_now)...');

  rl.on('line', async (line) => {
    // Strip quotes - Home Assistant may send input with JSON encoding
    const command = line.trim().toLowerCase().replace(/^["']+|["']+$/g, '');
    console.log(`[stdin] Received command: "${command}"`);

    switch (command) {
      case 'backup':
      case 'backup_now':
        try {
          console.log('[stdin] Triggering backup...');
          const options = await getAddonOptions();
          // Load settings from docker-app-settings.json for paths
          const settings = await loadDockerSettings();
          // Load scheduled jobs to get smartBackupEnabled (saved via UI toggle)
          const scheduledJobsData = await loadScheduledJobs();
          const defaultJob = scheduledJobsData.jobs?.['default-backup-job'] || {};
          const smartBackupEnabled = defaultJob.smartBackupEnabled ?? settings.smartBackupEnabled ?? false;
          console.log(`[stdin] Smart backup mode: ${smartBackupEnabled}`);
          const backupPath = await performBackup(
            options.liveConfigPath || settings.liveConfigPath || '/config',
            options.backupFolderPath || settings.backupFolderPath || '/media/timemachine',
            'stdin-service',
            defaultJob.maxBackupsEnabled ?? false,
            defaultJob.maxBackupsCount ?? 100,
            defaultJob.timezone ?? null,
            smartBackupEnabled
          );
          if (backupPath === null) {
            console.log('[stdin] No changes detected since last backup (smart backup mode)');
          } else {
            console.log(`[stdin] Backup completed successfully: ${backupPath}`);
          }
        } catch (error) {
          console.error('[stdin] Backup failed:', error.message);
        }
        break;
      default:
        if (command) {
          console.log(`[stdin] Unknown command: "${command}". Available: backup, backup_now`);
        }
    }
  });

  rl.on('close', () => {
    console.log('[stdin] Input stream closed');
  });

  rl.on('error', (err) => {
    console.error('[stdin] Error:', err.message);
  });
};

// Initialize stdin listener
setupStdinListener();

// Log ingress configuration immediately
console.log('[INIT] INGRESS_ENTRY env var:', process.env.INGRESS_ENTRY || '(not set)');
console.log('[INIT] basePath will be:', basePath || '(empty - direct access)');

// Middleware
app.use(express.json({ limit: BODY_SIZE_LIMIT }));
app.use(express.urlencoded({ extended: true, limit: BODY_SIZE_LIMIT }));

// Error handling middleware for payload size errors
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({
      error: `Payload too large: ${err.message}`,
      limit: BODY_SIZE_LIMIT
    });
  }
  next(err);
});

// Set up view engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Static files - serve at both root and any ingress path
app.use('/static', express.static(path.join(__dirname, 'public')));
// Also handle ingress paths like /api/hassio_ingress/TOKEN/static
app.use('*/static', express.static(path.join(__dirname, 'public')));
console.log(`[static] Static files configured for direct and ingress access`);

// Favicon routes
app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/images/favicon.ico'));
});

// Home page
app.get('/', async (req, res) => {
  try {
    const options = await getAddonOptions();
    res.render('index', {
      title: 'Home Assistant Time Machine',
      version,
      currentMode: 'automations',
      esphomeEnabled: options.esphome,
      packagesEnabled: options.packages,
      language: options.language || 'en'
    });
  } catch (error) {
    console.error('[home] Failed to determine feature status:', error);
    res.render('index', {
      title: 'Home Assistant Time Machine',
      version,
      currentMode: 'automations',
      esphomeEnabled: false,
      packagesEnabled: false,
      language: 'en'
    });
  }
});

const normalizeHomeAssistantUrl = (url) => {
  if (!url) return null;
  return url.replace(/\/$/, '').replace(/\/+$/, '');
};

const toApiBase = (url) => {
  const normalized = normalizeHomeAssistantUrl(url);
  if (!normalized) return null;
  return normalized.endsWith('/api') ? normalized : `${normalized}/api`;
};

const resolveSupervisorToken = () => {
  const possibleTokens = [process.env.SUPERVISOR_TOKEN, process.env.HASSIO_TOKEN];
  for (const token of possibleTokens) {
    if (token && token.trim()) {
      return token.trim();
    }
  }
  return null;
};

// Cache for parsed YAML files (with size limit to prevent memory bloat)
const yamlCache = new Map();
const YAML_CACHE_MAX_SIZE = 100; // Limit cache entries to prevent memory issues

async function loadYamlWithCache(filePath) {
  try {
    const stats = await fs.stat(filePath);
    const mtime = stats.mtime.getTime();

    if (yamlCache.has(filePath)) {
      const cached = yamlCache.get(filePath);
      if (cached.mtime === mtime) {
        return cached.data;
      }
    }

    const content = await fs.readFile(filePath, 'utf-8');
    const data = jsyaml.load(content);

    // Evict oldest entries if cache is too large
    if (yamlCache.size >= YAML_CACHE_MAX_SIZE) {
      const firstKey = yamlCache.keys().next().value;
      yamlCache.delete(firstKey);
    }

    yamlCache.set(filePath, {
      mtime,
      data
    });

    return data;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

// Clear cache entries for backup paths (to free memory after filtering)
function clearBackupCacheEntries() {
  const keysToDelete = [];
  for (const key of yamlCache.keys()) {
    // Keep live config cache, clear backup entries
    if (!key.includes('/config/')) {
      keysToDelete.push(key);
    }
  }
  keysToDelete.forEach(key => yamlCache.delete(key));
  console.log(`[cache] Cleared ${keysToDelete.length} backup cache entries`);
}

const YAML_EXTENSIONS = new Set(['.yaml', '.yml']);

/**
 * Parse configuration.yaml to find automation and script file locations
 * Supports !include, !include_dir_list, !include_dir_named, !include_dir_merge_list, !include_dir_merge_named
 * @param {string} configPath - Path to the config directory
 * @returns {Object} Object with automationPaths (array), scriptPaths (array), and automationDirs/scriptDirs for directory includes
 */
async function getConfigFilePaths(configPath) {
  const configFile = path.join(configPath, 'configuration.yaml');
  const automationPaths = [];
  const scriptPaths = [];
  const automationDirs = [];
  const scriptDirs = [];

  try {
    const configContent = await fs.readFile(configFile, 'utf-8');
    debugLog('[getConfigFilePaths] Found configuration.yaml, parsing...');

    let currentSection = null;
    const cleanTarget = (str) => str.trim().replace(/^['"]|['"]$/g, '').trim();
    const lines = configContent.split('\n');
    for (const line of lines) {
      // Strip comments
      const commentIdx = line.indexOf('#');
      const cleanLine = commentIdx !== -1 ? line.substring(0, commentIdx) : line;
      const trimmedLine = cleanLine.trim();
      if (!trimmedLine) continue;

      // Track current section by looking at unindented lines ending with :
      const isUnindented = /^[a-zA-Z0-9_-]+(?:\s+[^:]+)?:/.test(line);
      if (isUnindented) {
        if (/^automation(?:\s+[^:]+)?:/.test(trimmedLine)) {
          currentSection = 'automation';
        } else if (/^script(?:\s+[^:]+)?:/.test(trimmedLine)) {
          currentSection = 'script';
        } else {
          currentSection = null;
        }
      }

      // Check for inline inclusions
      const inlineAutoInclude = trimmedLine.match(/^automation(?:\s+[^:]+)?:\s*!include\s+(.+)$/);
      if (inlineAutoInclude) {
        const file = cleanTarget(inlineAutoInclude[1]);
        automationPaths.push(path.join(configPath, file));
        continue;
      }

      const inlineScriptInclude = trimmedLine.match(/^script(?:\s+[^:]+)?:\s*!include\s+(.+)$/);
      if (inlineScriptInclude) {
        const file = cleanTarget(inlineScriptInclude[1]);
        scriptPaths.push(path.join(configPath, file));
        continue;
      }

      const inlineAutoDir = trimmedLine.match(/^automation(?:\s+[^:]+)?:\s*!include_dir_(?:merge_)?list\s+(.+)$/);
      if (inlineAutoDir) {
        const dir = cleanTarget(inlineAutoDir[1]);
        const fullDir = path.join(configPath, dir);
        automationDirs.push(fullDir);
        try {
          const files = await listYamlFilesRecursive(fullDir);
          for (const file of files) {
            automationPaths.push(path.join(fullDir, file));
          }
        } catch (err) {
          debugLog(`[getConfigFilePaths] Could not read automation directory ${fullDir}:`, err.message);
        }
        continue;
      }

      const inlineScriptDir = trimmedLine.match(/^script(?:\s+[^:]+)?:\s*!include_dir_(?:merge_)?named\s+(.+)$/);
      if (inlineScriptDir) {
        const dir = cleanTarget(inlineScriptDir[1]);
        const fullDir = path.join(configPath, dir);
        scriptDirs.push(fullDir);
        try {
          const files = await listYamlFilesRecursive(fullDir);
          for (const file of files) {
            scriptPaths.push(path.join(fullDir, file));
          }
        } catch (err) {
          debugLog(`[getConfigFilePaths] Could not read script directory ${fullDir}:`, err.message);
        }
        continue;
      }

      // If we are inside a section, match generic inclusions
      if (currentSection === 'automation') {
        const includeMatch = trimmedLine.match(/!include\s+(.+)$/);
        if (includeMatch) {
          const file = cleanTarget(includeMatch[1]);
          automationPaths.push(path.join(configPath, file));
        }

        const dirMatch = trimmedLine.match(/!include_dir_(?:merge_)?list\s+(.+)$/);
        if (dirMatch) {
          const dir = cleanTarget(dirMatch[1]);
          const fullDir = path.join(configPath, dir);
          automationDirs.push(fullDir);
          try {
            const files = await listYamlFilesRecursive(fullDir);
            for (const file of files) {
              automationPaths.push(path.join(fullDir, file));
            }
          } catch (err) {
            debugLog(`[getConfigFilePaths] Could not read automation directory ${fullDir}:`, err.message);
          }
        }
      } else if (currentSection === 'script') {
        const includeMatch = trimmedLine.match(/!include\s+(.+)$/);
        if (includeMatch) {
          const file = cleanTarget(includeMatch[1]);
          scriptPaths.push(path.join(configPath, file));
        }

        const dirMatch = trimmedLine.match(/!include_dir_(?:merge_)?named\s+(.+)$/);
        if (dirMatch) {
          const dir = cleanTarget(dirMatch[1]);
          const fullDir = path.join(configPath, dir);
          scriptDirs.push(fullDir);
          try {
            const files = await listYamlFilesRecursive(fullDir);
            for (const file of files) {
              scriptPaths.push(path.join(fullDir, file));
            }
          } catch (err) {
            debugLog(`[getConfigFilePaths] Could not read script directory ${fullDir}:`, err.message);
          }
        }
      }
    }

    // Default fallback if nothing found in config
    if (automationPaths.length === 0) {
      automationPaths.push(path.join(configPath, 'automations.yaml'));
    }
    if (scriptPaths.length === 0) {
      scriptPaths.push(path.join(configPath, 'scripts.yaml'));
    }

  } catch (error) {
    // If configuration.yaml doesn't exist or can't be read, use defaults
    debugLog('[getConfigFilePaths] Could not read configuration.yaml, using defaults:', error.message);
    automationPaths.push(path.join(configPath, 'automations.yaml'));
    scriptPaths.push(path.join(configPath, 'scripts.yaml'));
  }

  const uniqueAutomationPaths = [...new Set(automationPaths)];
  const uniqueScriptPaths = [...new Set(scriptPaths)];
  const uniqueAutomationDirs = [...new Set(automationDirs)];
  const uniqueScriptDirs = [...new Set(scriptDirs)];

  debugLog('[getConfigFilePaths] Automation paths:', uniqueAutomationPaths);
  debugLog('[getConfigFilePaths] Script paths:', uniqueScriptPaths);
  debugLog('[getConfigFilePaths] Automation dirs:', uniqueAutomationDirs);
  debugLog('[getConfigFilePaths] Script dirs:', uniqueScriptDirs);

  return {
    automationPaths: uniqueAutomationPaths,
    scriptPaths: uniqueScriptPaths,
    automationDirs: uniqueAutomationDirs,
    scriptDirs: uniqueScriptDirs
  };
}


async function listYamlFilesRecursive(rootDir) {
  const results = [];

  async function walk(currentDir, relativePrefix) {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') {
        return;
      }
      throw err;
    }

    for (const entry of entries) {
      // Skip hidden files/directories (starting with .)
      // This skips .esphome build artifacts and macOS metadata
      if (entry.name.startsWith('.')) {
        continue;
      }

      const entryRelativePath = relativePrefix ? path.join(relativePrefix, entry.name) : entry.name;
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isSymbolicLink()) {
        continue;
      }

      if (entry.isDirectory()) {
        await walk(fullPath, entryRelativePath);
      } else if (entry.isFile() && YAML_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        results.push(entryRelativePath);
      }
    }
  }

  await walk(rootDir, '');
  results.sort((a, b) => a.localeCompare(b));
  return results;
}

function resolveWithinDirectory(baseDir, relativePath) {
  if (typeof relativePath !== 'string') {
    const error = new Error('Invalid path');
    error.code = 'INVALID_PATH';
    throw error;
  }

  const trimmed = relativePath.trim();
  if (!trimmed) {
    const error = new Error('Invalid path');
    error.code = 'INVALID_PATH';
    throw error;
  }

  const base = path.resolve(baseDir);
  const target = path.resolve(baseDir, trimmed);
  const baseWithSep = base.endsWith(path.sep) ? base : `${base}${path.sep}`;

  if (target === base || !target.startsWith(baseWithSep)) {
    const error = new Error('Invalid path');
    error.code = 'INVALID_PATH';
    throw error;
  }

  return target;
}

// Get addon options (addon mode) or use environment variables (Docker mode)
async function getAddonOptions() {
  const supervisorToken = resolveSupervisorToken();

  // Check if running in addon mode (has /data/options.json)
  try {
    await fs.access('/data/options.json');
    debugLog('[options] Running in addon mode, reading /data/options.json');
    const options = await fs.readFile('/data/options.json', 'utf-8');
    debugLog('[options] Successfully read /data/options.json');
    const parsedOptions = JSON.parse(options);
    debugLog('[options] theme configured as:', parsedOptions?.theme || 'dark');
    debugLog('[options] language configured as:', parsedOptions?.language || 'en');

    let esphomeEnabled = parsedOptions?.esphome ?? false;
    let packagesEnabled = parsedOptions?.packages ?? false;
    let dockerSettings = {};
    try {
      dockerSettings = await loadDockerSettings();
      if (dockerSettings.__loadedFromFile) {
        if (typeof dockerSettings.packagesEnabled === 'boolean') {
          packagesEnabled = dockerSettings.packagesEnabled;
        }
      }
    } catch (settingsError) {
      debugLog('[options] Failed to load Docker settings:', settingsError.message);
    }

    return {
      mode: 'addon',
      home_assistant_url: null,
      long_lived_access_token: null,
      supervisor_token: supervisorToken,
      credentials_source: supervisorToken ? 'supervisor' : 'none',
      theme: parsedOptions?.theme || 'dark',
      language: parsedOptions?.language || 'en',
      esphome: esphomeEnabled,
      packages: packagesEnabled,
      backupFolderPath: dockerSettings.backupFolderPath,
      liveConfigPath: dockerSettings.liveConfigPath,
    };
  } catch (error) {
    debugLog('[options] Running in Docker/local mode, checking for environment variables or saved settings');
    let dockerSettings = {};
    try {
      dockerSettings = await loadDockerSettings();
    } catch (settingsError) {
      debugLog('[options] Failed to load Docker settings for ESPHome flag:', settingsError.message);
    }

    // First try environment variables
    if (process.env.HOME_ASSISTANT_URL && process.env.LONG_LIVED_ACCESS_TOKEN) {
      return {
        mode: 'docker',
        home_assistant_url: process.env.HOME_ASSISTANT_URL,
        long_lived_access_token: process.env.LONG_LIVED_ACCESS_TOKEN,
        supervisor_token: supervisorToken,
        credentials_source: 'env',
        theme: process.env.THEME || dockerSettings.theme || 'dark',
        language: dockerSettings.language || 'en',
        esphome: dockerSettings.esphomeEnabled ?? false,
        packages: dockerSettings.packagesEnabled ?? false,
      };
    }

    // Fall back to saved HA credentials for Docker/local
    try {
      const savedCreds = await fs.readFile(path.join(DATA_DIR, 'docker-ha-credentials.json'), 'utf-8');
      const parsed = JSON.parse(savedCreds);
      const hasSavedCreds = !!(parsed.home_assistant_url && parsed.long_lived_access_token);
      return {
        mode: 'docker',
        home_assistant_url: parsed.home_assistant_url || null,
        long_lived_access_token: parsed.long_lived_access_token || null,
        supervisor_token: supervisorToken,
        credentials_source: hasSavedCreds ? 'stored' : 'none',
        theme: process.env.THEME || dockerSettings.theme || parsed.theme || 'dark',
        language: dockerSettings.language || parsed.language || 'en',
        esphome: dockerSettings.esphomeEnabled ?? false,
        packages: dockerSettings.packagesEnabled ?? false,
      };
    } catch (credError) {
      // No credentials configured
      return {
        mode: 'docker',
        home_assistant_url: null,
        long_lived_access_token: null,
        supervisor_token: supervisorToken,
        credentials_source: 'none',
        theme: process.env.THEME || dockerSettings.theme || 'dark',
        language: dockerSettings.language || 'en',
        esphome: dockerSettings.esphomeEnabled ?? false,
        packages: dockerSettings.packagesEnabled ?? false,
      };
    }
  }
}

async function getHomeAssistantAuth(optionsOverride, manualOverride) {
  if (manualOverride?.haUrl && manualOverride?.haToken) {
    return {
      baseUrl: toApiBase(manualOverride.haUrl),
      token: manualOverride.haToken,
      source: 'manual',
      options: optionsOverride || await getAddonOptions(),
    };
  }

  const options = optionsOverride || await getAddonOptions();

  if (options.supervisor_token) {
    console.log('[auth] Using supervisor proxy for Home Assistant requests');
    return {
      baseUrl: 'http://supervisor/core/api',
      token: options.supervisor_token,
      source: 'supervisor',
      options,
    };
  }

  if (options.home_assistant_url && options.long_lived_access_token) {
    return {
      baseUrl: toApiBase(options.home_assistant_url),
      token: options.long_lived_access_token,
      source: options.credentials_source || 'options',
      options,
    };
  }

  return {
    baseUrl: null,
    token: null,
    source: 'none',
    options,
  };
}

async function isEsphomeEnabled() {
  try {
    const options = await getAddonOptions();
    return !!(options?.esphome);
  } catch (error) {
    console.error('[esphome] Failed to determine ESPHome status:', error);
    return false;
  }
}

async function isPackagesEnabled() {
  try {
    const options = await getAddonOptions();
    return !!(options?.packages);
  } catch (error) {
    console.error('[packages] Failed to determine Packages status:', error);
    return false;
  }
}

// App settings endpoint (expose config to frontend, excluding sensitive data)
app.get('/api/app-settings', async (req, res) => {
  try {
    debugLog('[app-settings] --- Start ESPHome Flag Resolution ---');

    const options = await getAddonOptions();
    debugLog('[app-settings] Addon options loaded:', {
      esphome: options.esphome,
      mode: options.mode
    });

    let esphomeEnabled = !!(options.esphome);
    debugLog(`[app-settings] Initial esphomeEnabled from options: ${esphomeEnabled}`);

    let storedSettings = null;
    if (options.mode === 'addon') {
      try {
        storedSettings = await loadDockerSettings();
        debugLog('[app-settings] Loaded stored settings (docker-app-settings.json):', {
          esphomeEnabled: storedSettings.esphomeEnabled,
          __loadedFromFile: storedSettings.__loadedFromFile
        });
      } catch (settingsError) {
        debugLog('[app-settings] Failed to load saved settings for ESPHome flag:', settingsError.message);
      }
    }
    const auth = await getHomeAssistantAuth(options);

    const packagesEnabled = await isPackagesEnabled();
    const baseResponse = {
      mode: options.mode,
      haUrl: options.home_assistant_url,
      haToken: options.long_lived_access_token ? 'configured' : null,
      haAuthMode: auth.source,
      haAuthConfigured: !!auth.token,
      haCredentialsSource: options.credentials_source || null,
      theme: options.theme || 'dark',
      esphomeEnabled,
      packagesEnabled,
      diffPalette: options.diffPalette || 1,
    };
    debugLog('[app-settings] Base response object created:', { esphomeEnabled: baseResponse.esphomeEnabled });

    if (options.mode === 'addon') {
      const savedSettings = storedSettings || await loadDockerSettings();
      debugLog('[app-settings] Addon mode: final check of savedSettings for merge:', {
        esphomeEnabled: savedSettings.esphomeEnabled
      });

      const finalEsphomeEnabled = baseResponse.esphomeEnabled;
      debugLog(`[app-settings] Addon mode: finalEsphomeEnabled resolved to: ${finalEsphomeEnabled}`);

      const finalPackagesEnabled = typeof savedSettings.packagesEnabled === 'boolean'
        ? savedSettings.packagesEnabled
        : packagesEnabled;

      const mergedSettings = {
        liveConfigPath: savedSettings.liveConfigPath || '/config',
        backupFolderPath: savedSettings.backupFolderPath || '/media/backups/yaml',
        theme: options.theme || savedSettings.theme || baseResponse.theme || 'dark',
        esphomeEnabled: options.esphome ?? finalEsphomeEnabled,
        packagesEnabled: finalPackagesEnabled,
        smartBackupEnabled: savedSettings.smartBackupEnabled ?? false,
        diffPalette: savedSettings.diffPalette || 1,
        showOnlyChanges: savedSettings.showOnlyChanges ?? false,
        winterMode: savedSettings.winterMode ?? false,
      };

      global.dockerSettings = { ...global.dockerSettings, ...mergedSettings };
      debugLog('[app-settings] Addon mode: global.dockerSettings updated:', { esphomeEnabled: global.dockerSettings.esphomeEnabled });

      const finalResponse = {
        ...baseResponse,
        backupFolderPath: mergedSettings.backupFolderPath,
        liveConfigPath: mergedSettings.liveConfigPath,
        theme: mergedSettings.theme,
        esphomeEnabled: mergedSettings.esphomeEnabled,
        smartBackupEnabled: mergedSettings.smartBackupEnabled,
        diffPalette: mergedSettings.diffPalette,
        showOnlyChanges: mergedSettings.showOnlyChanges,
        winterMode: mergedSettings.winterMode,
      };
      debugLog('[app-settings] Addon mode: Final response payload:', { esphomeEnabled: finalResponse.esphomeEnabled });
      debugLog('[app-settings] --- End ESPHome Flag Resolution ---');
      res.json(finalResponse);
      return;
    }

    debugLog('[app-settings] Docker mode detected.');
    const dockerSettings = await loadDockerSettings();
    debugLog('[app-settings] Docker mode: loaded dockerSettings:', { esphomeEnabled: dockerSettings.esphomeEnabled });

    const finalEsphomeEnabled = dockerSettings.esphomeEnabled ?? baseResponse.esphomeEnabled;
    debugLog(`[app-settings] Docker mode: finalEsphomeEnabled resolved to: ${finalEsphomeEnabled}`);

    const effectiveTheme = process.env.THEME || dockerSettings.theme || baseResponse.theme || 'dark';
    const finalResponse = {
      ...baseResponse,
      backupFolderPath: dockerSettings.backupFolderPath || '/media/timemachine',
      liveConfigPath: dockerSettings.liveConfigPath || '/config',
      theme: effectiveTheme,
      language: dockerSettings.language || 'en',
      esphomeEnabled: finalEsphomeEnabled,
      packagesEnabled: dockerSettings.packagesEnabled ?? false,
      smartBackupEnabled: dockerSettings.smartBackupEnabled ?? false,
      diffPalette: dockerSettings.diffPalette || 1,
      showOnlyChanges: dockerSettings.showOnlyChanges ?? false,
      winterMode: dockerSettings.winterMode ?? false,
    };
    debugLog('[app-settings] Docker mode: Final response payload:', { esphomeEnabled: finalResponse.esphomeEnabled });
    debugLog('[app-settings] --- End ESPHome Flag Resolution ---');
    res.json(finalResponse);
  } catch (error) {
    console.error('[app-settings] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Save Docker app settings
app.post('/api/app-settings', async (req, res) => {
  try {
    const { liveConfigPath, backupFolderPath, theme, esphomeEnabled, packagesEnabled, language, smartBackupEnabled, diffPalette, showOnlyChanges, winterMode } = req.body;

    const existingSettings = await loadDockerSettings();
    const settings = {
      liveConfigPath: liveConfigPath || existingSettings.liveConfigPath || '/config',
      backupFolderPath: backupFolderPath || existingSettings.backupFolderPath || '/media/backups/yaml',
      theme: theme || existingSettings.theme || 'dark',
      language: language || existingSettings.language || 'en',
      esphomeEnabled: typeof esphomeEnabled === 'boolean' ? esphomeEnabled : existingSettings.esphomeEnabled ?? false,
      packagesEnabled: typeof packagesEnabled === 'boolean' ? packagesEnabled : existingSettings.packagesEnabled ?? false,
      smartBackupEnabled: typeof smartBackupEnabled === 'boolean' ? smartBackupEnabled : existingSettings.smartBackupEnabled ?? false,
      diffPalette: diffPalette || existingSettings.diffPalette || 1,
      showOnlyChanges: typeof showOnlyChanges === 'boolean' ? showOnlyChanges : existingSettings.showOnlyChanges ?? false,
      winterMode: typeof winterMode === 'boolean' ? winterMode : existingSettings.winterMode ?? false,
    };

    await saveDockerSettings(settings);
    console.log('[save-docker-settings] Saved Docker app settings:', settings);

    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (error) {
    console.error('[save-docker-settings] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Save Docker HA credentials (fallback when env vars not set)
app.post('/api/docker-ha-credentials', async (req, res) => {
  try {
    const { homeAssistantUrl, longLivedAccessToken } = req.body;

    // Only allow saving credentials in Docker mode and when env vars aren't set
    if (process.env.HOME_ASSISTANT_URL || process.env.LONG_LIVED_ACCESS_TOKEN) {
      return res.status(400).json({ error: 'HA credentials are configured via environment variables' });
    }

    const credentials = {
      home_assistant_url: homeAssistantUrl,
      long_lived_access_token: longLivedAccessToken
    };

    // Ensure data directory exists
    await fs.writeFile(path.join(DATA_DIR, 'docker-ha-credentials.json'), JSON.stringify(credentials, null, 2), 'utf-8');
    console.log('[docker-ha-credentials] Saved Docker HA credentials to', path.join(DATA_DIR, 'docker-ha-credentials.json'));

    res.json({ success: true, message: 'HA credentials saved successfully' });
  } catch (error) {
    console.error('[docker-ha-credentials] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// App settings endpoint (expose config to frontend, excluding sensitive data)
async function loadDockerSettings() {
  const cachedSettings = (global.dockerSettings && typeof global.dockerSettings === 'object') ? global.dockerSettings : {};
  const defaultSettings = {
    liveConfigPath: '/config',
    backupFolderPath: '/media/timemachine',
    theme: process.env.THEME || 'dark',
    language: 'en',
    esphomeEnabled: false,
    packagesEnabled: false,
    smartBackupEnabled: false,
    diffPalette: 1,
    showOnlyChanges: false,
    winterMode: false,
    ...cachedSettings
  };

  try {
    const settingsPath = path.join(DATA_DIR, 'docker-app-settings.json');

    // Check if settings file exists
    try {
      await fs.access(settingsPath);
      const content = await fs.readFile(settingsPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Merge with defaults to ensure all fields are present
      const settings = { ...defaultSettings, ...parsed };

      // Update in-memory settings
      global.dockerSettings = settings;


      debugLog('Loaded settings from file:', settings);
      return settings;
    } catch (err) {
      if (err.code === 'ENOENT') {

      } else {
        console.error('Error loading settings:', err);
      }

      // Ensure in-memory settings are set to defaults
      global.dockerSettings = defaultSettings;
      return defaultSettings;
    }
  } catch (error) {
    console.error('Error in loadDockerSettings:', error);
    // Ensure in-memory settings are set to defaults even if there's an error
    global.dockerSettings = defaultSettings;
    return defaultSettings;
  }
}

/**
 * Resolve the configured live config root and backup root.
 *
 * Addon options win over saved app settings, and both fall back to the
 * container defaults. getAddonOptions() can fail while running standalone, so
 * a failure there falls back to the saved settings.
 *
 * @returns {Promise<{ liveConfigPath: string, backupFolderPath: string }>}
 */
async function getConfiguredRoots() {
  let options = {};
  try {
    options = await getAddonOptions() || {};
  } catch (error) {
    debugLog('[path-safety] Failed to load addon options, falling back to saved settings:', error.message);
  }

  let settings = {};
  try {
    settings = await loadDockerSettings() || {};
  } catch (error) {
    debugLog('[path-safety] Failed to load saved settings, falling back to defaults:', error.message);
  }

  return {
    liveConfigPath: options.liveConfigPath || settings.liveConfigPath || '/config',
    backupFolderPath: options.backupFolderPath || settings.backupFolderPath || '/media/timemachine',
  };
}

/**
 * True when a value is a plain file name: no directory separators, no null
 * bytes, and not the current or parent directory entry.
 *
 * @param {unknown} fileName
 * @returns {boolean}
 */
function isPlainFileName(fileName) {
  if (typeof fileName !== 'string' || !fileName || fileName.includes('\0')) return false;
  if (fileName === '.' || fileName === '..') return false;
  return path.basename(fileName) === fileName;
}

// Save Docker settings to file
async function saveDockerSettings(settings) {
  // Ensure all required fields are present with defaults
  const settingsToSave = {
    liveConfigPath: settings.liveConfigPath || '/config',
    backupFolderPath: settings.backupFolderPath || '/media/timemachine',
    theme: settings.theme || 'dark',
    language: settings.language || 'en',
    esphomeEnabled: settings.esphomeEnabled ?? false,
    packagesEnabled: settings.packagesEnabled ?? false,
    smartBackupEnabled: settings.smartBackupEnabled ?? false,
    diffPalette: settings.diffPalette || 1,
    showOnlyChanges: settings.showOnlyChanges ?? false,
    winterMode: settings.winterMode ?? false
  };

  // Save to file
  const settingsPath = path.join(DATA_DIR, 'docker-app-settings.json');
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
  } catch (error) {
    console.error('[saveDockerSettings] Failed to ensure data directory exists:', error);
  }
  await fs.writeFile(settingsPath, JSON.stringify(settingsToSave, null, 2), 'utf-8');

  console.log('Settings saved successfully to', settingsPath);

  // Update the in-memory settings
  global.dockerSettings = settingsToSave;

  return settingsToSave;
}

const SKIP_BACKUP_DIRS = new Set(['esphome', '.storage', 'packages', '@eaDir', '.Trashes', '.Spotlight-V100', '.fseventsd']);

// Fast recursive function to find backup directories with parallel I/O
async function getBackupDirs(dir, depth = 0) {
  let results = [];

  try {
    const list = await fs.readdir(dir, { withFileTypes: true });
    const dashedPattern = /^\d{4}-\d{2}-\d{2}-\d{6}$/;
    const numericPattern = /^\d{12}$/;

    const tasks = list.map(async (dirent) => {
      if (!dirent.isDirectory() || SKIP_BACKUP_DIRS.has(dirent.name)) return [];
      const fullPath = path.resolve(dir, dirent.name);
      const name = dirent.name;
      let isBackupFolder = dashedPattern.test(name) || numericPattern.test(name);

      if (!isBackupFolder) {
        try {
          const inner = await fs.readdir(fullPath);
          const hasYaml = inner.some(f => f.endsWith('.yaml') || f.endsWith('.yml'));
          const hasKnownFiles = inner.includes('automations.yaml') || inner.includes('scripts.yaml');
          if (hasYaml || hasKnownFiles) {
            isBackupFolder = true;
          }
        } catch (err) { }
      }

      let folderResult = null;
      if (isBackupFolder) {
        let mtime = new Date();
        if (dashedPattern.test(name)) {
          const parts = name.split('-');
          if (parts.length === 4) {
            const timePart = parts[3];
            const hh = timePart.substring(0, 2);
            const mm = timePart.substring(2, 4);
            const ss = timePart.substring(4, 6);
            mtime = new Date(`${parts[0]}-${parts[1]}-${parts[2]}T${hh}:${mm}:${ss}`);
          }
        } else {
          try {
            const stats = await fs.stat(fullPath);
            mtime = stats.mtime;
          } catch (e) { }
        }

        let locked = false;
        try {
          await fs.access(path.join(fullPath, '.lock'));
          locked = true;
        } catch (e) { }

        folderResult = { path: fullPath, folderName: name, mtime, locked };
      }

      let nestedResults = [];
      if (depth < 2 && !isBackupFolder) {
        try {
          nestedResults = await getBackupDirs(fullPath, depth + 1);
        } catch (err) { }
      }

      return folderResult ? [folderResult, ...nestedResults] : nestedResults;
    });

    const nestedArrays = await Promise.all(tasks);
    results = nestedArrays.flat();
  } catch (error) {
    console.error(`[scan-backups] Error reading ${dir}:`, error.message);
  }

  return results.filter(result => !SKIP_BACKUP_DIRS.has(path.basename(result.path)));
}

// Scan backups
app.post('/api/scan-backups', async (req, res) => {
  try {
    const { backupFolderPath } = await getConfiguredRoots();
    const configuredBackupRoot = resolveBackupRootPath(backupFolderPath);
    // The client echoes the raw configured value, which may be a mount name.
    const backupRootPath = resolveBackupRootPath(req.body?.backupRootPath || configuredBackupRoot);
    const mode = req.body?.mode; // Optional mode filter: automations, scripts, lovelace, esphome, packages

    if (!isInside(configuredBackupRoot, backupRootPath)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    let backups = await getBackupDirs(backupRootPath);

    // Sort descending to show newest first
    backups.sort((a, b) => b.folderName.localeCompare(a.folderName));

    // Fast parallel manifest check if mode is specified
    if (mode) {
      const modeChecks = await Promise.all(
        backups.map(async (backup) => {
          try {
            const manifestPath = path.join(backup.path, '.backup_manifest.json');
            const manifestData = await fs.readFile(manifestPath, 'utf8');
            const manifest = JSON.parse(manifestData);

            let hasRelevantFiles = false;
            switch (mode) {
              case 'automations':
                hasRelevantFiles = (manifest.automation_files?.length > 0) ||
                  (manifest.files?.root?.includes('automations.yaml') ?? false);
                break;
              case 'scripts':
                hasRelevantFiles = (manifest.script_files?.length > 0) ||
                  (manifest.files?.root?.includes('scripts.yaml') ?? false);
                break;
              case 'lovelace':
                hasRelevantFiles = (manifest.files?.storage?.some(f => f.startsWith('lovelace'))) ?? false;
                break;
              case 'esphome':
                hasRelevantFiles = (manifest.files?.esphome?.length > 0) ?? false;
                if (!hasRelevantFiles) {
                  // Older manifests may not list esphome files even though
                  // the backup contains them.
                  const esphomeFiles = await listYamlFilesRecursive(path.join(backup.path, 'esphome'));
                  hasRelevantFiles = esphomeFiles.length > 0;
                }
                break;
              case 'packages':
                hasRelevantFiles = (manifest.files?.packages?.length > 0) ?? false;
                if (!hasRelevantFiles) {
                  // Older manifests may not list packages files even though
                  // the backup contains them.
                  const packagesFiles = await listYamlFilesRecursive(path.join(backup.path, 'packages'));
                  hasRelevantFiles = packagesFiles.length > 0;
                }
                break;
              default:
                hasRelevantFiles = true;
            }
            return hasRelevantFiles ? backup : null;
          } catch (manifestErr) {
            return backup;
          }
        })
      );
      backups = modeChecks.filter(Boolean);
    }

    console.log('[scan-backups] Found backups:', backups.length);
    res.json({ backups });
  } catch (error) {
    console.error('[scan-backups] Error:', error);
    if (error.code === 'ENOENT') {
      return res.status(404).json({
        error: `Directory not found: ${error.path}`,
        code: 'DIR_NOT_FOUND'
      });
    }
    res.status(500).json({ error: 'Failed to scan backup directory.', details: error.message });
  }
});

// Check if a snapshot has any changes compared to live config
app.post('/api/check-snapshot-changes', async (req, res) => {
  try {
    const { backupPath, mode } = req.body;

    if (!backupPath) {
      return res.status(400).json({ error: 'backupPath is required' });
    }

    const { liveConfigPath: configPath, backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const hasChanges = await checkSnapshotHasChanges(resolvedBackupPath, configPath, mode || 'automations');
    res.json({ hasChanges });
  } catch (error) {
    console.error('[check-snapshot-changes] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Clear cache after filtering to free memory
app.post('/api/clear-cache', (req, res) => {
  clearBackupCacheEntries();
  res.json({ success: true, message: 'Cache cleared' });
});

// Batch check multiple snapshots for changes (more efficient)
app.post('/api/check-snapshots-batch', async (req, res) => {
  try {
    const { backupPaths, mode } = req.body;

    if (!backupPaths || !Array.isArray(backupPaths)) {
      return res.status(400).json({ error: 'backupPaths array is required' });
    }

    const { liveConfigPath: configPath, backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPaths = backupPaths.map(backupPath => resolveInside(backupRoot, backupPath));
    if (resolvedBackupPaths.some(backupPath => !backupPath)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Check all snapshots in parallel (limit concurrency to avoid overwhelming)
    const BATCH_SIZE = 15;
    const results = {};

    for (let i = 0; i < backupPaths.length; i += BATCH_SIZE) {
      const batch = backupPaths.slice(i, i + BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (backupPath, batchIndex) => {
          try {
            const hasChanges = await checkSnapshotHasChanges(resolvedBackupPaths[i + batchIndex], configPath, mode || 'automations');
            return { path: backupPath, hasChanges };
          } catch (err) {
            // On error, include the backup to be safe
            return { path: backupPath, hasChanges: true };
          }
        })
      );
      batchResults.forEach(r => { results[r.path] = r.hasChanges; });
    }

    res.json({ results });
  } catch (error) {
    console.error('[check-snapshots-batch] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Check if an item matches a cross-backup search query
function itemMatchesBackupSearch(mode, item, normalizedQuery) {
  if (!normalizedQuery) return true;

  if (mode === 'automations' || mode === 'scripts') {
    return [item.alias, item.id].some(value =>
      typeof value === 'string' && value.toLowerCase().includes(normalizedQuery)
    );
  }

  return String(item.name || '').toLowerCase().includes(normalizedQuery);
}

function findLiveItemForBackupItem(liveItems, backupItem) {
  if (backupItem.id) {
    const byId = liveItems.find(live => live.id === backupItem.id);
    if (byId) return byId;
  }
  if (backupItem.alias) {
    return liveItems.find(live => live.alias === backupItem.alias) || null;
  }
  return null;
}

async function getBackupFileChangeStatus(backupPath, relativePath, livePath) {
  let backupContent;
  try {
    const resolvedPath = await resolveFileInBackupChain(backupPath, relativePath);
    backupContent = await fs.readFile(resolvedPath, 'utf-8');
  } catch (err) {
    return 'missing';
  }

  let liveContent = null;
  try {
    liveContent = await fs.readFile(livePath, 'utf-8');
  } catch (err) { /* Live file missing means deleted */ }

  if (liveContent === null) return 'deleted';
  return backupContent === liveContent ? 'unchanged' : 'changed';
}

// Check whether a single backup contains an item matching the query
async function backupMatchesSearch(backupPath, mode, normalizedQuery, showOnlyChanges, context) {
  if (mode === 'automations' || mode === 'scripts') {
    const items = mode === 'automations'
      ? await loadBackupAutomationItems(backupPath)
      : await loadBackupScriptItems(backupPath);

    const matches = items.filter(item => itemMatchesBackupSearch(mode, item, normalizedQuery));
    if (matches.length === 0) return false;
    if (!showOnlyChanges) return true;

    return matches.some(item => {
      const liveItem = findLiveItemForBackupItem(context.liveItems, item);
      if (!liveItem) return true; // Deleted from live config
      return jsyaml.dump(item) !== jsyaml.dump(liveItem); // Changed
    });
  }

  let fileNames;
  if (mode === 'lovelace') {
    fileNames = await getBackupLovelaceFileNames(backupPath);
  } else if (mode === 'esphome') {
    fileNames = await getBackupEsphomeFileNames(backupPath);
  } else if (mode === 'packages') {
    fileNames = await getBackupPackagesFileNames(backupPath);
  } else {
    return false;
  }

  const matches = fileNames.filter(fileName => itemMatchesBackupSearch(mode, { name: fileName }, normalizedQuery));
  if (matches.length === 0) return false;
  if (!showOnlyChanges) return true;

  for (const fileName of matches) {
    let relativePath;
    let livePath;
    if (mode === 'lovelace') {
      relativePath = path.join('.storage', fileName);
      livePath = path.join(context.liveConfigPath, '.storage', fileName);
    } else if (mode === 'esphome') {
      relativePath = path.join('esphome', fileName);
      livePath = path.join(context.liveEsphomeDir, fileName);
    } else {
      relativePath = path.join('packages', fileName);
      livePath = path.join(context.livePackagesDir, fileName);
    }

    const status = await getBackupFileChangeStatus(backupPath, relativePath, livePath);
    if (status === 'changed' || status === 'deleted') return true;
  }

  return false;
}

// Cross-backup item search. Returns only backups that contain a matching item,
// optionally restricted to snapshots where that item changed or was deleted.
app.post('/api/search-backups', async (req, res) => {
  try {
    const {
      backupRootPath: requestedBackupRootPath,
      mode = 'automations',
      query,
      showOnlyChanges = false
    } = req.body || {};

    const { liveConfigPath: configPath, backupFolderPath } = await getConfiguredRoots();
    const configuredBackupRoot = resolveBackupRootPath(backupFolderPath);
    const backupRootPath = resolveBackupRootPath(requestedBackupRootPath || configuredBackupRoot);

    if (!isInside(configuredBackupRoot, backupRootPath)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const rawQuery = typeof query === 'string' ? query.trim() : '';
    const normalizedQuery = rawQuery.toLowerCase();

    let backups = await getBackupDirs(path.resolve(backupRootPath));
    backups.sort((a, b) => b.folderName.localeCompare(a.folderName));

    if (backups.length === 0 || !normalizedQuery) {
      return res.json({ backups, query: rawQuery, scanned: backups.length });
    }

    const context = {
      liveConfigPath: configPath,
      liveEsphomeDir: process.env.ESPHOME_CONFIG_PATH || path.join(configPath, 'esphome'),
      livePackagesDir: path.join(configPath, 'packages'),
      liveItems: []
    };

    if (mode === 'automations' || mode === 'scripts') {
      context.liveItems = await loadLiveItemsForMode(mode, configPath);
    }

    const searchBackup = async (backup) => {
      try {
        const matches = await backupMatchesSearch(
          backup.path,
          mode,
          normalizedQuery,
          Boolean(showOnlyChanges),
          context
        );
        return matches ? backup : null;
      } catch (err) {
        console.error(`[search-backups] Failed to inspect ${backup.path}:`, err.message);
        return null;
      }
    };

    // Streaming mode: emit matches as soon as they are found so the UI can render
    // results while the scan is still running. Non-streaming clients still get JSON.
    if (req.body && req.body.stream) {
      res.status(200).set({
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders();

      let aborted = false;
      res.on('close', () => { aborted = true; });

      const writeEvent = (event) => {
        if (aborted || res.writableEnded) return;
        res.write(JSON.stringify(event) + '\n');
      };

      writeEvent({ type: 'start', query: rawQuery, total: backups.length });

      const CONCURRENCY = 12;
      const results = new Array(backups.length);
      let cursor = 0;
      let nextToFlush = 0;
      let scanned = 0;
      let matchedCount = 0;
      let lastReportedMatched = -1;
      let lastProgressAt = 0;

      const flushReady = () => {
        while (nextToFlush < backups.length && results[nextToFlush] !== undefined) {
          const match = results[nextToFlush];
          if (match) {
            matchedCount++;
            writeEvent({ type: 'backup', backup: match });
          }
          nextToFlush++;
        }

        if (aborted) return;
        const now = Date.now();
        if (now - lastProgressAt > 150 || scanned === backups.length || matchedCount !== lastReportedMatched) {
          lastProgressAt = now;
          lastReportedMatched = matchedCount;
          writeEvent({ type: 'progress', scanned, total: backups.length, matched: matchedCount });
        }
      };

      const worker = async () => {
        while (!aborted) {
          const index = cursor++;
          if (index >= backups.length) return;
          results[index] = await searchBackup(backups[index]);
          scanned++;
          flushReady();
        }
      };

      const workerCount = Math.min(CONCURRENCY, backups.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (!aborted) {
        writeEvent({ type: 'done', query: rawQuery, scanned: backups.length, matched: matchedCount });
        res.end();
      }

      console.log(`[search-backups] "${rawQuery}" matched ${matchedCount} of ${backups.length} backups (mode: ${mode}, streamed)`);
      return;
    }

    const matchedBackups = [];
    const BATCH_SIZE = 8;

    for (let i = 0; i < backups.length; i += BATCH_SIZE) {
      const batch = backups.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(batch.map(searchBackup));
      matchedBackups.push(...results.filter(Boolean));
    }

    console.log(`[search-backups] "${rawQuery}" matched ${matchedBackups.length} of ${backups.length} backups (mode: ${mode})`);
    res.json({ backups: matchedBackups, query: rawQuery, scanned: backups.length });
  } catch (error) {
    console.error('[search-backups] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Helper function to check if a single snapshot has changes (mode-aware)
async function checkSnapshotHasChanges(backupPath, configPath, mode) {
  // Check only the relevant files based on mode
  if (mode === 'automations') {
    return await checkAutomationsChanges(backupPath, configPath);
  } else if (mode === 'scripts') {
    return await checkScriptsChanges(backupPath, configPath);
  } else if (mode === 'lovelace') {
    return await checkLovelaceChanges(backupPath, configPath);
  } else if (mode === 'esphome') {
    return await checkEsphomeChanges(backupPath, configPath);
  } else if (mode === 'packages') {
    return await checkPackagesChanges(backupPath, configPath);
  }

  // Default: check automations
  return await checkAutomationsChanges(backupPath, configPath);
}

// Check automations for changes (supports split configs)
function normalizeAutomationData(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') return [data];
  return [];
}

function normalizeItemId(value) {
  if (value === undefined || value === null) return null;
  const str = String(value).trim();
  return str === '' ? null : str;
}

function normalizeItemAlias(value) {
  if (typeof value !== 'string') return null;
  const str = value.trim();
  return str === '' ? null : str;
}

function matchLiveItems(itemIdentifiers, allItems) {
  const descriptors = (itemIdentifiers || []).map((itemReq) =>
    typeof itemReq === 'object' && itemReq !== null
      ? itemReq
      : { _uid: itemReq, id: itemReq, alias: itemReq }
  );
  const liveItems = {};
  const matchedKeys = new Set();
  const usedIndices = new Set();

  // Pass 1: exact normalized ID match
  descriptors.forEach((descriptor) => {
    const key = descriptor._uid || descriptor.id || descriptor.alias;
    if (!key || matchedKeys.has(key)) return;
    const targetId = normalizeItemId(descriptor.id);
    if (!targetId) return;

    const matchIdx = allItems.findIndex(
      (item, idx) => !usedIndices.has(idx) && normalizeItemId(item.id) === targetId
    );
    if (matchIdx !== -1) {
      usedIndices.add(matchIdx);
      matchedKeys.add(key);
      liveItems[key] = allItems[matchIdx];
    }
  });

  // Pass 2: exact alias match (do not pair two items with conflicting IDs)
  descriptors.forEach((descriptor) => {
    const key = descriptor._uid || descriptor.id || descriptor.alias;
    if (!key || matchedKeys.has(key)) return;
    const targetAlias = normalizeItemAlias(descriptor.alias);
    if (!targetAlias) return;
    const targetId = normalizeItemId(descriptor.id);

    const matchIdx = allItems.findIndex((item, idx) => {
      if (usedIndices.has(idx)) return false;
      if (normalizeItemAlias(item.alias) !== targetAlias) return false;
      const liveId = normalizeItemId(item.id);
      if (targetId && liveId && liveId !== targetId) return false;
      return true;
    });
    if (matchIdx !== -1) {
      usedIndices.add(matchIdx);
      matchedKeys.add(key);
      liveItems[key] = allItems[matchIdx];
    }
  });

  // Pass 3: index fallback only for anonymous items lacking both id and alias
  descriptors.forEach((descriptor) => {
    const key = descriptor._uid || descriptor.id || descriptor.alias;
    if (!key || matchedKeys.has(key)) return;
    if (normalizeItemId(descriptor.id) || normalizeItemAlias(descriptor.alias)) return;

    if (typeof descriptor.index === 'number' && descriptor.index >= 0 && descriptor.index < allItems.length) {
      const candidate = allItems[descriptor.index];
      if (!usedIndices.has(descriptor.index) && !normalizeItemId(candidate.id) && !normalizeItemAlias(candidate.alias)) {
        usedIndices.add(descriptor.index);
        matchedKeys.add(key);
        liveItems[key] = candidate;
      }
    }
  });

  return liveItems;
}

async function checkAutomationsChanges(backupPath, configPath) {
  try {
    // Get all automation file paths from configuration.yaml
    const { automationPaths } = await getConfigFilePathsCached(configPath);

    // Load backup automations (check both root automations.yaml and any backed-up directories/files)
    // We search all files in the backup that match the automation file pattern
    let backupArray = [];
    const manifestPath = path.join(backupPath, '.backup_manifest.json');
    try {
      const manifestData = await fs.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(manifestData);
      let autoFiles = null;
      if (manifest.automation_files) {
        autoFiles = manifest.automation_files;
      } else if (manifest.files && manifest.files.root) {
        autoFiles = manifest.files.root.filter(f =>
          f === 'automations.yaml' ||
          f.startsWith('automations/') ||
          f.match(/^[^/]+\/.*\.ya?ml$/)
        );
      }

      if (autoFiles) {
        for (const file of autoFiles) {
          try {
            const filePath = await resolveFileInBackupChain(backupPath, file);
            const fileData = await loadYamlWithCache(filePath);
            backupArray = backupArray.concat(normalizeAutomationData(fileData));
          } catch (err) { /* Skip */ }
        }
      }
    } catch (e) {
      // Fallback for old backups
      try {
        const backupFile = path.join(backupPath, 'automations.yaml');
        const backupData = await loadYamlWithCache(backupFile);
        backupArray = Array.isArray(backupData) ? backupData : [];
      } catch (err) { /* No backup file */ }
    }

    // Load all live automations from all configured paths
    let liveArray = [];
    for (const filePath of automationPaths) {
      try {
        const fileData = await loadYamlWithCache(filePath);
        liveArray = liveArray.concat(normalizeAutomationData(fileData));
      } catch (err) { /* File not found, skip */ }
    }

    // Only check for deleted or modified items (not new items, since UI only shows backup items)
    const descriptors = backupArray.map((item, idx) => {
      const normId = normalizeItemId(item.id);
      const normAlias = normalizeItemAlias(item.alias);
      return {
        _uid: `__chk_${idx}`,
        id: normId,
        alias: normAlias,
        index: idx
      };
    });
    const matchedLive = matchLiveItems(descriptors, liveArray);

    for (let idx = 0; idx < backupArray.length; idx++) {
      const backupItem = backupArray[idx];
      if (!normalizeItemId(backupItem.id) && !normalizeItemAlias(backupItem.alias)) continue;

      const liveItem = matchedLive[`__chk_${idx}`];
      if (!liveItem) return true; // Deleted

      if (jsyaml.dump(backupItem) !== jsyaml.dump(liveItem)) return true; // Modified
    }

    return false;
  } catch (err) {
    console.error('[checkAutomationsChanges] Error:', err);
    return true;
  }
}


// Check scripts for changes (supports split configs)
async function checkScriptsChanges(backupPath, configPath) {
  try {
    // Get all script file paths from configuration.yaml
    const { scriptPaths } = await getConfigFilePathsCached(configPath);

    // Load backup scripts
    let backupScripts = {};
    const manifestPath = path.join(backupPath, '.backup_manifest.json');
    try {
      const manifestData = await fs.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(manifestData);
      let scriptFiles = null;
      if (manifest.script_files) {
        scriptFiles = manifest.script_files;
      } else if (manifest.files && manifest.files.root) {
        scriptFiles = manifest.files.root.filter(f =>
          f === 'scripts.yaml' ||
          f.startsWith('scripts/') ||
          f.match(/^[^/]+\/.*\.ya?ml$/)
        );
      }

      if (scriptFiles) {
        for (const file of scriptFiles) {
          try {
            const filePath = await resolveFileInBackupChain(backupPath, file);
            const fileData = await loadYamlWithCache(filePath);
            if (fileData && typeof fileData === 'object' && !Array.isArray(fileData)) {
              Object.assign(backupScripts, fileData);
            }
          } catch (err) { /* Skip */ }
        }
      }
    } catch (e) {
      // Fallback for old backups
      try {
        const backupFile = path.join(backupPath, 'scripts.yaml');
        const backupRaw = await loadYamlWithCache(backupFile);
        backupScripts = (backupRaw && typeof backupRaw === 'object' && !Array.isArray(backupRaw)) ? backupRaw : {};
      } catch (err) { /* No backup file */ }
    }

    // Load all live scripts from all configured paths
    let liveScripts = {};
    for (const filePath of scriptPaths) {
      try {
        const fileData = await loadYamlWithCache(filePath);
        if (fileData && typeof fileData === 'object' && !Array.isArray(fileData)) {
          // Merge scripts from this file
          Object.assign(liveScripts, fileData);
        }
      } catch (err) { /* File not found, skip */ }
    }

    // Only check for deleted or modified items (not new items, since UI only shows backup items)
    for (const scriptId of Object.keys(backupScripts)) {
      if (!liveScripts[scriptId]) return true; // Deleted
      if (jsyaml.dump(backupScripts[scriptId]) !== jsyaml.dump(liveScripts[scriptId])) return true; // Modified
    }

    return false;
  } catch (err) {
    console.error('[checkScriptsChanges] Error:', err);
    return true;
  }
}


// Check lovelace files for changes
async function checkLovelaceChanges(backupPath, configPath) {
  try {
    const backupFiles = await getBackupLovelaceFileNames(backupPath);
    const liveStorageDir = path.join(configPath, '.storage');

    for (const file of backupFiles) {
      const relativePath = path.join('.storage', file);
      const resolvedPath = await resolveFileInBackupChain(backupPath, relativePath);
      const [backupContent, liveContent] = await Promise.all([
        fs.readFile(resolvedPath, 'utf-8').catch(() => null),
        fs.readFile(path.join(liveStorageDir, file), 'utf-8').catch(() => null)
      ]);

      if (backupContent !== liveContent) return true;
    }

    // Also check for NEW lovelace files in live
    const liveFiles = await readdirCached(liveStorageDir).catch(() => []);
    const liveLovelaceFiles = liveFiles.filter(f => f.startsWith('lovelace'));
    for (const file of liveLovelaceFiles) {
      if (!backupFiles.includes(file)) return true; // New file added
    }

    return false;
  } catch (err) {
    console.error('[checkLovelaceChanges] Error:', err);
    return true;
  }
}

// Compare a manifest-backed backup directory (esphome/packages) against live.
// Resolves files through the backup chain so smart backups are handled, and
// walks subdirectories because both backup types are copied recursively.
async function checkBackupDirectoryChanges(backupPath, dirName, liveDir) {
  const backupFiles = dirName === 'esphome'
    ? await getBackupEsphomeFileNames(backupPath)
    : await getBackupPackagesFileNames(backupPath);

  for (const file of backupFiles) {
    let liveFile;
    try {
      liveFile = resolveWithinDirectory(liveDir, file);
    } catch (err) {
      continue;
    }

    const resolvedPath = await resolveFileInBackupChain(backupPath, path.join(dirName, file));
    const [backupContent, liveContent] = await Promise.all([
      fs.readFile(resolvedPath, 'utf-8').catch(() => null),
      fs.readFile(liveFile, 'utf-8').catch(() => null)
    ]);

    if (backupContent === null && liveContent !== null) return true;
    if (backupContent !== null && liveContent === null) return true;
    if (backupContent !== liveContent) return true;
  }

  // New files added to live after this snapshot was taken
  const liveFiles = await listYamlFilesRecursive(liveDir).catch(() => []);
  for (const file of liveFiles) {
    if (!backupFiles.includes(file)) return true;
  }

  return false;
}

// Check esphome files for changes
async function checkEsphomeChanges(backupPath, configPath) {
  try {
    const liveEsphomeDir = process.env.ESPHOME_CONFIG_PATH || path.join(configPath, 'esphome');
    return await checkBackupDirectoryChanges(backupPath, 'esphome', liveEsphomeDir);
  } catch (err) {
    console.error('[checkEsphomeChanges] Error:', err);
    return true;
  }
}

// Check packages files for changes
async function checkPackagesChanges(backupPath, configPath) {
  try {
    const livePackagesDir = path.join(configPath, 'packages');
    return await checkBackupDirectoryChanges(backupPath, 'packages', livePackagesDir);
  } catch (err) {
    console.error('[checkPackagesChanges] Error:', err);
    return true;
  }
}

// Read a backup manifest. Returns null for old backups without a manifest.
async function readBackupManifest(backupPath) {
  try {
    const manifestPath = path.join(backupPath, '.backup_manifest.json');
    const manifestData = await fs.readFile(manifestPath, 'utf8');
    return JSON.parse(manifestData);
  } catch (err) {
    return null;
  }
}

// Load all automations from a backup (supports split configs and chain-inherited files)
async function loadBackupAutomationItems(backupPath) {
  let allAutomations = [];
  const manifest = await readBackupManifest(backupPath);

  if (manifest) {
    let autoFiles = null;
    if (manifest.automation_files) {
      autoFiles = manifest.automation_files;
    } else if (manifest.files && manifest.files.root) {
      autoFiles = manifest.files.root.filter(f =>
        f === 'automations.yaml' ||
        f.startsWith('automations/') ||
        f.match(/^[^/]+\/.*\.ya?ml$/) // e.g., "auto_dir/lights.yaml"
      );
    }

    if (autoFiles) {
      for (const file of autoFiles) {
        try {
          const filePath = await resolveFileInBackupChain(backupPath, file);
          const fileData = await loadYamlWithCache(filePath);
          allAutomations = allAutomations.concat(normalizeAutomationData(fileData));
        } catch (err) { /* File not found, skip */ }
      }

      if (allAutomations.length > 0) {
        return allAutomations;
      }

      // If we have explicit list OR it included standard file, return what we found (even if empty)
      if (manifest.automation_files || autoFiles.includes('automations.yaml')) {
        return allAutomations;
      }
    }
  }

  // Fallback: try standard automations.yaml
  try {
    const automationsFile = await resolveFileInBackupChain(backupPath, 'automations.yaml');
    const automations = await loadYamlWithCache(automationsFile) || [];
    allAutomations = normalizeAutomationData(automations);
  } catch (err) { /* No automations.yaml */ }

  return allAutomations;
}

function processScriptData(data) {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return Object.keys(data).map(scriptId => ({
      id: scriptId,
      ...data[scriptId]
    }));
  } else if (Array.isArray(data)) {
    return data;
  }
  return [];
}

// Load all scripts from a backup (supports split configs and chain-inherited files)
async function loadBackupScriptItems(backupPath) {
  let allScripts = [];
  const manifest = await readBackupManifest(backupPath);

  if (manifest) {
    let scriptFiles = null;
    if (manifest.script_files) {
      scriptFiles = manifest.script_files;
    } else if (manifest.files && manifest.files.root) {
      scriptFiles = manifest.files.root.filter(f =>
        f === 'scripts.yaml' ||
        f.startsWith('scripts/') ||
        f.match(/^[^/]+\/.*\.ya?ml$/) // e.g., "script_dir/utilities.yaml"
      );
    }

    if (scriptFiles) {
      for (const file of scriptFiles) {
        try {
          const filePath = await resolveFileInBackupChain(backupPath, file);
          const fileData = await loadYamlWithCache(filePath);
          allScripts = allScripts.concat(processScriptData(fileData));
        } catch (err) { /* File not found, skip */ }
      }

      if (allScripts.length > 0) {
        return allScripts;
      }

      if (manifest.script_files || scriptFiles.includes('scripts.yaml')) {
        return allScripts;
      }
    }
  }

  // Fallback: try standard scripts.yaml
  try {
    const scriptsFile = await resolveFileInBackupChain(backupPath, 'scripts.yaml');
    const scriptsData = await loadYamlWithCache(scriptsFile);
    allScripts = processScriptData(scriptsData);
  } catch (err) { /* No scripts.yaml */ }

  return allScripts;
}

async function getBackupLovelaceFileNames(backupPath) {
  const manifest = await readBackupManifest(backupPath);
  if (manifest && manifest.files && manifest.files.storage) {
    return manifest.files.storage.filter(f => f.startsWith('lovelace'));
  }

  const lovelaceDir = path.join(backupPath, '.storage');
  const files = await fs.readdir(lovelaceDir);
  return files.filter(f => f.startsWith('lovelace'));
}

async function getBackupEsphomeFileNames(backupPath) {
  const manifest = await readBackupManifest(backupPath);
  if (manifest && manifest.files && manifest.files.esphome) {
    return manifest.files.esphome;
  }

  const esphomeDir = path.join(backupPath, 'esphome');
  return await listYamlFilesRecursive(esphomeDir);
}

async function getBackupPackagesFileNames(backupPath) {
  const manifest = await readBackupManifest(backupPath);
  if (manifest && manifest.files && manifest.files.packages) {
    return manifest.files.packages;
  }

  const packagesDir = path.join(backupPath, 'packages');
  try {
    return await listYamlFilesRecursive(packagesDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

// Load live automation or script items once for cross-backup searches
async function loadLiveItemsForMode(mode, configPath) {
  const { automationPaths, scriptPaths } = await getConfigFilePaths(configPath);
  const filePaths = mode === 'automations' ? automationPaths : scriptPaths;
  let allItems = [];

  for (const filePath of filePaths) {
    try {
      const fileData = await loadYamlWithCache(filePath);
      if (mode === 'automations') {
        allItems = allItems.concat(normalizeAutomationData(fileData));
      } else if (mode === 'scripts') {
        if (fileData && typeof fileData === 'object' && !Array.isArray(fileData)) {
          allItems = allItems.concat(processScriptData(fileData));
        } else if (Array.isArray(fileData)) {
          allItems = allItems.concat(fileData);
        }
      }
    } catch (err) { /* File not found, skip */ }
  }

  return allItems;
}

// Get backup automations (supports split configs)
app.post('/api/get-backup-automations', async (req, res) => {
  try {
    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, req.body?.backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const automations = await loadBackupAutomationItems(resolvedBackupPath);
    res.json({ automations });
  } catch (error) {
    console.error('[get-backup-automations] Error:', error);
    res.status(500).json({ error: error.message });
  }
});


// Get backup scripts (supports split configs)
app.post('/api/get-backup-scripts', async (req, res) => {
  try {
    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, req.body?.backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const scripts = await loadBackupScriptItems(resolvedBackupPath);
    res.json({ scripts });
  } catch (error) {
    console.error('[get-backup-scripts] Error:', error);
    res.status(500).json({ error: error.message });
  }
});


// Get live items (automations or scripts) - supports split configs
app.post('/api/get-live-items', async (req, res) => {
  try {
    const { itemIdentifiers, mode } = req.body;
    const { liveConfigPath: configPath } = await getConfiguredRoots();

    // Get all file paths from configuration.yaml
    const allItems = await loadLiveItemsForMode(mode, configPath);

    const liveItems = matchLiveItems(itemIdentifiers, allItems);

    res.json({ liveItems });
  } catch (error) {
    console.error('[get-live-items] Error:', error);
    res.status(500).json({ error: error.message });
  }
});


// Get live automation (supports split configs)
app.post('/api/get-live-automation', async (req, res) => {
  try {
    const { automationIdentifier } = req.body;
    const { liveConfigPath: configPath } = await getConfiguredRoots();

    // Get all automation file paths from configuration.yaml
    const { automationPaths } = await getConfigFilePaths(configPath);

    // Search all automation files for the requested automation
    let automation = null;
    for (const filePath of automationPaths) {
      try {
        const automations = await loadYamlWithCache(filePath) || [];
        automation = normalizeAutomationData(automations).find(a => a.id === automationIdentifier || a.alias === automationIdentifier);
        if (automation) break;
      } catch (err) { /* File not found, continue */ }
    }

    if (!automation) {
      return res.status(404).json({ error: 'Automation not found' });
    }

    res.json({ automation });
  } catch (error) {
    console.error('[get-live-automation] Error:', error);
    res.status(404).json({ error: error.message });
  }
});


// Get live script (supports split configs)
app.post('/api/get-live-script', async (req, res) => {
  try {
    const { automationIdentifier } = req.body;
    const { liveConfigPath: configPath } = await getConfiguredRoots();

    // Get all script file paths from configuration.yaml
    const { scriptPaths } = await getConfigFilePaths(configPath);

    // Search all script files for the requested script
    let script = null;
    for (const filePath of scriptPaths) {
      try {
        const scriptsData = await loadYamlWithCache(filePath);
        // Scripts can be in dictionary format (key: script_id, value: script object)
        if (scriptsData && typeof scriptsData === 'object' && !Array.isArray(scriptsData)) {
          if (scriptsData[automationIdentifier]) {
            script = { id: automationIdentifier, ...scriptsData[automationIdentifier] };
            break;
          }
          // Also search by alias
          for (const [id, scriptObj] of Object.entries(scriptsData)) {
            if (scriptObj.alias === automationIdentifier) {
              script = { id, ...scriptObj };
              break;
            }
          }
          if (script) break;
        } else if (Array.isArray(scriptsData)) {
          // Fallback for array format
          script = scriptsData.find(s => s.id === automationIdentifier || s.alias === automationIdentifier);
          if (script) break;
        }
      } catch (err) { /* File not found, continue */ }
    }

    if (!script) {
      return res.status(404).json({ error: 'Script not found' });
    }

    res.json({ script });
  } catch (error) {
    console.error('[get-live-script] Error:', error);
    res.status(404).json({ error: error.message });
  }
});


// Helper to find the full range of a YAML item including comments and structure
function findFullRange(content, node, isListItem) {
  let start = node.range[0];
  let end = node.range[1];

  // 1. Find the start of the item structure (dash or key)
  if (isListItem) {
    // Scan backwards for dash
    while (start > 0 && content[start] !== '-') {
      start--;
    }
  } else {
    // For map item (script), node is the value. We need to find the key.
    // Scan backwards for ':'
    while (start > 0 && content[start] !== ':') {
      start--;
    }
    // Now scan backwards for the key start (start of line or after whitespace)
    if (start > 0) {
      // Scan back to newline or start of file.
      while (start > 0 && content[start - 1] !== '\n') {
        start--;
      }
    }
  }

  // 2. Scan backwards for comments and empty lines
  let current = start;
  while (current > 0) {
    const prevChar = content[current - 1];
    if (prevChar === '\n') {
      // Check the line before this newline
      let lineEnd = current - 1;
      let lineStart = lineEnd;
      while (lineStart > 0 && content[lineStart - 1] !== '\n') {
        lineStart--;
      }
      const line = content.substring(lineStart, lineEnd);
      if (line.trim().startsWith('#') || line.trim() === '') {
        // Include this line
        current = lineStart;
      } else {
        // This line is content (previous item), stop.
        break;
      }
    } else {
      // Consume spaces/indentation before the item start
      current--;
    }
  }
  start = current;

  return [start, end];
}

// Restore automation
app.post('/api/restore-automation', async (req, res) => {
  try {
    const { backupPath, automationIdentifier, timezone, smartBackupEnabled } = req.body;

    if (!backupPath || !automationIdentifier) {
      return res.status(400).json({ error: 'Missing required parameters: backupPath and automationIdentifier' });
    }

    const { liveConfigPath: configuredLiveConfigPath, backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Perform a backup before restoring
    let effectiveSmartBackup = smartBackupEnabled;
    if (typeof smartBackupEnabled === 'undefined') {
      const scheduledJobsData = await loadScheduledJobs();
      const defaultJob = scheduledJobsData.jobs?.['default-backup-job'] || {};
      effectiveSmartBackup = defaultJob.smartBackupEnabled ?? false;
    }
    await performBackup(configuredLiveConfigPath, backupFolderPath, 'pre-restore', false, 100, timezone, effectiveSmartBackup);

    const configPath = configuredLiveConfigPath;

    // Find which file in the backup contains the requested automation
    let relativeFilePath = 'automations.yaml';
    let backupFilePath = null;

    let autoFiles = null;
    try {
      const manifestPath = path.join(resolvedBackupPath, '.backup_manifest.json');
      const manifestData = await fs.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(manifestData);

      if (manifest.automation_files) {
        autoFiles = manifest.automation_files;
      } else if (manifest.files && manifest.files.root) {
        autoFiles = manifest.files.root.filter(f =>
          f === 'automations.yaml' ||
          f.startsWith('automations/') ||
          f.match(/^[^/]+\/.*\.ya?ml$/)
        );
      }

      if (autoFiles) {
        for (const file of autoFiles) {
          try {
            const potentialBackupPath = await resolveFileInBackupChain(resolvedBackupPath, file);
            const data = await loadYamlWithCache(potentialBackupPath);
            if (normalizeAutomationData(data).some(a => a.id === automationIdentifier || a.alias === automationIdentifier)) {
              relativeFilePath = file;
              backupFilePath = potentialBackupPath;
              break;
            }
          } catch (err) { /* Skip */ }
        }
      }
    } catch (e) { /* Proceed to fallback */ }

    if (!backupFilePath) {
      // Fallback: search the backup chain for automations.yaml
      backupFilePath = await resolveFileInBackupChain(resolvedBackupPath, 'automations.yaml');
    }

    // Determine target live file path
    const liveFilePath = resolveInside(configPath, relativeFilePath);
    if (!liveFilePath) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    const backupContent = await fs.readFile(backupFilePath, 'utf-8');

    // Read live contents
    let liveContent = '';
    try {
      liveContent = await fs.readFile(liveFilePath, 'utf-8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      liveContent = '[]';
    }

    // Parse documents (preserves ranges)
    const liveDoc = YAML.parseDocument(liveContent);
    const backupDoc = YAML.parseDocument(backupContent);

    // Split configs using !include_dir_list store one automation per file as a
    // mapping rather than a list. Restoring one means replacing the whole file.
    const backupData = backupDoc.toJSON();
    if (backupData && !Array.isArray(backupData) && typeof backupData === 'object') {
      const matches = backupData.id === automationIdentifier || backupData.alias === automationIdentifier;
      if (!matches) {
        return res.status(404).json({ error: 'Automation not found in backup' });
      }
      await fs.writeFile(liveFilePath, backupContent, 'utf-8');
      return res.json({ success: true, message: `Automation restored successfully to ${relativeFilePath}` });
    }

    // Find backup node
    const backupItems = backupDoc.contents?.items || [];
    const backupIndex = backupItems.findIndex(item => {
      const obj = item.toJSON();
      return obj.id === automationIdentifier || obj.alias === automationIdentifier;
    });
    if (backupIndex === -1) {
      return res.status(404).json({ error: 'Automation not found in backup' });
    }
    const backupNode = backupItems[backupIndex];
    const [backupStart, backupEnd] = findFullRange(backupContent, backupNode, true);
    const backupSnippet = backupContent.substring(backupStart, backupEnd);

    // Find live node
    const liveItems = liveDoc.contents?.items || [];
    const liveIndex = liveItems.findIndex(item => {
      const obj = item.toJSON();
      return obj.id === automationIdentifier || obj.alias === automationIdentifier;
    });

    let newLiveContent;
    if (liveIndex !== -1) {
      const liveNode = liveItems[liveIndex];
      const [liveStart, liveEnd] = findFullRange(liveContent, liveNode, true);
      newLiveContent = liveContent.substring(0, liveStart) + backupSnippet + liveContent.substring(liveEnd);
    } else {
      const prefix = (liveContent.length > 0 && !liveContent.endsWith('\n')) ? '\n' : '';
      newLiveContent = liveContent + prefix + backupSnippet;
    }

    // Write back
    await fs.writeFile(liveFilePath, newLiveContent, 'utf-8');

    res.json({ success: true, message: `Automation restored successfully to ${relativeFilePath}` });
  } catch (error) {
    console.error('[restore-automation] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Restore script
// Restore script
app.post('/api/restore-script', async (req, res) => {
  try {
    const { backupPath, automationIdentifier: scriptIdentifier, timezone, smartBackupEnabled } = req.body;

    if (!backupPath || !scriptIdentifier) {
      return res.status(400).json({ error: 'Missing required parameters: backupPath and automationIdentifier' });
    }

    const { liveConfigPath: configuredLiveConfigPath, backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Perform a backup before restoring
    let effectiveSmartBackup = smartBackupEnabled;
    if (typeof smartBackupEnabled === 'undefined') {
      const scheduledJobsData = await loadScheduledJobs();
      const defaultJob = scheduledJobsData.jobs?.['default-backup-job'] || {};
      effectiveSmartBackup = defaultJob.smartBackupEnabled ?? false;
    }
    await performBackup(configuredLiveConfigPath, backupFolderPath, 'pre-restore', false, 100, timezone, effectiveSmartBackup);

    const configPath = configuredLiveConfigPath;

    // Find which file in the backup contains the requested script
    let relativeFilePath = 'scripts.yaml';
    let backupFilePath = null;

    let scriptFiles = null;
    try {
      const manifestPath = path.join(resolvedBackupPath, '.backup_manifest.json');
      const manifestData = await fs.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(manifestData);

      if (manifest.script_files) {
        scriptFiles = manifest.script_files;
      } else if (manifest.files && manifest.files.root) {
        scriptFiles = manifest.files.root.filter(f =>
          f === 'scripts.yaml' ||
          f.startsWith('scripts/') ||
          f.match(/^[^/]+\/.*\.ya?ml$/)
        );
      }

      if (scriptFiles) {
        for (const file of scriptFiles) {
          try {
            const potentialBackupPath = await resolveFileInBackupChain(resolvedBackupPath, file);
            const data = await loadYamlWithCache(potentialBackupPath);
            if (data && typeof data === 'object' && !Array.isArray(data)) {
              if (data[scriptIdentifier] || Object.values(data).some(s => s.alias === scriptIdentifier)) {
                relativeFilePath = file;
                backupFilePath = potentialBackupPath;
                break;
              }
            }
          } catch (err) { /* Skip */ }
        }
      }
    } catch (e) { /* Proceed to fallback */ }

    if (!backupFilePath) {
      backupFilePath = await resolveFileInBackupChain(resolvedBackupPath, 'scripts.yaml');
    }

    const liveFilePath = resolveInside(configPath, relativeFilePath);
    if (!liveFilePath) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    const backupContent = await fs.readFile(backupFilePath, 'utf-8');

    // Read live contents
    let liveContent = '';
    try {
      liveContent = await fs.readFile(liveFilePath, 'utf-8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      liveContent = '{}';
    }

    // Parse documents (preserves ranges)
    const liveDoc = YAML.parseDocument(liveContent);
    const backupDoc = YAML.parseDocument(backupContent);

    // Find backup node
    const backupNode = backupDoc.get(scriptIdentifier);
    if (!backupNode) {
      return res.status(404).json({ error: 'Script not found in backup' });
    }
    const [backupStart, backupEnd] = findFullRange(backupContent, backupNode, false);
    const backupSnippet = backupContent.substring(backupStart, backupEnd);

    // Find live node
    const liveNode = liveDoc.get(scriptIdentifier);

    let newLiveContent;
    if (liveNode) {
      const [liveStart, liveEnd] = findFullRange(liveContent, liveNode, false);
      newLiveContent = liveContent.substring(0, liveStart) + backupSnippet + liveContent.substring(liveEnd);
    } else {
      const prefix = (liveContent.length > 0 && !liveContent.endsWith('\n')) ? '\n' : '';
      newLiveContent = liveContent + prefix + backupSnippet;
    }

    // Write back
    await fs.writeFile(liveFilePath, newLiveContent, 'utf-8');

    res.json({ success: true, message: `Script restored successfully to ${relativeFilePath}` });
  } catch (error) {
    console.error('[restore-script] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Reload Home Assistant
app.post('/api/reload-home-assistant', async (req, res) => {
  try {
    const { service } = req.body;

    if (!service) {
      return res.status(400).json({ error: 'Missing required parameter: service' });
    }

    const auth = await getHomeAssistantAuth();

    if (!auth.baseUrl || !auth.token) {
      return res.status(400).json({ error: 'Home Assistant access is not configured for this environment.' });
    }

    const serviceUrl = `${auth.baseUrl}/services/${service.replace('.', '/')}`;
    const headers = {
      'Authorization': `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };

    if (auth.source === 'supervisor') {
      headers['X-Supervisor-Token'] = auth.token;
    }

    // Make async call to HA (don't wait for response)
    fetch(serviceUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    }).catch(err => console.error('[reload-home-assistant] Background error:', err));

    res.json({ message: 'Home Assistant reload initiated successfully' });
  } catch (error) {
    console.error('[reload-home-assistant] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Helper to check if directory contains backups (recursively)
async function hasBackupsRecursive(dir, depth = 0, maxDepth = 5) {
  if (depth > maxDepth) return false;

  try {
    const list = await fs.readdir(dir, { withFileTypes: true });

    // Check for YAML files in current directory
    const hasYaml = list.some(item => !item.isDirectory() && (item.name.endsWith('.yaml') || item.name.endsWith('.yml')));
    if (hasYaml) return true;

    // Check for backup-pattern directories
    const hasBackupPattern = list.some(item => {
      if (!item.isDirectory()) return false;
      const name = item.name;
      return /^\d{4}-\d{2}-\d{2}-\d{6}$/.test(name) || /^\d{12}$/.test(name);
    });
    if (hasBackupPattern) return true;

    // Recursively check subdirectories
    for (const item of list) {
      if (item.isDirectory()) {
        const fullPath = path.resolve(dir, item.name);
        const hasNested = await hasBackupsRecursive(fullPath, depth + 1, maxDepth);
        if (hasNested) return true;
      }
    }

    return false;
  } catch (error) {
    return false;
  }
}

// Validate backup path
app.post('/api/validate-backup-path', async (req, res) => {
  try {
    const { path: folderPath } = req.body;

    if (!folderPath) {
      return res.status(400).json({ isValid: false, error: 'Path is required' });
    }

    // Settings uses this endpoint to validate a candidate backup folder before
    // it is saved, so any absolute directory is allowed here. Auth protects it.
    if (!path.isAbsolute(folderPath)) {
      return res.status(400).json({ isValid: false, error: 'Path must be absolute' });
    }

    const stats = await fs.stat(folderPath);

    if (!stats.isDirectory()) {
      return res.status(400).json({ isValid: false, error: 'Provided path is not a directory' });
    }

    // Check recursively for backups or YAML files
    const hasBackups = await hasBackupsRecursive(folderPath);

    if (!hasBackups) {
      return res.status(400).json({
        isValid: false,
        error: 'No backup folders or YAML files found in directory tree (searched 5 levels deep)'
      });
    }

    res.json({ isValid: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return res.status(400).json({ isValid: false, error: 'Directory does not exist' });
    }
    if (error.code === 'EACCES') {
      return res.status(400).json({ isValid: false, error: 'Permission denied - cannot access directory' });
    }
    res.status(500).json({ isValid: false, error: error.message });
  }
});

// Test Home Assistant connection
app.post('/api/test-home-assistant-connection', async (req, res) => {
  try {
    // Allow overriding with request body for testing before saving (Docker mode)
    const providedHaUrl = req.body.haUrl;
    const providedHaToken = req.body.haToken;

    const manualOverride = (providedHaUrl && providedHaToken)
      ? { haUrl: providedHaUrl, haToken: providedHaToken }
      : null;

    const auth = await getHomeAssistantAuth(null, manualOverride);

    if (!auth.baseUrl || !auth.token) {
      res.status(400).json({ success: false, message: 'Home Assistant access is not configured. For Docker deployments without ingress, supply a URL and long-lived token.' });
      return;
    }

    const headers = {
      'Authorization': `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };

    if (auth.source === 'supervisor') {
      headers['X-Supervisor-Token'] = auth.token;
    }

    const endpoint = `${auth.baseUrl}/states`;
    const fetchOptions = { headers };
    let tlsFallbackUsed = false;
    let response;

    try {
      response = await fetch(endpoint, fetchOptions);
    } catch (fetchError) {
      if (auth.baseUrl.startsWith('https://') && isTlsCertificateError(fetchError)) {
        tlsFallbackUsed = true;
        console.warn('[test-connection] TLS verification failed, retrying with relaxed validation:', {
          endpoint,
          code: fetchError.code,
          message: fetchError.message,
          causeCode: fetchError.cause?.code,
        });
        const insecureDispatcher = new Agent({ connect: { rejectUnauthorized: false } });
        response = await fetch(endpoint, { ...fetchOptions, dispatcher: insecureDispatcher });
      } else {
        throw fetchError;
      }
    }

    if (response.ok) {
      res.json({
        success: true,
        message: 'Connected to Home Assistant successfully.',
        authMode: auth.source,
        tlsFallback: tlsFallbackUsed ? 'insecure' : 'strict',
      });
    } else {
      const errorText = await response.text();
      console.error('[test-connection] HA response error', {
        status: response.status,
        authMode: auth.source,
        baseUrl: auth.baseUrl,
        errorText,
      });
      res.status(response.status).json({
        success: false,
        message: `Connection failed: ${response.status} - ${errorText}`,
        tlsFallback: tlsFallbackUsed ? 'insecure' : 'strict',
      });
    }
  } catch (error) {
    console.error('[test-connection] Error:', error);
    res.status(500).json({ success: false, message: `Connection failed: ${error.message}` });
  }
});

// Schedule backup endpoints
let scheduledJobs = {};
const SCHEDULE_FILE = path.join(DATA_DIR, 'scheduled-jobs.json');

// Load scheduled jobs from file
async function loadScheduledJobs() {
  try {
    const content = await fs.readFile(SCHEDULE_FILE, 'utf-8');
    const data = JSON.parse(content);

    // Normalize: ensure we only have { jobs: {...} } structure
    // Remove any legacy top-level job keys
    if (!data.jobs) {
      data.jobs = {};
    }

    // Clean up: return only the jobs wrapper
    return { jobs: data.jobs };
  } catch (error) {
    return { jobs: {} };
  }
}

// Save scheduled jobs to file
async function saveScheduledJobs(jobs) {
  await fs.writeFile(SCHEDULE_FILE, JSON.stringify(jobs, null, 2));
}

// Get schedule
app.get('/api/schedule-backup', async (req, res) => {
  try {
    const jobs = await loadScheduledJobs();
    res.json(jobs);
  } catch (error) {
    console.error('[get-schedule] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Set schedule
app.post('/api/schedule-backup', async (req, res) => {
  try {
    const { id, cronExpression, enabled, timezone, liveConfigPath, backupFolderPath, maxBackupsEnabled, maxBackupsCount, smartBackupEnabled } = req.body;

    const jobs = await loadScheduledJobs();
    jobs.jobs = jobs.jobs || {};
    jobs.jobs[id] = { cronExpression, enabled, timezone, liveConfigPath, backupFolderPath, maxBackupsEnabled, maxBackupsCount, smartBackupEnabled };
    console.log('[scheduler] New schedule saved:', jobs.jobs[id]);

    // Clean structure: only save { jobs: {...} }
    const cleanJobs = { jobs: jobs.jobs };
    await saveScheduledJobs(cleanJobs);

    // Stop existing cron job if any
    if (scheduledJobs[id]) {
      scheduledJobs[id].stop();
      delete scheduledJobs[id];
    }

    // Start new cron job if enabled
    const jobConfig = jobs.jobs[id];
    if (enabled) {
      console.log(`[scheduler] Setting up schedule "${id}" with cron "${cronExpression}" and timezone "${timezone}"`);
      scheduledJobs[id] = cron.schedule(cronExpression, async () => {
        console.log(`[cron] Triggered backup job: ${id} at ${new Date().toISOString()}`);
        try {
          const effectiveLivePath = jobConfig.liveConfigPath || '/config';
          const effectiveBackupPath = jobConfig.backupFolderPath || '/media/timemachine';
          console.log(`[cron] Using live path "${effectiveLivePath}" and backup path "${effectiveBackupPath}".`);
          try {
            const response = await fetch(`http://localhost:${PORT}/api/backup-now`, {
              method: 'POST',
              headers: internalApiHeaders(),
              body: JSON.stringify({
                liveConfigPath: effectiveLivePath,
                backupFolderPath: effectiveBackupPath,
                maxBackupsEnabled: jobConfig.maxBackupsEnabled,
                maxBackupsCount: jobConfig.maxBackupsCount,
                timezone: jobConfig.timezone,
                smartBackupEnabled: jobConfig.smartBackupEnabled
              })
            });
            const result = await response.json();
            if (response.ok) {
              console.log(`[cron] Backup triggered successfully: ${result.message}`);
            } else {
              console.error(`[cron] Backup trigger failed: ${result.error}`);
            }
          } catch (error) {
            console.error(`[cron] Error triggering backup:`, error);
          }
        } catch (error) {
          console.error(`[cron] Error during scheduled backup for job ${id}:`, error);
        }
      }, { timezone });
    }

    res.json({ success: true, message: 'Schedule updated successfully' });
  } catch (error) {
    console.error('[set-schedule] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Validate path
app.post('/api/validate-path', async (req, res) => {
  try {
    const { path: requestedPath, type } = req.body;

    if (!requestedPath) {
      return res.json({ errorCode: 'directory_not_found' });
    }

    if (type === 'backup') {
      try {
        const options = await getAddonOptions();
        if (options.mode === 'addon') {
          const allowedRoots = ['/backup', '/media', '/share', '/ssl', '/config', '/addons'];
          const isAllowed = allowedRoots.some(root => requestedPath === root || requestedPath.startsWith(root + '/'));
          if (!isAllowed) {
            return res.json({ errorCode: 'invalid_addon_backup_path', path: requestedPath });
          }
        }
      } catch (err) {
        // Fallback: proceed to fs check
      }
    }

    try {
      const stats = await fs.stat(requestedPath);
      if (!stats.isDirectory()) {
        return res.json({ errorCode: 'not_directory', path: requestedPath });
      }

      if (type === 'live') {
        // Check if config has automations (either standard or split config)
        const { automationPaths } = await getConfigFilePaths(requestedPath);

        // Check if at least one automation file exists
        let hasAutomations = false;
        for (const autoPath of automationPaths) {
          try {
            await fs.access(autoPath);
            hasAutomations = true;
            break;
          } catch (err) {
            // File doesn't exist, try next
          }
        }

        if (!hasAutomations) {
          return res.json({ errorCode: 'missing_automations', path: requestedPath });
        }
      }

      return res.json({ success: true });
    } catch (err) {
      if (err.code === 'ENOENT') {
        return res.json({ errorCode: 'directory_not_found', path: requestedPath });
      }
      return res.json({ errorCode: 'cannot_access', path: requestedPath, details: err.message });
    }
  } catch (error) {
    console.error('[validate-path] Error:', error);
    res.status(500).json({ error: error.message, errorCode: 'unknown' });
  }
});


// Cache the backup folder list briefly so chain resolution does not rescan
// the directory tree for every file it looks up.
const backupPathsCache = new Map();
const backupFileLocationsCache = new Map();
const liveDirCache = new Map();
const BACKUP_PATHS_CACHE_TTL_MS = 2000;
const BACKUP_FILE_LOCATIONS_CACHE_TTL_MS = 10000;
const LIVE_DIR_CACHE_TTL_MS = 5000;

function clearBackupPathsCache() {
  backupPathsCache.clear();
  backupFileLocationsCache.clear();
}

function getCachedLiveDir(key) {
  const cached = liveDirCache.get(key);
  if (cached && (Date.now() - cached.timestamp) < LIVE_DIR_CACHE_TTL_MS) {
    return cached.files;
  }
  return null;
}

function setCachedLiveDir(key, files) {
  liveDirCache.set(key, { timestamp: Date.now(), files });
}

async function readdirCached(dir) {
  const key = `dir:${dir}`;
  const cached = getCachedLiveDir(key);
  if (cached) return cached;

  const files = await fs.readdir(dir);
  setCachedLiveDir(key, files);
  return files;
}

async function getConfigFilePathsCached(configPath) {
  const key = `config:${configPath}`;
  const cached = getCachedLiveDir(key);
  if (cached) return cached;

  const paths = await getConfigFilePaths(configPath);
  setCachedLiveDir(key, paths);
  return paths;
}

// Helper function to get all backup paths in reverse chronological order
async function getAllBackupPaths(backupRoot) {
  const cached = backupPathsCache.get(backupRoot);
  if (cached && (Date.now() - cached.timestamp) < BACKUP_PATHS_CACHE_TTL_MS) {
    return cached.paths;
  }

  const allBackups = [];
  try {
    const years = await fs.readdir(backupRoot);
    const yearDirs = years.filter(y => /^\d{4}$/.test(y));
    yearDirs.sort().reverse();

    for (const year of yearDirs) {
      const yearPath = path.join(backupRoot, year);
      const months = await fs.readdir(yearPath);
      const monthDirs = months.filter(m => /^\d{2}$/.test(m));
      monthDirs.sort().reverse();

      for (const month of monthDirs) {
        const monthPath = path.join(yearPath, month);
        const backups = await fs.readdir(monthPath);
        const backupDirs = backups.filter(b => /^\d{4}-\d{2}-\d{2}-\d{6}$/.test(b));
        backupDirs.sort().reverse();

        for (const backup of backupDirs) {
          allBackups.push(path.join(monthPath, backup));
        }
      }
    }
  } catch (err) {
    console.log('[smart-backup] Error getting backup paths:', err.message);
    return [];
  }

  backupPathsCache.set(backupRoot, { timestamp: Date.now(), paths: allBackups });
  return allBackups;
}

// Helper function to find the most recent version of a file by walking the backup chain
async function findFileInBackupChain(backupPaths, relativeFilePath) {
  for (const backupPath of backupPaths) {
    const filePath = path.join(backupPath, relativeFilePath);
    try {
      await fs.access(filePath);
      return filePath; // Found the file
    } catch (err) {
      // File doesn't exist in this backup, continue to older backup
    }
  }
  return null; // File not found in any backup
}

// Helper function to check if a file has changed compared to the backup chain
async function hasFileChanged(sourceFile, backupPaths, relativeFilePath) {
  try {
    const sourceContent = await fs.readFile(sourceFile, 'utf-8');

    // Find the most recent backed-up version of this file
    const backupFilePath = await findFileInBackupChain(backupPaths, relativeFilePath);

    if (!backupFilePath) {
      // File doesn't exist in any backup, it's "new"
      return true;
    }

    const backupContent = await fs.readFile(backupFilePath, 'utf-8');
    return sourceContent !== backupContent;
  } catch (err) {
    // If source can't be read, skip it
  }
}

// Helper function to find the correct version of a file in the backup chain, starting from a specific backup.
async function resolveFileInBackupChain(targetBackupPath, relativeFilePath) {
  // Nested paths are allowed, but the relative path must never climb out of
  // the backup directory once it is joined below.
  if (!isSafeRelativePath(relativeFilePath)) {
    const error = new Error('Invalid file path');
    error.code = 'INVALID_PATH';
    throw error;
  }

  try {
    // Determine backup root by going up 3 levels (backup -> MM -> YYYY -> root)
    let rootPath = targetBackupPath;
    for (let i = 0; i < 3; i++) rootPath = path.dirname(rootPath);

    const allBackups = await getAllBackupPaths(rootPath);
    const targetBase = path.basename(targetBackupPath);

    // Find index of the target backup in the sorted list (newest first)
    // Note: backup folder names are timestamps, so they are unique
    const startIndex = allBackups.findIndex(p => path.basename(p) === targetBase);

    if (startIndex === -1) {
      // Fallback: just check the target path if not in list
      return path.join(targetBackupPath, relativeFilePath);
    }

    // Cache which backups contain this file so repeated lookups across many
    // snapshots do not walk the whole chain every time.
    const cacheKey = `${rootPath}\0${relativeFilePath}`;
    let locations;
    const cached = backupFileLocationsCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < BACKUP_FILE_LOCATIONS_CACHE_TTL_MS) {
      locations = cached.locations;
    } else {
      locations = [];
      for (let i = 0; i < allBackups.length; i++) {
        try {
          await fs.access(path.join(allBackups[i], relativeFilePath));
          locations.push(i);
        } catch (e) {
          // Not in this backup, continue
        }
      }
      backupFileLocationsCache.set(cacheKey, { timestamp: Date.now(), locations });
    }

    // Use the newest backup at or after the target that contains the file
    for (const i of locations) {
      if (i >= startIndex) return path.join(allBackups[i], relativeFilePath);
    }

    // If not found in history, return the path in target backup (let caller handle ENOENT)
    return path.join(targetBackupPath, relativeFilePath);

  } catch (err) {
    console.error('[resolveFileInBackupChain] Error:', err);
    // Fallback
    return path.join(targetBackupPath, relativeFilePath);
  }
}

// Resolves backup root path, converting relative mount names (e.g. 'HA_TM_NAS') to absolute Supervisor/system paths
function resolveBackupRootPath(backupFolderPath) {
  if (!backupFolderPath || typeof backupFolderPath !== 'string' || backupFolderPath.trim() === '') {
    return '/media/timemachine';
  }
  const trimmed = backupFolderPath.trim();
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  // Check Home Assistant Supervisor network mounts path (/data/mounts/<name>)
  const supervisorMountPath = path.join('/data/mounts', trimmed);
  try {
    if (fs.existsSync(supervisorMountPath)) {
      return supervisorMountPath;
    }
  } catch (e) {}

  // Check /share/<name> and /media/<name>
  const sharePath = path.join('/share', trimmed);
  try {
    if (fs.existsSync(sharePath)) {
      return sharePath;
    }
  } catch (e) {}

  const mediaPath = path.join('/media', trimmed);
  try {
    if (fs.existsSync(mediaPath)) {
      return mediaPath;
    }
  } catch (e) {}

  // Default to Supervisor network mount path for non-absolute folder names
  return supervisorMountPath;
}

// Reusable backup function
async function performBackup(liveConfigPath, backupFolderPath, source = 'manual', maxBackupsEnabled = false, maxBackupsCount = 100, timezone = null, smartBackupEnabled = false) {
  const configPath = liveConfigPath || '/config';
  const backupRoot = resolveBackupRootPath(backupFolderPath);

  LAST_BACKUP_STATE = {
    status: 'in_progress',
    timestamp: Date.now(),
    error: null,
    source: source
  };

  console.log(`[backup-${source}] Starting backup...`);
  console.log(`[backup-${source}] Config path:`, configPath);
  console.log(`[backup-${source}] Backup root:`, backupRoot);
  console.log(`[backup-${source}] Max backups enabled:`, maxBackupsEnabled, 'count:', maxBackupsCount);
  console.log(`[backup-${source}] Smart backup enabled:`, smartBackupEnabled);

  try {
    // Check if backup root exists and is writable
    await fs.access(backupRoot, fs.constants.R_OK | fs.constants.W_OK);
    console.log(`[backup-${source}] Backup root is accessible and writable`);
  } catch (err) {
    if (err.code === 'ENOENT') {
      try {
        await fs.mkdir(backupRoot, { recursive: true });
        console.log(`[backup-${source}] Backup root did not exist. Created: ${backupRoot}`);
        // Verify access after creation
        await fs.access(backupRoot, fs.constants.R_OK | fs.constants.W_OK);
      } catch (mkdirErr) {
        console.error(`[backup-${source}] Failed to create backup root:`, mkdirErr.message);
        const createError = new Error('backup_dir_create_failed');
        createError.code = 'BACKUP_DIR_CREATE_FAILED';
        createError.meta = { path: backupRoot };
        throw createError;
      }
    } else {
      console.error(`[backup-${source}] Backup root access check failed:`, err.message);
      const accessError = new Error('backup_dir_unwritable');
      accessError.code = 'BACKUP_DIR_UNWRITABLE';
      accessError.meta = { path: backupRoot };
      throw accessError;
    }
  }

  // Create backup folder with timestamp
  let now = new Date();
  let YYYY, MM, DD, HH, mm, ss;

  if (timezone) {
    // Use the specified timezone
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      hourCycle: 'h23'
    });

    const parts = formatter.formatToParts(now);
    YYYY = parts.find(p => p.type === 'year').value;
    MM = parts.find(p => p.type === 'month').value;
    DD = parts.find(p => p.type === 'day').value;
    HH = parts.find(p => p.type === 'hour').value;
    if (HH === '24') {
      HH = '00';
    }
    mm = parts.find(p => p.type === 'minute').value;
    ss = parts.find(p => p.type === 'second').value;
  } else {
    // Use server's local time (fallback)
    YYYY = String(now.getFullYear());
    MM = String(now.getMonth() + 1).padStart(2, '0');
    DD = String(now.getDate()).padStart(2, '0');
    HH = String(now.getHours()).padStart(2, '0');
    mm = String(now.getMinutes()).padStart(2, '0');
    ss = String(now.getSeconds()).padStart(2, '0');
  }

  const timestamp = `${YYYY}-${MM}-${DD}-${HH}${mm}${ss}`;

  const backupPath = path.join(backupRoot, YYYY, MM, timestamp);

  // Get all backup paths for smart backup comparison BEFORE creating new directory
  let allBackupPaths = [];
  if (smartBackupEnabled) {
    allBackupPaths = await getAllBackupPaths(backupRoot);
    if (allBackupPaths.length > 0) {
      console.log(`[backup-${source}] Smart backup: found ${allBackupPaths.length} previous backups to compare against`);
    } else {
      console.log(`[backup-${source}] Smart backup: no previous backups found, performing full backup`);
    }
  }

  console.log(`[backup-${source}] Creating directory:`, backupPath);

  const manifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    files: {
      root: [],
      storage: [],
      esphome: [],
      packages: []
    },
    automation_files: [],
    script_files: []
  };

  try {
    await fs.mkdir(backupPath, { recursive: true });
    console.log(`[backup-${source}] Directory created successfully`);
  } catch (err) {
    console.error(`[backup-${source}] Failed to create directory:`, err);
    const mkdirError = new Error('backup_dir_create_failed');
    mkdirError.code = 'BACKUP_DIR_CREATE_FAILED';
    mkdirError.meta = { path: backupPath, parent: backupRoot };
    throw mkdirError;
  }

  // Copy YAML files
  const files = await fs.readdir(configPath);
  const yamlFiles = files.filter(file => file.endsWith('.yaml') || file.endsWith('.yml'));
  console.log(`[backup-${source}] Found ${yamlFiles.length} YAML files to check.`);

  let copiedYamlCount = 0;
  let skippedYamlCount = 0;
  for (const file of yamlFiles) {
    const sourcePath = path.join(configPath, file);
    const destPath = path.join(backupPath, file);

    try {
      // Always add to manifest
      manifest.files.root.push(file);

      // Smart backup mode: only copy if file has changed
      if (smartBackupEnabled && allBackupPaths.length > 0) {
        const changed = await hasFileChanged(sourcePath, allBackupPaths, file);
        if (!changed) {
          skippedYamlCount++;
          continue; // Skip unchanged files
        }
      }

      await fs.copyFile(sourcePath, destPath);
      copiedYamlCount++;
    } catch (err) {
      console.error(`[backup-${source}] Error copying ${file}:`, err.message);
    }
  }
  console.log(`[backup-${source}] Copied ${copiedYamlCount} YAML files${smartBackupEnabled ? `, skipped ${skippedYamlCount} unchanged` : ''}.`);

  // Backup split config directories (automations/, scripts/, etc.)
  // These are directories containing YAML files used via !include_dir_list or !include_dir_named
  const { automationPaths, scriptPaths, automationDirs, scriptDirs } = await getConfigFilePaths(configPath);

  // Record which files are automations and scripts in the manifest (relative to config root)
  manifest.automation_files = automationPaths.map(p => path.relative(configPath, p));
  manifest.script_files = scriptPaths.map(p => path.relative(configPath, p));

  const splitDirs = [...new Set([...automationDirs, ...scriptDirs])]; // Dedupe

  let copiedSplitCount = 0;
  let skippedSplitCount = 0;

  for (const dirPath of splitDirs) {
    try {
      const dirName = path.relative(configPath, dirPath);
      const backupDirPath = path.join(backupPath, dirName);

      const dirFiles = await fs.readdir(dirPath);
      const yamlDirFiles = dirFiles.filter(f => f.endsWith('.yaml') || f.endsWith('.yml'));

      if (yamlDirFiles.length > 0) {
        await fs.mkdir(backupDirPath, { recursive: true });

        for (const file of yamlDirFiles) {
          const srcFile = path.join(dirPath, file);
          const destFile = path.join(backupDirPath, file);
          const relativePath = path.join(dirName, file);

          try {
            // Always add to manifest
            manifest.files.root.push(relativePath);

            // Smart backup mode: only copy if file has changed
            if (smartBackupEnabled && allBackupPaths.length > 0) {
              const changed = await hasFileChanged(srcFile, allBackupPaths, relativePath);
              if (!changed) {
                skippedSplitCount++;
                continue;
              }
            }

            await fs.copyFile(srcFile, destFile);
            copiedSplitCount++;
          } catch (err) {
            console.error(`[backup-${source}] Error copying split config ${relativePath}:`, err.message);
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`[backup-${source}] Error reading split config directory ${dirPath}:`, err.message);
      }
    }
  }

  if (splitDirs.length > 0) {
    console.log(`[backup-${source}] Copied ${copiedSplitCount} split config files${smartBackupEnabled ? `, skipped ${skippedSplitCount} unchanged` : ''}.`);
  }

  // Backup individual split config files (!include path/to/file.yaml)
  // These are specific files detected in configuration.yaml that might be in subdirectories
  const individuaSplitFiles = [...new Set([...automationPaths, ...scriptPaths])]
    .filter(f => {
      const rel = path.relative(configPath, f);
      return rel !== 'automations.yaml' && rel !== 'scripts.yaml' && !rel.startsWith('..');
    });

  let copiedIndividualCount = 0;
  let skippedIndividualCount = 0;

  for (const srcFile of individuaSplitFiles) {
    const relativePath = path.relative(configPath, srcFile);
    const destFile = path.join(backupPath, relativePath);

    try {
      // Always add to manifest
      manifest.files.root.push(relativePath);

      // Smart backup mode: only copy if file has changed
      if (smartBackupEnabled && allBackupPaths.length > 0) {
        const changed = await hasFileChanged(srcFile, allBackupPaths, relativePath);
        if (!changed) {
          skippedIndividualCount++;
          continue;
        }
      }

      // Ensure target directory exists
      await fs.mkdir(path.dirname(destFile), { recursive: true });

      await fs.copyFile(srcFile, destFile);
      copiedIndividualCount++;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error(`[backup-${source}] Error copying individual split config ${relativePath}:`, err.message);
      }
    }
  }

  if (individuaSplitFiles.length > 0) {
    console.log(`[backup-${source}] Copied ${copiedIndividualCount} individual split files${smartBackupEnabled ? `, skipped ${skippedIndividualCount} unchanged` : ''}.`);
  }

  // Backup Lovelace files

  const storagePath = path.join(configPath, '.storage');
  const backupStoragePath = path.join(backupPath, '.storage');
  let storageDirectoryCreated = false;
  let copiedLovelaceCount = 0;
  let skippedLovelaceCount = 0;

  try {
    const storageFiles = await fs.readdir(storagePath);
    const lovelaceFiles = storageFiles.filter(file => file.startsWith('lovelace'));
    console.log(`[backup-${source}] Found ${lovelaceFiles.length} Lovelace files to check.`);
    for (const file of lovelaceFiles) {
      const sourcePath = path.join(storagePath, file);
      const destPath = path.join(backupStoragePath, file);
      try {
        // Always add to manifest
        manifest.files.storage.push(file);

        // Smart backup mode: only copy if file has changed
        if (smartBackupEnabled && allBackupPaths.length > 0) {
          const changed = await hasFileChanged(sourcePath, allBackupPaths, path.join('.storage', file));
          if (!changed) {
            skippedLovelaceCount++;
            continue;
          }
        }

        // Create directory only when first file needs to be copied
        if (!storageDirectoryCreated) {
          await fs.mkdir(backupStoragePath, { recursive: true });
          storageDirectoryCreated = true;
        }

        await fs.copyFile(sourcePath, destPath);
        copiedLovelaceCount++;
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.error(`[backup-${source}] Error copying Lovelace file ${file}:`, err.message);
        }
      }
    }
    console.log(`[backup-${source}] Copied ${copiedLovelaceCount} Lovelace files${smartBackupEnabled ? `, skipped ${skippedLovelaceCount} unchanged` : ''}.`);
  } catch (err) {
    console.error(`[backup-${source}] Error reading .storage directory:`, err.message);
  }

  const esphomeEnabled = await isEsphomeEnabled();
  const packagesEnabled = await isPackagesEnabled();
  let copiedEsphomeCount = 0;
  let skippedEsphomeCount = 0;
  let copiedPackagesCount = 0;
  let skippedPackagesCount = 0;

  if (esphomeEnabled) {
    // Backup ESPHome files
    const esphomePath = process.env.ESPHOME_CONFIG_PATH || path.join(configPath, 'esphome');
    const backupEsphomePath = path.join(backupPath, 'esphome');

    try {
      const esphomeYamlFiles = await listYamlFilesRecursive(esphomePath);
      console.log(`[backup-${source}] Found ${esphomeYamlFiles.length} ESPHome YAML files to copy.`);
      for (const relativePath of esphomeYamlFiles) {
        const sourcePath = path.join(esphomePath, relativePath);
        const destPath = path.join(backupEsphomePath, relativePath);
        try {
          // Always add to manifest
          manifest.files.esphome.push(relativePath);

          // Smart backup mode: only copy if file has changed
          if (smartBackupEnabled && allBackupPaths.length > 0) {
            const changed = await hasFileChanged(sourcePath, allBackupPaths, path.join('esphome', relativePath));
            if (!changed) {
              skippedEsphomeCount++;
              continue;
            }
          }

          await fs.mkdir(path.dirname(destPath), { recursive: true });
          await fs.copyFile(sourcePath, destPath);
          copiedEsphomeCount++;
        } catch (err) {
          if (err.code !== 'ENOENT') {
            console.error(`[backup-${source}] Error copying ESPHome file ${relativePath}:`, err.message);
          }
        }
      }
      console.log(`[backup-${source}] Copied ${copiedEsphomeCount} ESPHome files${smartBackupEnabled ? `, skipped ${skippedEsphomeCount} unchanged` : ''}.`);
    } catch (err) {
      console.error(`[backup-${source}] Error reading esphome directory:`, err.message);
    }
  } else {
    console.log(`[backup-${source}] Skipping ESPHome backups (feature disabled).`);
  }

  if (packagesEnabled) {
    // Backup Packages files
    const packagesPath = path.join(configPath, 'packages');
    const backupPackagesPath = path.join(backupPath, 'packages');

    try {
      const packagesYamlFiles = await listYamlFilesRecursive(packagesPath);
      console.log(`[backup-${source}] Found ${packagesYamlFiles.length} Packages YAML files to copy.`);
      for (const relativePath of packagesYamlFiles) {
        const sourcePath = path.join(packagesPath, relativePath);
        const destPath = path.join(backupPackagesPath, relativePath);
        try {
          // Always add to manifest
          manifest.files.packages.push(relativePath);

          // Smart backup mode: only copy if file has changed
          if (smartBackupEnabled && allBackupPaths.length > 0) {
            const changed = await hasFileChanged(sourcePath, allBackupPaths, path.join('packages', relativePath));
            if (!changed) {
              skippedPackagesCount++;
              continue;
            }
          }

          await fs.mkdir(path.dirname(destPath), { recursive: true });
          await fs.copyFile(sourcePath, destPath);
          copiedPackagesCount++;
        } catch (err) {
          if (err.code !== 'ENOENT') {
            console.error(`[backup-${source}] Error copying Packages file ${relativePath}:`, err.message);
          }
        }
      }
      console.log(`[backup-${source}] Copied ${copiedPackagesCount} Packages files${smartBackupEnabled ? `, skipped ${skippedPackagesCount} unchanged` : ''}.`);
    } catch (err) {
      console.error(`[backup-${source}] Error reading packages directory:`, err.message);
    }
  } else {
    console.log(`[backup-${source}] Skipping Packages backups (feature disabled).`);
  }

  // Dedupe manifest files
  manifest.files.root = [...new Set(manifest.files.root)];
  manifest.files.storage = [...new Set(manifest.files.storage)];
  manifest.files.esphome = [...new Set(manifest.files.esphome)];
  manifest.files.packages = [...new Set(manifest.files.packages)];

  // In smart backup mode, check if any files were actually copied
  // If not, delete the empty backup folder and return early
  if (smartBackupEnabled && allBackupPaths.length > 0) {
    const totalCopied = copiedYamlCount + copiedSplitCount + copiedIndividualCount + copiedLovelaceCount + copiedEsphomeCount + copiedPackagesCount;
    if (totalCopied === 0) {
      console.log(`[backup-${source}] No files changed since last backup. Removing empty backup folder.`);
      try {
        await fs.rm(backupPath, { recursive: true, force: true });
        clearBackupPathsCache();

        // Also clean up empty parent directories (MM and YYYY) if they're now empty
        const monthPath = path.dirname(backupPath);
        const yearPath = path.dirname(monthPath);

        try {
          const monthContents = await fs.readdir(monthPath);
          if (monthContents.length === 0) {
            await fs.rmdir(monthPath);
            console.log(`[backup-${source}] Removed empty month directory: ${monthPath}`);

            // Check if year directory is also empty now
            const yearContents = await fs.readdir(yearPath);
            if (yearContents.length === 0) {
              await fs.rmdir(yearPath);
              console.log(`[backup-${source}] Removed empty year directory: ${yearPath}`);
            }
          }
        } catch (cleanupErr) {
          // Ignore errors cleaning up parent directories
        }
      } catch (rmErr) {
        console.error(`[backup-${source}] Failed to remove empty backup folder:`, rmErr.message);
      }

      // Even when no snapshot is created, still enforce retention policy.
      if (maxBackupsEnabled && maxBackupsCount > 0) {
        try {
          console.log(`[backup-${source}] No new snapshot, but enforcing max backups (${maxBackupsCount})...`);
          await cleanupOldBackups(backupRoot, maxBackupsCount);
        } catch (cleanupError) {
          console.error(`[backup-${source}] Error during cleanup:`, cleanupError.message);
          // Don't fail the backup flow if cleanup fails
        }
      }

      LAST_BACKUP_STATE.status = 'no_changes';
      LAST_BACKUP_STATE.timestamp = Date.now();
      await saveBackupState();
      return null; // Indicate no backup was created
    }
  }

  // Write the manifest for every backup so split configs resolve without scanning
  try {
    await fs.writeFile(path.join(backupPath, '.backup_manifest.json'), JSON.stringify(manifest, null, 2));
  } catch (err) {
    console.error(`[backup-${source}] Failed to write backup manifest:`, err.message);
  }

  clearBackupPathsCache();

  console.log(`[backup-${source}] Backup completed successfully at:`, backupPath);

  // Cleanup old backups if maxBackups is enabled
  if (maxBackupsEnabled && maxBackupsCount > 0) {
    try {
      console.log(`[backup-${source}] Cleaning up old backups, keeping max ${maxBackupsCount}...`);
      await cleanupOldBackups(backupRoot, maxBackupsCount);
    } catch (cleanupError) {
      console.error(`[backup-${source}] Error during cleanup:`, cleanupError.message);
      // Don't fail the backup if cleanup fails
    }
  }

  LAST_BACKUP_STATE.status = 'success';
  LAST_BACKUP_STATE.timestamp = Date.now();
  await saveBackupState();
  return backupPath;
}

// Cleanup old backups function
async function cleanupOldBackups(backupRoot, maxBackupsCount) {
  try {
    console.log(`[cleanup] Scanning backup directory: ${backupRoot}`);
    const allBackups = await getBackupDirs(backupRoot);

    // Sort by folderName descending (newest first)
    allBackups.sort((a, b) => b.folderName.localeCompare(a.folderName));

    // Filter out locked backups
    const candidates = allBackups.filter(b => !b.locked);
    console.log(`[cleanup] Found ${allBackups.length} total backups, ${allBackups.length - candidates.length} are locked.`);

    if (candidates.length <= maxBackupsCount) {
      console.log(`[cleanup] No cleanup needed - only ${candidates.length} unlockable backups exist`);
      return;
    }

    // Get backups to delete (all beyond maxBackupsCount)
    const backupsToDelete = candidates.slice(maxBackupsCount);
    console.log(`[cleanup] Will delete ${backupsToDelete.length} old backups`);

    for (const backup of backupsToDelete) {
      try {
        console.log(`[cleanup] Deleting old backup: ${backup.path}`);
        await fs.rm(backup.path, { recursive: true, force: true });
        console.log(`[cleanup] Successfully deleted: ${backup.path}`);
      } catch (deleteError) {
        console.error(`[cleanup] Error deleting ${backup.path}:`, deleteError.message);
        // Continue with other deletions even if one fails
      }
    }

    console.log(`[cleanup] Cleanup completed. Kept ${Math.min(allBackups.length, maxBackupsCount)} backups.`);
  } catch (error) {
    console.error('[cleanup] Error during cleanup:', error.message);
    throw error;
  }
}

// Backup now
app.post('/api/backup-now', async (req, res) => {
  try {
    const { liveConfigPath, backupFolderPath, maxBackupsEnabled, maxBackupsCount, timezone, smartBackupEnabled } = req.body;

    // If smartBackupEnabled not explicitly provided, read from scheduled jobs settings
    let effectiveSmartBackup = smartBackupEnabled;
    let effectiveMaxBackupsEnabled = maxBackupsEnabled;
    let effectiveMaxBackupsCount = maxBackupsCount;
    let effectiveTimezone = timezone;

    if (typeof smartBackupEnabled === 'undefined') {
      const scheduledJobsData = await loadScheduledJobs();
      const defaultJob = scheduledJobsData.jobs?.['default-backup-job'] || {};
      effectiveSmartBackup = defaultJob.smartBackupEnabled ?? false;
      effectiveMaxBackupsEnabled = maxBackupsEnabled ?? defaultJob.maxBackupsEnabled ?? false;
      effectiveMaxBackupsCount = maxBackupsCount ?? defaultJob.maxBackupsCount ?? 100;
      effectiveTimezone = timezone ?? defaultJob.timezone ?? null;
      console.log(`[backup-now] Using saved settings - Smart backup: ${effectiveSmartBackup}`);
    }

    const backupPath = await performBackup(liveConfigPath, backupFolderPath, 'manual', effectiveMaxBackupsEnabled, effectiveMaxBackupsCount, effectiveTimezone, effectiveSmartBackup);

    // null means no changes detected in smart backup mode
    if (backupPath === null) {
      return res.json({ success: true, noChanges: true, message: 'No changes detected since last backup.' });
    }

    res.json({ success: true, path: backupPath, message: `Backup created successfully at ${backupPath}` });
  } catch (error) {
    console.error('[backup-now] Error:', error);
    LAST_BACKUP_STATE.status = 'failed';
    LAST_BACKUP_STATE.timestamp = Date.now();
    LAST_BACKUP_STATE.error = error.message;
    await saveBackupState();
    res.status(500).json({
      error: error.message,
      errorCode: error.code || 'BACKUP_FAILED',
      meta: error.meta || null
    });
  }
});

// Lovelace endpoints
app.post('/api/get-backup-lovelace', async (req, res) => {
  try {
    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, req.body?.backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const lovelaceFiles = await getBackupLovelaceFileNames(resolvedBackupPath);
    res.json({ lovelaceFiles });
  } catch (error) {
    console.error('[get-backup-lovelace] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/get-backup-lovelace-file', async (req, res) => {
  try {
    const { backupPath, fileName } = req.body;

    if (!isPlainFileName(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Use chain resolution
    const filePath = await resolveFileInBackupChain(resolvedBackupPath, path.join('.storage', fileName));

    console.log(`[get-backup-lovelace-file] Request for file: ${fileName} in backup: ${resolvedBackupPath} -> Resolved: ${filePath}`);

    res.sendFile(filePath, (err) => {
      if (err) {
        console.error('[get-backup-lovelace-file] Error sending file:', err);
        res.status(err.status || 500).json({ error: err.message });
      }
    });
  } catch (error) {
    console.error('[get-backup-lovelace-file] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

const getLiveLovelaceFile = async (req, res) => {
  try {
    const payload = req.method === 'GET' ? req.query : req.body;
    const fileName = payload?.fileName;

    if (!fileName) {
      return res.status(400).json({ error: 'fileName is required' });
    }

    if (!isPlainFileName(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { liveConfigPath: configPath } = await getConfiguredRoots();
    const filePath = resolveInside(path.join(configPath, '.storage'), fileName);
    if (!filePath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    console.log(`[get-live-lovelace-file] Request for file: ${fileName} in config: ${configPath}`);

    res.sendFile(filePath, (err) => {
      if (err) {
        console.error('[get-live-lovelace-file] Error sending file:', err);
        res.status(err.status || 404).json({ error: 'File not found' });
      }
    });
  } catch (error) {
    console.error('[get-live-lovelace-file] Error:', error);
    res.status(404).json({ error: 'File not found' });
  }
};

app.get('/api/get-live-lovelace-file', getLiveLovelaceFile);
app.post('/api/get-live-lovelace-file', getLiveLovelaceFile);

app.post('/api/restore-lovelace-file', async (req, res) => {
  try {
    const { fileName, backupPath, content, timezone, smartBackupEnabled } = req.body;

    if (!fileName) {
      return res.status(400).json({ error: 'fileName is required' });
    }

    if (!backupPath && typeof content === 'undefined') {
      return res.status(400).json({ error: 'backupPath or content is required' });
    }

    if (!isPlainFileName(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { liveConfigPath: configuredLiveConfigPath, backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    let resolvedBackupPath = null;
    if (backupPath) {
      resolvedBackupPath = resolveInside(backupRoot, backupPath);
      if (!resolvedBackupPath) {
        return res.status(400).json({ error: 'Invalid path' });
      }
    }

    const configPath = configuredLiveConfigPath;
    const lovelaceDir = path.join(configPath, '.storage');
    const targetFilePath = resolveInside(lovelaceDir, fileName);
    if (!targetFilePath || !(await realPathInsideParent(lovelaceDir, targetFilePath))) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Perform a backup before restoring - respect Smart Backup setting
    // If smartBackupEnabled not explicitly provided, read from scheduled jobs settings
    let effectiveSmartBackup = smartBackupEnabled;
    if (typeof smartBackupEnabled === 'undefined') {
      const scheduledJobsData = await loadScheduledJobs();
      const defaultJob = scheduledJobsData.jobs?.['default-backup-job'] || {};
      effectiveSmartBackup = defaultJob.smartBackupEnabled ?? false;
    }
    await performBackup(configuredLiveConfigPath, backupFolderPath, 'pre-restore', false, 100, timezone, effectiveSmartBackup);

    await fs.mkdir(path.dirname(targetFilePath), { recursive: true });

    if (resolvedBackupPath) {
      const sourceFilePath = path.join(resolvedBackupPath, '.storage', fileName);
      try {
        await fs.copyFile(sourceFilePath, targetFilePath);
      } catch (copyError) {
        console.error('[restore-lovelace-file] Copy from backup failed, falling back to write:', copyError.message);
        const backupContent = await fs.readFile(sourceFilePath, 'utf-8');
        await fs.writeFile(targetFilePath, backupContent, 'utf-8');
      }
    } else {
      const contentToWrite = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
      await fs.writeFile(targetFilePath, contentToWrite, 'utf-8');
    }

    // Check if HA config is available to determine if a restart is needed
    const auth = await getHomeAssistantAuth();
    const needsRestart = !!(auth.baseUrl && auth.token);

    res.json({ success: true, message: 'Lovelace file restored successfully', needsRestart });
  } catch (error) {
    console.error('[restore-lovelace-file] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ESPHome endpoints
app.post('/api/get-backup-esphome', async (req, res) => {
  try {
    await loadDockerSettings();
    if (!(await isEsphomeEnabled())) {
      return res.status(404).json({ error: 'ESPHome feature disabled' });
    }
    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, req.body?.backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    const esphomeFiles = await getBackupEsphomeFileNames(resolvedBackupPath);
    res.json({ esphomeFiles });
  } catch (error) {
    console.error('[get-backup-esphome] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/get-backup-esphome-file', async (req, res) => {
  try {
    if (!(await isEsphomeEnabled())) {
      return res.status(404).json({ error: 'ESPHome feature disabled' });
    }
    const { backupPath, fileName } = req.body;

    if (!isSafeRelativePath(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Use chain resolution
    // fileName is relative to esphome directory, so join 'esphome'
    const filePath = await resolveFileInBackupChain(resolvedBackupPath, path.join('esphome', fileName));

    const content = await fs.readFile(filePath, 'utf-8');
    res.json({ content });
  } catch (error) {
    if (error.code === 'INVALID_PATH') {
      return res.status(400).json({ error: 'Invalid file path' });
    }
    console.error('[get-backup-esphome-file] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/get-live-esphome-file', async (req, res) => {
  try {
    if (!(await isEsphomeEnabled())) {
      return res.status(404).json({ error: 'ESPHome feature disabled' });
    }
    const { fileName } = req.body;

    if (!isSafeRelativePath(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { liveConfigPath: configPath } = await getConfiguredRoots();
    const esphomeDir = process.env.ESPHOME_CONFIG_PATH || path.join(configPath, 'esphome');
    const filePath = resolveInside(esphomeDir, fileName);
    if (!filePath) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    const content = await fs.readFile(filePath, 'utf-8');
    res.json({ content });
  } catch (error) {
    if (error.code === 'INVALID_PATH') {
      return res.status(400).json({ error: 'Invalid file path' });
    }
    console.error('[get-live-esphome-file] Error:', error);
    res.status(404).json({ error: 'File not found' });
  }
});

app.post('/api/restore-esphome-file', async (req, res) => {
  try {
    if (!(await isEsphomeEnabled())) {
      return res.status(404).json({ error: 'ESPHome feature disabled' });
    }
    const { fileName, content, timezone, smartBackupEnabled } = req.body;

    if (!isSafeRelativePath(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { liveConfigPath: configuredLiveConfigPath, backupFolderPath } = await getConfiguredRoots();
    const configPath = configuredLiveConfigPath;
    const esphomeDir = process.env.ESPHOME_CONFIG_PATH || path.join(configPath, 'esphome');
    const filePath = resolveInside(esphomeDir, fileName);
    if (!filePath || !(await realPathInsideParent(esphomeDir, filePath))) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Perform a backup before restoring - respect Smart Backup setting
    // If smartBackupEnabled not explicitly provided, read from scheduled jobs settings
    let effectiveSmartBackup = smartBackupEnabled;
    if (typeof smartBackupEnabled === 'undefined') {
      const scheduledJobsData = await loadScheduledJobs();
      const defaultJob = scheduledJobsData.jobs?.['default-backup-job'] || {};
      effectiveSmartBackup = defaultJob.smartBackupEnabled ?? false;
    }
    await performBackup(configuredLiveConfigPath, backupFolderPath, 'pre-restore', false, 100, timezone, effectiveSmartBackup);

    await fs.mkdir(path.dirname(filePath), { recursive: true });

    // Handle content being an object or a string
    const contentToWrite = typeof content === 'string' ? content : YAML.stringify(content);
    await fs.writeFile(filePath, contentToWrite, 'utf-8');

    // Check if HA config is available to determine if a restart is needed
    const auth = await getHomeAssistantAuth();
    const needsRestart = !!(auth.baseUrl && auth.token);

    res.json({ success: true, message: 'ESPHome file restored successfully', needsRestart });
  } catch (error) {
    console.error('[restore-esphome-file] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Packages endpoints
app.post('/api/get-backup-packages', async (req, res) => {
  try {
    await loadDockerSettings();
    if (!(await isPackagesEnabled())) {
      return res.status(404).json({ error: 'Packages feature disabled' });
    }
    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, req.body?.backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    const packagesFiles = await getBackupPackagesFileNames(resolvedBackupPath);
    res.json({ packagesFiles });
  } catch (error) {
    console.error('[get-backup-packages] Error:', error);
    if (error.code === 'ENOENT') {
      return res.json({ packagesFiles: [] });
    }
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/get-backup-packages-file', async (req, res) => {
  try {
    if (!(await isPackagesEnabled())) {
      return res.status(404).json({ error: 'Packages feature disabled' });
    }
    const { backupPath, fileName } = req.body;

    if (!isSafeRelativePath(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { backupFolderPath } = await getConfiguredRoots();
    const backupRoot = resolveBackupRootPath(backupFolderPath);
    const resolvedBackupPath = resolveInside(backupRoot, backupPath);
    if (!resolvedBackupPath) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Use chain resolution
    const filePath = await resolveFileInBackupChain(resolvedBackupPath, path.join('packages', fileName));

    const content = await fs.readFile(filePath, 'utf-8');
    res.json({ content });
  } catch (error) {
    if (error.code === 'INVALID_PATH') {
      return res.status(400).json({ error: 'Invalid file path' });
    }
    console.error('[get-backup-packages-file] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/get-live-packages-file', async (req, res) => {
  try {
    if (!(await isPackagesEnabled())) {
      return res.status(404).json({ error: 'Packages feature disabled' });
    }
    const { fileName } = req.body;

    if (!isSafeRelativePath(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { liveConfigPath: configPath } = await getConfiguredRoots();
    const packagesDir = path.join(configPath, 'packages');
    const filePath = resolveInside(packagesDir, fileName);
    if (!filePath) {
      return res.status(400).json({ error: 'Invalid path' });
    }
    const content = await fs.readFile(filePath, 'utf-8');
    res.json({ content });
  } catch (error) {
    if (error.code === 'INVALID_PATH') {
      return res.status(400).json({ error: 'Invalid file path' });
    }
    if (error.code === 'ENOENT') {
      return res.status(404).json({ error: 'File not found' });
    }
    console.error('[get-live-packages-file] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/restore-packages-file', async (req, res) => {
  try {
    if (!(await isPackagesEnabled())) {
      return res.status(404).json({ error: 'Packages feature disabled' });
    }
    const { fileName, content, timezone, smartBackupEnabled } = req.body;

    if (!isSafeRelativePath(fileName)) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const { liveConfigPath: configuredLiveConfigPath, backupFolderPath } = await getConfiguredRoots();
    const configPath = configuredLiveConfigPath;
    const packagesDir = path.join(configPath, 'packages');
    const filePath = resolveInside(packagesDir, fileName);
    if (!filePath || !(await realPathInsideParent(packagesDir, filePath))) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    // Perform a backup before restoring - respect Smart Backup setting
    // If smartBackupEnabled not explicitly provided, read from scheduled jobs settings
    let effectiveSmartBackup = smartBackupEnabled;
    if (typeof smartBackupEnabled === 'undefined') {
      const scheduledJobsData = await loadScheduledJobs();
      const defaultJob = scheduledJobsData.jobs?.['default-backup-job'] || {};
      effectiveSmartBackup = defaultJob.smartBackupEnabled ?? false;
    }
    await performBackup(configuredLiveConfigPath, backupFolderPath, 'pre-restore', false, 100, timezone, effectiveSmartBackup);

    await fs.mkdir(path.dirname(filePath), { recursive: true });

    // Handle content being an object or a string
    const contentToWrite = typeof content === 'string' ? content : YAML.stringify(content);
    await fs.writeFile(filePath, contentToWrite, 'utf-8');

    // Check if HA config is available to determine if a restart is needed
    const auth = await getHomeAssistantAuth();
    const needsRestart = !!(auth.baseUrl && auth.token);

    res.json({ success: true, message: 'Package file restored successfully', needsRestart });
  } catch (error) {
    console.error('[restore-packages-file] Error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/health', async (req, res) => {
  try {
    const options = await getAddonOptions();
    const backupRoot = resolveBackupRootPath(options.backupFolderPath);
    let allBackups = [];
    try {
      allBackups = await getAllBackupPaths(backupRoot);
    } catch (e) {
      debugLog('[health] Could not get backup paths:', e.message);
    }

    let lastBackup = null;
    let lastBackupTime = null;
    if (allBackups.length > 0) {
      lastBackup = path.basename(allBackups[0]);
      try {
        const latestBackupStats = await fs.stat(allBackups[0]);
        lastBackupTime = latestBackupStats.mtime.toISOString();
      } catch (e) {
        debugLog('[health] Could not stat latest backup:', e.message);
      }
    }

    // Disk usage
    let disk_info = {};
    try {
      const stats = await fs.statfs(backupRoot);
      const total = Number(stats.blocks * stats.bsize);
      const free = Number(stats.bfree * stats.bsize);
      disk_info = {
        total_gb: (total / (1024 ** 3)).toFixed(2),
        free_gb: (free / (1024 ** 3)).toFixed(2),
        used_pct: (((total - free) / total) * 100).toFixed(1)
      };
    } catch (e) {
      debugLog('[health] Could not get disk stats:', e.message);
    }

    // Schedules
    const jobs = await loadScheduledJobs();
    const active_schedules = Object.values(jobs.jobs || {}).filter(j => j.enabled).length;

    res.json({
      ok: true,
      version,
      mode: options.mode,
      backup_count: allBackups.length,
      last_backup: lastBackup,
      last_backup_time: lastBackupTime,
      disk_usage: disk_info,
      active_schedules,
      last_backup_status: LAST_BACKUP_STATE.status,
      last_backup_error: LAST_BACKUP_STATE.error
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Start server
loadBackupState().then(() => {
  app.listen(PORT, HOST, () => {
    console.log('='.repeat(60));
    console.log(`Home Assistant Time Machine v${version}`);
    console.log('='.repeat(60));
    console.log(`Server running at http://${HOST}:${PORT}`);
    if (INGRESS_PATH) {
      console.log(`[ingress] Ingress path detected: ${INGRESS_PATH}`);
    }

    // Initialize scheduled jobs
    loadScheduledJobs().then(jobs => {
      console.log('[scheduler] Loaded schedules:', jobs.jobs);
      console.log('[scheduler] Initializing schedules on startup...');
      Object.entries(jobs.jobs || {}).forEach(([id, job]) => {
        if (job.enabled) {
          console.log(`[scheduler] Setting up schedule "${id}" with cron "${job.cronExpression}" and timezone "${job.timezone}"`);
          scheduledJobs[id] = cron.schedule(job.cronExpression, async () => {
            console.log(`[cron] Triggered backup job: ${id} at ${new Date().toISOString()}`);
            try {
              console.log(`[cron] Fetching addon options for job ${id}...`);
              const options = await getAddonOptions();
              const sanitizedOptions = JSON.parse(JSON.stringify(options));
              if (sanitizedOptions.long_lived_access_token) {
                sanitizedOptions.long_lived_access_token = 'REDACTED';
              }
              console.log(`[cron] Addon options for job ${id}:`, sanitizedOptions);
              try {
                const response = await fetch(`http://localhost:${PORT}/api/backup-now`, {
                  method: 'POST',
                  headers: internalApiHeaders(),
                  body: JSON.stringify({
                    liveConfigPath: job.liveConfigPath || options.liveConfigPath || '/config',
                    backupFolderPath: job.backupFolderPath || options.backupFolderPath || '/media/timemachine',
                    maxBackupsEnabled: job.maxBackupsEnabled,
                    maxBackupsCount: job.maxBackupsCount
                  })
                });
                const result = await response.json();
                if (response.ok) {
                  console.log(`[cron] Backup triggered successfully: ${result.message}`);
                } else {
                  console.error(`[cron] Backup trigger failed: ${result.error}`);
                }
              } catch (error) {
                console.error(`[cron] Error triggering backup:`, error);
              }
            } catch (error) {
              console.error(`[cron] Error during scheduled backup for job ${id}:`, error);
            }
          }, { timezone: job.timezone });
        }
      });
      console.log('[scheduler] Initialization complete.');
    });
  });


});
