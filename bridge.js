import express from 'express';
import { execSync, execFileSync, exec, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Readable } from 'stream';
import { pathToFileURL } from 'url';
import QRCode from 'qrcode';

// Core initialization
const app = express();
const DEFAULT_PORT = Number(process.env.AG_BRIDGE_PORT || process.env.PORT || 8080);
const AUTH_TOKEN = process.env.AG_BRIDGE_AUTH_TOKEN || process.env.BRIDGE_AUTH_TOKEN || '';
const CLI_TIMEOUT_MS = Number(process.env.AG_BRIDGE_CLI_TIMEOUT_MS || 5 * 60 * 1000);
const MAX_PROMPT_CHARS = Number(process.env.AG_BRIDGE_MAX_PROMPT_CHARS || 24000);
const TRAJECTORY_STEP_LIMIT = Number(process.env.AG_BRIDGE_TRAJECTORY_STEP_LIMIT || 60);

/**
 * Robustly detects and extracts the current active Antigravity session credentials.
 */
function parseLanguageServerProcessLine(line) {
  if (!line.includes('language_server') || !line.includes('--csrf_token')) {
    return null;
  }

  const pidMatch = line.trim().match(/^\S+\s+(\d+)\s+/);
  const csrfMatch = line.match(/--csrf_token(?:=|\s+)(\S+)/);
  const httpMatch = line.match(/--http_port(?:=|\s+)(\d+)/);
  const httpsMatch = line.match(/--https_port(?:=|\s+)(\d+)/);

  return {
    pid: pidMatch ? Number(pidMatch[1]) : null,
    csrfToken: csrfMatch ? csrfMatch[1] : null,
    httpPort: httpMatch ? Number(httpMatch[1]) : null,
    httpsPort: httpsMatch ? Number(httpsMatch[1]) : null
  };
}

function parseLanguageServerLogPorts(logContent) {
  const lines = logContent.split('\n').reverse();
  let httpPort = null;
  let httpsPort = null;

  for (const line of lines) {
    if (!httpsPort) {
      const httpsMatch = line.match(/listening on random port at (\d+) for HTTPS \(gRPC\)/i);
      if (httpsMatch) {
        httpsPort = Number(httpsMatch[1]);
      }
    }
    if (!httpPort) {
      const httpMatch = line.match(/listening on random port at (\d+) for HTTP(?:\s|$)/i);
      if (httpMatch) {
        httpPort = Number(httpMatch[1]);
      }
    }
    if (httpPort && httpsPort) {
      break;
    }
  }

  return { httpPort, httpsPort };
}

function getLanguageServerProcess() {
  try {
    const psOutput = execSync('ps aux | grep -i "[A]ntigravity"', { encoding: 'utf8' });
    for (const line of psOutput.split('\n')) {
      const parsed = parseLanguageServerProcessLine(line);
      if (parsed?.pid && parsed?.csrfToken) {
        return parsed;
      }
    }
  } catch (err) {
    console.debug('Failed to get credentials from process list:', err.message);
  }
  return { pid: null, csrfToken: null, httpPort: null, httpsPort: null };
}

function getPortsFromLsof(pid) {
  const ports = [];
  if (!pid) {
    return { httpPort: null, httpsPort: null };
  }

  try {
    const lsofOutput = execSync(`lsof -nP -a -p ${pid} -iTCP -sTCP:LISTEN`, { encoding: 'utf8' });
    for (const line of lsofOutput.split('\n')) {
      const portMatch = line.match(/(?:127\.0\.0\.1|localhost|\*)[:.](\d+)\s+\(LISTEN\)/);
      if (portMatch) {
        ports.push(Number(portMatch[1]));
      }
    }
  } catch (err) {
    console.debug('Failed to query lsof for ports:', err.message);
  }

  ports.sort((a, b) => a - b);
  return {
    httpsPort: ports[0] || null,
    httpPort: ports[1] || ports[0] || null
  };
}

function getPortsFromLanguageServerLog() {
  try {
    const logPath = path.join(os.homedir(), 'Library/Logs/Antigravity/language_server.log');
    if (fs.existsSync(logPath)) {
      return parseLanguageServerLogPorts(fs.readFileSync(logPath, 'utf8'));
    }
  } catch (err) {
    console.debug('Failed to read logs for ports:', err.message);
  }
  return { httpPort: null, httpsPort: null };
}

function getAntigravityCredentials() {
  const processCreds = getLanguageServerProcess();
  let { pid, csrfToken, httpPort, httpsPort } = processCreds;

  if (!pid || !csrfToken) {
    return {
      pid: null,
      csrfToken: null,
      httpPort: null,
      httpsPort: null,
      running: false,
      status: 'process_not_found'
    };
  }

  const lsofPorts = getPortsFromLsof(pid);
  httpPort = lsofPorts.httpPort || httpPort;
  httpsPort = lsofPorts.httpsPort || httpsPort;

  if (!httpPort || !httpsPort) {
    const logPorts = getPortsFromLanguageServerLog();
    httpPort = httpPort || logPorts.httpPort;
    httpsPort = httpsPort || logPorts.httpsPort;
  }

  return { 
    pid, 
    csrfToken, 
    httpPort, 
    httpsPort,
    running: !!(pid && csrfToken && httpPort),
    status: httpPort ? 'running' : 'port_not_found'
  };
}

/**
 * Detects the local machine's Tailscale IPv4 address.
 */
function pickTailscaleIp(output) {
  return (output || '')
    .split(/\s+/)
    .find(ip => /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) || null;
}

function getTailscaleIp() {
  try {
    const paths = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/Resources/bin/tailscale', 'tailscale'];
    let tailscaleCmd = 'tailscale';
    for (const p of paths) {
      if (p === 'tailscale' || fs.existsSync(p)) {
        tailscaleCmd = p;
        break;
      }
    }
    const ip = pickTailscaleIp(execSync(`${tailscaleCmd} ip -4`, { encoding: 'utf8' }));
    if (ip) return ip;
  } catch (err) {
    console.warn('Tailscale is not active or tailscale CLI is not in PATH.');
  }
  return null;
}

function resolveBindHost(tailscaleIp = getTailscaleIp()) {
  if (process.env.AG_BRIDGE_HOST || process.env.HOST) {
    return process.env.AG_BRIDGE_HOST || process.env.HOST;
  }
  return tailscaleIp || '127.0.0.1';
}

function getPublicHost(bindHost, tailscaleIp) {
  if (bindHost === '0.0.0.0' || bindHost === '::') {
    return tailscaleIp || '127.0.0.1';
  }
  return bindHost;
}

const HOME_WORKSPACE_EXCLUDES = new Set([
  'Library'
]);

function isProjectLikeFolder(name) {
  return /workspace|workspaces|project|projects|code|dev|developer|repo|repos|src/i.test(name);
}

function isDirectoryLike(homeDir, dirent) {
  if (dirent.isDirectory()) return true;
  if (!dirent.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(homeDir, dirent.name)).isDirectory();
  } catch {
    return false;
  }
}

function listHomeWorkspaceFolders(homeDir = os.homedir(), options = {}) {
  const includeHidden = options.includeHidden === true;
  const limit = Number.isFinite(options.limit) ? options.limit : 80;
  let entries = [];

  try {
    entries = fs.readdirSync(homeDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Failed to read home directory: ${err.message}`);
  }

  return entries
    .filter(dirent => isDirectoryLike(homeDir, dirent))
    .filter(dirent => includeHidden || !dirent.name.startsWith('.'))
    .filter(dirent => !HOME_WORKSPACE_EXCLUDES.has(dirent.name))
    .map(dirent => {
      const workspacePath = path.join(homeDir, dirent.name);
      return {
        name: dirent.name,
        path: workspacePath,
        relativePath: `~/${dirent.name}`,
        priority: isProjectLikeFolder(dirent.name) ? 0 : 1
      };
    })
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    })
    .slice(0, Math.max(1, limit))
    .map(({ priority, ...workspace }) => workspace);
}

function isAuthorizedRequest(req, token = AUTH_TOKEN) {
  if (!token) return true;

  const auth = req.headers.authorization || '';
  if (auth === `Bearer ${token}`) return true;
  if (req.headers['x-bridge-token'] === token) return true;
  if (req.query?.token === token || req.query?.bridgeToken === token) return true;
  if (getCookie(req.headers.cookie, 'ag_bridge_token') === token) return true;
  return false;
}

function getCookie(cookieHeader, name) {
  const cookies = String(cookieHeader || '').split(';');
  for (const cookie of cookies) {
    const [rawKey, ...rawValue] = cookie.trim().split('=');
    if (rawKey === name) {
      return decodeURIComponent(rawValue.join('='));
    }
  }
  return '';
}

function requireBridgeAuth(req, res, next) {
  const publicAssetPaths = new Set([
    '/app.js',
    '/sw.js',
    '/manifest.webmanifest',
    '/assets/icon.svg',
    '/assets/antigravity-logo.png'
  ]);
  if (publicAssetPaths.has(req.path)) {
    return next();
  }
  if (AUTH_TOKEN && (req.query?.token === AUTH_TOKEN || req.query?.bridgeToken === AUTH_TOKEN)) {
    res.cookie('ag_bridge_token', AUTH_TOKEN, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000
    });
  }
  if (isAuthorizedRequest(req)) {
    return next();
  }

  if (req.accepts('html')) {
    return res.status(401).send('<!doctype html><title>Unauthorized</title><h1>Unauthorized</h1><p>Open the bridge URL with ?token=YOUR_TOKEN or send an Authorization bearer token.</p>');
  }
  return res.status(401).json({ error: 'unauthorized' });
}

app.use(requireBridgeAuth);

function getAgyPath() {
  const candidates = [
    process.env.AG_BRIDGE_AGY_PATH,
    path.join(os.homedir(), '.local/bin/agy'),
    '/usr/local/bin/agy',
    '/opt/homebrew/bin/agy',
    'agy'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate === 'agy') {
      try {
        return execSync('command -v agy', { encoding: 'utf8', shell: '/bin/zsh' }).trim() || null;
      } catch {
        continue;
      }
    }
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getAgyVersion(agyPath = getAgyPath()) {
  if (!agyPath) return null;
  try {
    const output = execFileSync(agyPath, ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
    return output.trim() || null;
  } catch {
    return null;
  }
}

function getCliStatus() {
  const agyPath = getAgyPath();
  return {
    available: !!agyPath,
    path: agyPath,
    version: getAgyVersion(agyPath),
    timeoutMs: CLI_TIMEOUT_MS,
    maxPromptChars: MAX_PROMPT_CHARS
  };
}

function getLaunchAgentStatus() {
  const label = `com.${os.userInfo().username}.antigravity-bridge`;
  const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  const exists = fs.existsSync(plistPath);
  let loaded = false;
  let pid = null;

  try {
    const output = execSync(`/bin/launchctl print gui/${process.getuid()}/${label}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    loaded = true;
    const pidMatch = output.match(/\bpid = (\d+)/);
    if (pidMatch) {
      pid = Number(pidMatch[1]);
    }
  } catch {
    loaded = false;
  }

  return { label, plistPath, exists, loaded, pid };
}

function getBridgeUrls() {
  const tailscaleIp = getTailscaleIp();
  const bindHost = resolveBindHost(tailscaleIp);
  const publicUrl = `http://${getPublicHost(bindHost, tailscaleIp)}:${DEFAULT_PORT}`;
  const loginUrl = AUTH_TOKEN ? `${publicUrl}?token=${encodeURIComponent(AUTH_TOKEN)}` : publicUrl;

  return {
    tailscaleIp,
    bindHost,
    port: DEFAULT_PORT,
    publicUrl,
    loginUrl,
    authRequired: !!AUTH_TOKEN
  };
}

function normalizeCliWorkingDirectory(input) {
  const fallback = process.env.AG_BRIDGE_CLI_CWD || process.cwd();
  if (!input || typeof input !== 'string') {
    return fallback;
  }

  const expanded = input.startsWith('~/')
    ? path.join(os.homedir(), input.slice(2))
    : input;
  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return fallback;
  }
  return resolved;
}

function buildAgyPromptArgs({ prompt, model, continueSession, extraDirs = [] }) {
  const args = ['-p', prompt, '--print-timeout', `${Math.ceil(CLI_TIMEOUT_MS / 1000)}s`];
  if (model) {
    args.push('--model', model);
  }
  if (continueSession) {
    args.push('--continue');
  }
  for (const dir of extraDirs) {
    if (typeof dir === 'string' && dir.trim()) {
      args.push('--add-dir', dir.trim());
    }
  }
  return args;
}

function limitTrajectoryStepsForClient(parsed, limit = TRAJECTORY_STEP_LIMIT) {
  if (!parsed?.trajectory?.steps || parsed.trajectory.steps.length <= limit) {
    return parsed;
  }

  const totalSteps = parsed.trajectory.steps.length;
  const startIndex = totalSteps - limit;
  parsed.trajectory.steps = parsed.trajectory.steps.slice(-limit).map((step, index) => ({
    ...step,
    bridgeOriginalStepIndex: startIndex + index
  }));
  parsed.truncated = true;
  parsed.totalStepsCount = totalSteps;
  parsed.truncatedFromStepIndex = startIndex;
  return parsed;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

// Status API
app.get('/status', (req, res) => {
  const creds = getAntigravityCredentials();
  const urls = getBridgeUrls();
  res.json({
    bridge: {
      status: 'online',
      ...urls
    },
    antigravity: creds,
    cli: getCliStatus()
  });
});

app.get('/api/setup/status', (req, res) => {
  const urls = getBridgeUrls();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    bridge: {
      status: 'online',
      ...urls
    },
    antigravity: getAntigravityCredentials(),
    cli: getCliStatus(),
    launchAgent: getLaunchAgentStatus(),
    pwa: {
      manifest: '/manifest.webmanifest',
      serviceWorker: '/sw.js',
      icon: '/assets/icon.svg'
    }
  });
});

app.get('/api/setup/qr.svg', async (req, res) => {
  try {
    const { loginUrl } = getBridgeUrls();
    const svg = await QRCode.toString(loginUrl, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 240,
      color: {
        dark: '#0f172a',
        light: '#ffffff'
      }
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.send(svg);
  } catch (err) {
    res.status(500).json({ error: 'qr_failed', message: err.message });
  }
});

// Projects API — serves the user's registered projects
app.get('/api/projects', (req, res) => {
  try {
    const projectsPath = path.join(os.homedir(), '.gemini/projects.json');
    if (fs.existsSync(projectsPath)) {
      const data = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
      res.json(data);
    } else {
      res.json({ projects: {} });
    }
  } catch (err) {
    console.error('Failed to load projects.json:', err.message);
    res.status(500).json({ error: 'Failed to load projects' });
  }
});

app.get('/api/home-workspaces', (req, res) => {
  try {
    const includeHidden = req.query?.includeHidden === '1' || req.query?.includeHidden === 'true';
    const limit = req.query?.limit ? Number(req.query.limit) : 80;
    res.json({
      homeDir: os.homedir(),
      workspaces: listHomeWorkspaceFolders(os.homedir(), { includeHidden, limit })
    });
  } catch (err) {
    console.error('Failed to load home workspaces:', err.message);
    res.status(500).json({ error: 'Failed to load home workspaces' });
  }
});

// Default project directory API
app.get('/api/default-project-dir', (req, res) => {
  const creds = getAntigravityCredentials();
  if (!creds.running) {
    return res.json({ defaultDir: path.join(os.homedir(), '.gemini/antigravity/scratch') });
  }
  // Try to get it from the backend
  fetch(`http://localhost:${creds.httpPort}/exa.language_server_pb.LanguageServerService/GetDefaultProjectDir`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Codeium-Csrf-Token': creds.csrfToken
    },
    body: JSON.stringify({})
  }).then(r => r.json()).then(data => {
    res.json({ defaultDir: data.defaultProjectDir || path.join(os.homedir(), '.gemini/antigravity/scratch') });
  }).catch(err => {
    res.json({ defaultDir: path.join(os.homedir(), '.gemini/antigravity/scratch') });
  });
});

// Wakeup API — launches the Antigravity Desktop App in the background
app.post('/api/wakeup', (req, res) => {
  console.log('[Wakeup] Received wakeup request from client...');
  // 1. Try to open the Antigravity app
  try {
    exec('open -g -a Antigravity', (err) => {
      if (err) {
        console.warn('[Wakeup Warning] Failed to run open -g -a Antigravity:', err.message);
      }
    });
  } catch (e) {
    console.warn('[Wakeup Warning] Exception trying to launch Antigravity:', e.message);
  }

  // 2. Wait 2.5 seconds, then re-check status and return it
  setTimeout(() => {
    const creds = getAntigravityCredentials();
    res.json({
      success: creds.running,
      antigravity: creds
    });
  }, 2500);
});

// Catch-All Connect RPC JSON Proxy
// Helper to buffer and parse the request body JSON
async function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(data));
      } catch (err) {
        resolve(null);
      }
    });
    req.on('error', err => reject(err));
  });
}

async function readJsonBody(req) {
  const body = await readBody(req);
  return body && typeof body === 'object' ? body : {};
}

function stripDataUrlPrefix(value) {
  if (typeof value !== 'string') return value;
  const marker = ';base64,';
  const markerIndex = value.indexOf(marker);
  return markerIndex === -1 ? value : value.substring(markerIndex + marker.length);
}

function normalizeInlineDataValue(value) {
  if (!value) return '';
  if (typeof value === 'string') return stripDataUrlPrefix(value);
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (Array.isArray(value)) return Buffer.from(value).toString('base64');
  if (value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data).toString('base64');
  }
  if (typeof value === 'object') {
    const numericKeys = Object.keys(value).filter(key => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b));
    if (numericKeys.length > 0) {
      return Buffer.from(numericKeys.map(key => value[key])).toString('base64');
    }
  }
  return '';
}

function buildMediaAttachmentFromLegacyImage(image) {
  const mimeType = image?.mimeType || image?.mime_type || 'image/jpeg';
  const inlineData = normalizeInlineDataValue(image?.base64Data || image?.base64_data || image?.data || '');
  return {
    mimeType,
    inlineData
  };
}

function normalizeSendUserCascadeMessageBody(body) {
  if (!body || typeof body !== 'object') return body;
  if (Array.isArray(body.images) && body.images.length > 0) {
    const media = Array.isArray(body.media) ? body.media : [];
    body.media = [
      ...media,
      ...body.images.map(buildMediaAttachmentFromLegacyImage).filter(item => item.inlineData)
    ];
    delete body.images;
  }
  return body;
}

app.get('/api/cli/status', (req, res) => {
  res.json(getCliStatus());
});

app.post('/api/cli/prompt', async (req, res) => {
  const agyPath = getAgyPath();
  if (!agyPath) {
    return res.status(503).json({
      error: 'agy_not_found',
      message: 'Antigravity CLI was not found. Set AG_BRIDGE_AGY_PATH or install agy in ~/.local/bin.'
    });
  }

  const body = await readJsonBody(req);
  const prompt = String(body.prompt || '').trim();
  if (!prompt) {
    return res.status(400).json({ error: 'missing_prompt' });
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    return res.status(413).json({
      error: 'prompt_too_large',
      maxPromptChars: MAX_PROMPT_CHARS
    });
  }

  const cwd = normalizeCliWorkingDirectory(body.cwd);
  const args = buildAgyPromptArgs({
    prompt,
    model: typeof body.model === 'string' ? body.model.trim() : '',
    continueSession: body.continueSession === true,
    extraDirs: Array.isArray(body.extraDirs) ? body.extraDirs : []
  });

  res.status(200);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const child = spawn(agyPath, args, {
    cwd,
    env: {
      ...process.env,
      FORCE_COLOR: '0',
      NO_COLOR: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let finished = false;
  const finish = (message) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (message) {
      res.write(message);
    }
    res.end();
  };

  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    setTimeout(() => {
      if (!finished) child.kill('SIGKILL');
    }, 2000).unref();
    finish(`\n[bridge] agy timed out after ${Math.round(CLI_TIMEOUT_MS / 1000)}s\n`);
  }, CLI_TIMEOUT_MS);
  timer.unref();

  req.on('close', () => {
    if (!finished) {
      child.kill('SIGTERM');
    }
  });

  child.stdout.on('data', chunk => res.write(chunk));
  child.stderr.on('data', chunk => res.write(chunk));
  child.on('error', err => {
    finish(`\n[bridge] failed to start agy: ${err.message}\n`);
  });
  child.on('close', code => {
    finish(code === 0 ? '' : `\n[bridge] agy exited with code ${code}\n`);
  });
});

// Loads a fallback model configuration cloned from the active setup
let defaultConfig = null;
function getDefaultConfig() {
  if (!defaultConfig) {
    try {
      const data = fs.readFileSync('config_extracted.json', 'utf8');
      defaultConfig = JSON.parse(data);
    } catch (err) {
      console.warn('Failed to load config_extracted.json fallback:', err.message);
      // Basic backup fallback
      defaultConfig = {
        plannerConfig: {
          planModel: 'MODEL_PLACEHOLDER_M132',
          requestedModel: { model: 'MODEL_PLACEHOLDER_M132' },
          modelName: 'gemini-3-flash-agent'
        }
      };
    }
  }
  return defaultConfig;
}

let cachedModels = null;
async function fetchModelsIfNeeded(creds) {
  if (cachedModels) return cachedModels;
  try {
    const url = `http://localhost:${creds.httpPort}/exa.language_server_pb.LanguageServerService/GetAvailableModels`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Codeium-Csrf-Token': creds.csrfToken
      },
      body: '{}'
    });
    if (res.ok) {
      const data = await res.json();
      cachedModels = data?.response?.models || {};
      return cachedModels;
    }
  } catch (err) {
    console.error('Failed to pre-fetch available models:', err.message);
  }
  return {};
}


// Catch-All Connect RPC Proxy
app.post('/exa.language_server_pb.LanguageServerService/:method', async (req, res) => {
  const creds = getAntigravityCredentials();
  if (!creds.running) {
    return res.status(503).json({ 
      code: 'unavailable',
      message: 'Antigravity language server is not running on the Mac.' 
    });
  }

  const url = `http://localhost:${creds.httpPort}/exa.language_server_pb.LanguageServerService/${req.params.method}`;
  console.log(`[Proxy] Routing ${req.params.method} to Go backend...`);

  try {
    let requestBody;
    let requestHeaders = {
      'Content-Type': req.headers['content-type'] || 'application/json',
      'X-Codeium-Csrf-Token': creds.csrfToken,
    };

    // If sending a message, dynamically enrich it with the active cascadeConfig
    if (req.params.method === 'SendUserCascadeMessage') {
      const parsedBody = await readBody(req);
      if (parsedBody && parsedBody.cascadeId) {
        normalizeSendUserCascadeMessageBody(parsedBody);
        const mediaCount = Array.isArray(parsedBody.media) ? parsedBody.media.length : 0;
        console.log(`[Proxy] SendUserCascadeMessage: body size = ${JSON.stringify(parsedBody).length} bytes, has media = ${mediaCount > 0}, media count = ${mediaCount}`);
        const chosenModelName = parsedBody.selectedModel;
        delete parsedBody.selectedModel; // remove custom field before sending to Go backend
        
        if (!parsedBody.cascadeConfig) {
          try {
            const trajUrl = `http://localhost:${creds.httpPort}/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory`;
            const trajRes = await fetch(trajUrl, {
              method: 'POST',
              headers: requestHeaders,
              body: JSON.stringify({ cascadeId: parsedBody.cascadeId })
            });
            if (trajRes.ok) {
              const trajData = await trajRes.json();
              const metadatas = trajData?.trajectory?.executorMetadatas || [];
              let activeConfig = null;
              for (let i = metadatas.length - 1; i >= 0; i--) {
                if (metadatas[i]?.cascadeConfig) {
                  activeConfig = JSON.parse(JSON.stringify(metadatas[i].cascadeConfig)); // deep clone
                  break;
                }
              }
              if (activeConfig) {
                console.log(`[Enricher] Loaded cascadeConfig from existing trajectory.`);
                parsedBody.cascadeConfig = activeConfig;
              } else {
                console.log(`[Enricher] No config found in trajectory. Loading default.`);
                parsedBody.cascadeConfig = JSON.parse(JSON.stringify(getDefaultConfig())); // deep clone
              }
            } else {
              parsedBody.cascadeConfig = JSON.parse(JSON.stringify(getDefaultConfig())); // deep clone
            }
          } catch (e) {
            console.warn('[Enricher] Failed to query target trajectory:', e.message);
            parsedBody.cascadeConfig = JSON.parse(JSON.stringify(getDefaultConfig())); // deep clone
          }
        }
        
        if (chosenModelName) {
          const modelsList = await fetchModelsIfNeeded(creds);
          const modelInfo = modelsList[chosenModelName];
          if (modelInfo) {
            const modelId = modelInfo.model; // e.g. "MODEL_PLACEHOLDER_M16"
            if (parsedBody.cascadeConfig && parsedBody.cascadeConfig.plannerConfig) {
              parsedBody.cascadeConfig.plannerConfig.modelName = chosenModelName;
              parsedBody.cascadeConfig.plannerConfig.planModel = modelId;
              parsedBody.cascadeConfig.plannerConfig.requestedModel = { model: modelId };
              console.log(`[Enricher] Overrode model to ${chosenModelName} (${modelId})`);
            }
          }
        }
      }
      requestBody = JSON.stringify(parsedBody);
    } else {
      // For all other requests, pass the raw stream directly
      requestBody = req;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers: requestHeaders,
      duplex: 'half',
      body: requestBody
    });

    if (!response.ok) {
      const errText = await response.text();
      console.warn(`[Proxy Warning] ${req.params.method} returned status ${response.status}: ${errText}`);
      res.status(response.status);
      res.setHeader('Content-Type', 'application/json');
      res.send(errText);
      return;
    }

    // Copy backend response status and headers to client
    res.status(response.status);
    for (const [key, value] of response.headers.entries()) {
      const lowerKey = key.toLowerCase();
      if (lowerKey !== 'content-encoding' && 
          lowerKey !== 'content-length' && 
          lowerKey !== 'transfer-encoding') {
        res.setHeader(key, value);
      }
    }

    if (req.params.method === 'GetCascadeTrajectory') {
      let responseText = '';
      try {
        responseText = await response.text();
        const parsed = JSON.parse(responseText);
        const originalStepCount = parsed?.trajectory?.steps?.length || 0;
        limitTrajectoryStepsForClient(parsed);
        if (parsed.truncated) {
          console.log(`[Proxy] Truncated GetCascadeTrajectory steps from ${originalStepCount} to ${TRAJECTORY_STEP_LIMIT} for performance`);
        }
        res.send(JSON.stringify(parsed));
      } catch (e) {
        console.warn('[Proxy Warning] Failed to process GetCascadeTrajectory response:', e.message);
        res.send(responseText);
      }
    } else {
      Readable.fromWeb(response.body).pipe(res);
    }
  } catch (err) {
    console.error(`[Proxy Error] ${req.params.method}:`, err);
    res.status(500).json({ 
      code: 'internal',
      message: `Bridge proxy error: ${err.message}` 
    });
  }
});

// Serve external application JS file
app.get('/app.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(process.cwd(), 'app.js'));
});

app.get('/sw.js', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/javascript');
  res.sendFile(path.join(process.cwd(), 'sw.js'));
});

app.get('/manifest.webmanifest', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/manifest+json');
  res.sendFile(path.join(process.cwd(), 'manifest.webmanifest'));
});

app.get('/assets/icon.svg', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('image/svg+xml');
  res.sendFile(path.join(process.cwd(), 'assets/icon.svg'));
});

app.get('/assets/antigravity-logo.png', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('image/png');
  res.sendFile(path.join(process.cwd(), 'assets/antigravity-logo.png'));
});

// Interactive Dashboard UI (Pixel-Perfect Antigravity App Replica)
app.get('/', (req, res) => {
  const creds = getAntigravityCredentials();
  const tailscaleIp = getTailscaleIp() || '127.0.0.1';

  res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Antigravity</title>
  <meta name="theme-color" content="#0b0d10">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="Antigravity">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="/assets/icon.svg">
  
  <!-- Premium Fonts and Icons -->
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;500;750&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..48,100..700,0..1,-50..200" />
  
  <!-- Markdown Parsing & Syntax Highlighting (async - don't block UI) -->
  <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js" async></script>
  <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/themes/prism-tomorrow.min.css" />
  <script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/components/prism-core.min.js" async></script>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/prism/1.29.0/plugins/autoloader/prism-autoloader.min.js" async></script>

  <style>
    :root {
      --bg-primary: #0b0d10;
      --bg-chat-canvas: #0e1318;
      --bg-sidebar: #131920;
      --bg-card: #181d24;
      --border-color: #1d242c;
      --text-primary: #f3f4f6;
      --text-muted: #64748b;
      --color-indigo: #4f46e5;
      --color-indigo-light: #6366f1;
      --color-green: #10b981;
      --color-amber: #f59e0b;
      --color-red: #ef4444;
      --font-ui: 'Outfit', sans-serif;
      --font-mono: 'JetBrains Mono', monospace;
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      font-family: var(--font-ui);
      background-color: var(--bg-primary);
      color: var(--text-primary);
      height: 100vh;
      height: 100dvh;
      width: 100vw;
      max-width: 100vw;
      display: flex;
      overflow: hidden;
    }

    button, input, select {
      font: inherit;
    }

    /* Scrollbars custom styling */
    ::-webkit-scrollbar {
      width: 6px;
      height: 6px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: #232d38;
      border-radius: 3px;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: #2d3b4a;
    }

    /* Layout Components */
    .sidebar {
      width: 280px;
      background-color: var(--bg-sidebar);
      border-right: 1px solid var(--border-color);
      display: flex;
      flex-direction: column;
      height: 100%;
      flex-shrink: 0;
      transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1);
      z-index: 100;
    }

    .main-container {
      flex: 1;
      display: flex;
      flex-direction: column;
      height: 100%;
      position: relative;
      background-color: var(--bg-chat-canvas);
      min-width: 0;
      width: 100%;
    }

    /* Sidebar Components */
    .sidebar-header {
      padding: 1.25rem;
      border-bottom: 1px solid var(--border-color);
      display: flex;
      flex-direction: column;
      gap: 0.75rem;
    }

    .sidebar-title {
      font-size: 1.25rem;
      font-weight: 800;
      color: #fff;
      display: flex;
      align-items: center;
      gap: 0.6rem;
    }

    .brand-logo {
      width: 24px;
      height: 24px;
    }

    /* New Chat Button */
    .btn-new-chat {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      width: 100%;
      padding: 0.65rem 1rem;
      border-radius: 10px;
      border: 1px solid rgba(79, 70, 229, 0.25);
      background: linear-gradient(135deg, rgba(79, 70, 229, 0.12) 0%, rgba(168, 85, 247, 0.06) 100%);
      color: #c7d2fe;
      font-family: var(--font-ui);
      font-size: 0.85rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.2s ease;
    }

    .btn-new-chat:hover {
      background: linear-gradient(135deg, rgba(79, 70, 229, 0.2) 0%, rgba(168, 85, 247, 0.12) 100%);
      border-color: rgba(79, 70, 229, 0.45);
      color: #fff;
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(79, 70, 229, 0.15);
    }

    .btn-new-chat:active {
      transform: translateY(0);
    }

    .btn-new-chat .material-symbols-outlined {
      font-size: 1.15rem;
      color: var(--color-indigo-light);
    }

    /* Project Picker Modal */
    .modal-overlay {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.7);
      backdrop-filter: blur(6px);
      z-index: 1000;
      display: none;
      align-items: center;
      justify-content: center;
      animation: fadeIn 0.2s ease;
    }

    .modal-overlay.visible {
      display: flex;
    }

    @keyframes fadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    @keyframes slideUp {
      from { opacity: 0; transform: translateY(20px) scale(0.97); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    .modal-card {
      background: var(--bg-sidebar);
      border: 1px solid var(--border-color);
      border-radius: 16px;
      width: 90%;
      max-width: 480px;
      max-height: 80vh;
      display: flex;
      flex-direction: column;
      box-shadow: 0 25px 50px rgba(0, 0, 0, 0.5);
      animation: slideUp 0.25s cubic-bezier(0.16, 1, 0.3, 1);
    }

    .modal-header {
      padding: 1.25rem 1.5rem;
      border-bottom: 1px solid var(--border-color);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .modal-header h2 {
      font-size: 1.1rem;
      font-weight: 700;
      color: #fff;
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }

    .modal-header h2 .material-symbols-outlined {
      color: var(--color-indigo-light);
      font-size: 1.3rem;
    }

    .modal-close {
      background: none;
      border: none;
      color: var(--text-muted);
      cursor: pointer;
      display: flex;
      align-items: center;
      padding: 0.25rem;
      border-radius: 6px;
      transition: all 0.15s ease;
    }

    .modal-close:hover {
      background: rgba(255, 255, 255, 0.05);
      color: #fff;
    }

    .modal-body {
      padding: 1rem 1.5rem;
      overflow-y: auto;
      flex: 1;
    }

    .modal-section-label {
      font-size: 0.7rem;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 1.5px;
      font-weight: 700;
      margin-bottom: 0.75rem;
    }

    .project-list {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }

    .project-empty {
      text-align: center;
      color: var(--text-muted);
      padding: 0.9rem 0.75rem;
      font-size: 0.85rem;
      line-height: 1.4;
    }

    .project-empty.error {
      color: var(--color-red);
    }

    .project-item {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.75rem 1rem;
      border-radius: 10px;
      cursor: pointer;
      transition: all 0.15s ease;
      color: #94a3b8;
      border: 1px solid transparent;
    }

    .project-item:hover {
      background: rgba(79, 70, 229, 0.06);
      color: #fff;
      border-color: rgba(79, 70, 229, 0.15);
    }

    .project-item .material-symbols-outlined {
      font-size: 1.25rem;
      color: var(--color-indigo-light);
      flex-shrink: 0;
    }

    .project-item-details {
      flex: 1;
      min-width: 0;
    }

    .project-item-name {
      font-size: 0.9rem;
      font-weight: 600;
      color: #e2e8f0;
    }

    .project-item-path {
      font-size: 0.7rem;
      color: var(--text-muted);
      font-family: var(--font-mono);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-top: 0.15rem;
    }

    .project-divider {
      border: none;
      border-top: 1px solid var(--border-color);
      margin: 0.75rem 0;
    }

    .btn-blank-chat {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      width: 100%;
      padding: 0.75rem 1rem;
      border-radius: 10px;
      cursor: pointer;
      transition: all 0.15s ease;
      color: #94a3b8;
      border: 1px dashed rgba(255, 255, 255, 0.1);
      background: none;
      font-family: var(--font-ui);
      font-size: 0.9rem;
    }

    .btn-blank-chat:hover {
      background: rgba(255, 255, 255, 0.03);
      color: #fff;
      border-color: rgba(255, 255, 255, 0.2);
    }

    .btn-blank-chat .material-symbols-outlined {
      font-size: 1.25rem;
      color: var(--color-green);
    }

    .modal-footer {
      padding: 1rem 1.5rem;
      border-top: 1px solid var(--border-color);
      display: flex;
      justify-content: flex-end;
      gap: 0.75rem;
    }

    .modal-btn {
      padding: 0.5rem 1.25rem;
      border-radius: 8px;
      font-family: var(--font-ui);
      font-size: 0.85rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease;
    }

    .modal-btn-secondary {
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border-color);
      color: var(--text-muted);
    }

    .modal-btn-secondary:hover {
      background: rgba(255, 255, 255, 0.08);
      color: #fff;
    }

    /* Loading spinner */
    .spinner {
      width: 18px;
      height: 18px;
      border: 2px solid rgba(255, 255, 255, 0.1);
      border-top: 2px solid var(--color-indigo-light);
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
      margin: 1.5rem auto;
    }

    @keyframes spin {
      to { transform: rotate(360deg); }
    }

    .badge-status {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.25rem 0.6rem;
      border-radius: 9999px;
      font-size: 0.7rem;
      font-weight: 600;
      background: rgba(255, 255, 255, 0.02);
      border: 1px solid var(--border-color);
      width: fit-content;
      color: #94a3b8;
    }

    .status-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background-color: var(--color-red);
    }
    .status-dot.active {
      background-color: var(--color-green);
      box-shadow: 0 0 6px var(--color-green);
      animation: pulse 2s infinite;
    }

    @keyframes pulse {
      0% { opacity: 0.6; }
      50% { opacity: 1; }
      100% { opacity: 0.6; }
    }

    .connection-banner {
      background-color: rgba(239, 68, 68, 0.08);
      border-bottom: 1px solid rgba(239, 68, 68, 0.15);
      color: #fca5a5;
      padding: 0.6rem 1.25rem;
      font-size: 0.8rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.5rem;
      font-weight: 500;
      animation: fadeIn 0.2s ease;
      box-sizing: border-box;
      width: 100%;
    }
    .connection-banner-btn {
      background: var(--color-red);
      color: #fff;
      border: none;
      padding: 0.3rem 0.75rem;
      border-radius: 6px;
      font-family: var(--font-ui);
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      transition: all 0.15s ease;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
    }
    .connection-banner-btn:hover {
      background: #dc2626;
      transform: scale(1.02);
    }
    .connection-banner-btn:disabled {
      background: rgba(255, 255, 255, 0.05);
      color: var(--text-muted);
      cursor: not-allowed;
    }

    .sidebar-scroll {
      flex: 1;
      overflow-y: auto;
      padding: 0.75rem;
    }

    .section-label {
      font-size: 0.7rem;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 1.5px;
      margin: 0.5rem 0.5rem 0.75rem 0.5rem;
      font-weight: 700;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    .convo-list {
      display: flex;
      flex-direction: column;
    }

    .convo-item {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.75rem 0.85rem;
      border-radius: 8px;
      margin-bottom: 0.25rem;
      cursor: pointer;
      transition: all 0.15s ease;
      color: #94a3b8;
      border-left: 3px solid transparent;
    }

    .convo-item:hover {
      background: rgba(255, 255, 255, 0.02);
      color: var(--text-primary);
    }

    .convo-item.selected {
      background: rgba(79, 70, 229, 0.09);
      color: #fff;
      font-weight: 500;
      border-left-color: var(--color-indigo);
      border-radius: 0 8px 8px 0;
    }

    .convo-icon {
      font-size: 1.25rem !important;
      color: var(--text-muted);
    }
    
    .convo-item.selected .convo-icon {
      color: var(--color-indigo-light);
    }

    .convo-details {
      flex: 1;
      min-width: 0;
    }

    .convo-name {
      font-size: 0.85rem;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .convo-meta {
      font-size: 0.7rem;
      color: var(--text-muted);
      margin-top: 0.15rem;
      display: flex;
      justify-content: space-between;
    }

    .btn-refresh {
      background: none;
      border: none;
      color: var(--color-indigo-light);
      cursor: pointer;
      display: flex;
      align-items: center;
    }

    /* Top Bar Components */
    .topbar {
      height: 60px;
      border-bottom: 1px solid var(--border-color);
      display: flex;
      align-items: center;
      padding: 0 1.5rem;
      justify-content: space-between;
      background: var(--bg-primary);
    }

    .topbar-left {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      min-width: 0;
      flex: 1;
    }

    .menu-btn {
      background: none;
      border: none;
      color: #fff;
      cursor: pointer;
      display: none;
      align-items: center;
      justify-content: center;
    }

    .topbar-title {
      font-size: 1rem;
      font-weight: 600;
      color: #fff;
      display: flex;
      align-items: center;
      gap: 0.5rem;
      min-width: 0;
    }
    
    .topbar-title span {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .topbar-right {
      display: flex;
      align-items: center;
      gap: 1rem;
      flex-shrink: 0;
    }

    .mode-switch {
      display: inline-flex;
      align-items: center;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }

    .mode-btn {
      border: none;
      background: transparent;
      color: var(--text-muted);
      font-family: var(--font-ui);
      font-size: 0.76rem;
      font-weight: 650;
      padding: 0.35rem 0.55rem;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease;
    }

    .mode-btn .material-symbols-outlined {
      font-size: 1rem;
    }

    .full-access-indicator {
      border: 1px solid #2a2a2a;
      border-radius: 999px;
      background: #151515;
      color: #e8f0fe;
      min-height: 36px;
      padding: 0 0.7rem;
      display: none;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
      font-family: var(--font-ui);
      font-size: 0.78rem;
      font-weight: 600;
      cursor: pointer;
    }

    .full-access-indicator:hover {
      background: #202124;
    }

    .full-access-indicator .material-symbols-outlined {
      color: #8ab4f8;
      font-size: 1rem;
    }

    .mode-btn.active {
      background: rgba(79, 70, 229, 0.18);
      color: #fff;
    }

    .cli-status-badge {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      color: var(--color-red);
      border: 1px solid rgba(239, 68, 68, 0.22);
      background: rgba(239, 68, 68, 0.06);
      padding: 0.3rem 0.55rem;
      border-radius: 6px;
      white-space: nowrap;
    }

    .cli-status-badge.active {
      color: var(--color-green);
      border-color: rgba(16, 185, 129, 0.28);
      background: rgba(16, 185, 129, 0.07);
    }

    .setup-btn {
      border: 1px solid var(--border-color);
      background: rgba(255, 255, 255, 0.025);
      color: #cbd5e1;
      min-height: 32px;
      padding: 0.35rem 0.65rem;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-family: var(--font-ui);
      font-size: 0.76rem;
      font-weight: 650;
      cursor: pointer;
      transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
    }

    .setup-btn:hover {
      background: rgba(255, 255, 255, 0.055);
      border-color: rgba(99, 102, 241, 0.38);
      color: #fff;
    }

    .mac-badge {
      font-family: var(--font-mono);
      font-size: 0.7rem;
      background: rgba(255, 255, 255, 0.02);
      padding: 0.3rem 0.6rem;
      border-radius: 4px;
      border: 1px solid var(--border-color);
      color: var(--text-muted);
    }

    .quota-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border-color);
      border-radius: 6px;
      padding: 0.35rem 0.65rem;
      font-size: 0.75rem;
      font-weight: 600;
      color: var(--text-primary);
      transition: all 0.2s ease;
      cursor: help;
    }
    
    .quota-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background-color: var(--color-green);
      box-shadow: 0 0 6px var(--color-green);
      display: inline-block;
    }

    .quota-dot.warning {
      background-color: var(--color-amber);
      box-shadow: 0 0 6px var(--color-amber);
    }

    .quota-dot.danger {
      background-color: var(--color-red);
      box-shadow: 0 0 6px var(--color-red);
    }

    .model-select {
      background-color: var(--bg-card);
      border: 1px solid var(--border-color);
      color: var(--text-primary);
      font-family: var(--font-ui);
      font-size: 0.8rem;
      font-weight: 500;
      padding: 0.35rem 1.8rem 0.35rem 0.75rem;
      border-radius: 6px;
      cursor: pointer;
      outline: none;
      transition: all 0.2s ease;
      appearance: none;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%2364748b'%3E%3Cpath d='M7 10l5 5 5-5z'/%3E%3C/svg%3E");
      background-repeat: no-repeat;
      background-position: right 0.5rem center;
      background-size: 1.2rem;
    }

    .model-select:hover {
      border-color: rgba(99, 102, 241, 0.4);
      background-color: rgba(255, 255, 255, 0.02);
    }

    .model-select:focus {
      border-color: var(--color-indigo-light);
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.15);
    }

    .truncation-banner {
      background-color: rgba(99, 102, 241, 0.05);
      border-bottom: 1px solid var(--border-color);
      color: var(--color-indigo-light);
      padding: 0.75rem 2rem;
      font-size: 0.8rem;
      font-weight: 500;
      display: flex;
      align-items: center;
      gap: 0.5rem;
      justify-content: center;
    }

    /* Chat History Canvas */
    .chat-container {
      flex: 1;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      background-color: var(--bg-primary);
    }

    .chat-placeholder {
      margin: auto;
      text-align: center;
      max-width: 400px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 1rem;
      padding: 2rem;
      color: var(--text-muted);
    }

    .chat-placeholder-icon {
      font-size: 3rem !important;
      color: var(--color-indigo);
      background: rgba(79, 70, 229, 0.08);
      padding: 1rem;
      border-radius: 50%;
    }

    .chat-placeholder h3 {
      color: #fff;
      font-size: 1.15rem;
      font-weight: 700;
    }

    .chat-placeholder p {
      font-size: 0.85rem;
      line-height: 1.5;
    }

    /* Rows and Avatars representing Antigravity Desktop style */
    .message-row {
      display: flex;
      padding: 1.25rem 2rem;
      border-bottom: 1px solid var(--border-color);
    }

    .message-row.user {
      background: rgba(79, 70, 229, 0.015);
    }

    .message-row.agent {
      background: transparent;
    }

    .message-row.system-tool {
      background: transparent;
      padding-top: 0.5rem;
      padding-bottom: 0.5rem;
      border-bottom: none;
    }
    
    .message-row.system-tool + .message-row.system-tool {
      padding-top: 0;
    }

    .message-avatar-col {
      width: 40px;
      margin-right: 12px;
      flex-shrink: 0;
    }

    .avatar {
      width: 32px;
      height: 32px;
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 600;
      font-size: 0.85rem;
      user-select: none;
    }

    .avatar.user {
      background: #232a35;
      color: var(--text-primary);
      border: 1px solid var(--border-color);
    }

    .avatar.agent {
      background: linear-gradient(135deg, var(--color-indigo) 0%, #7c3aed 100%);
      color: #fff;
      font-size: 1.1rem;
    }

    .avatar-logo {
      width: 25px;
      height: 25px;
      object-fit: contain;
      display: block;
    }

    .avatar.cli-avatar {
      background: linear-gradient(135deg, var(--color-indigo) 0%, #7c3aed 100%);
      color: #fff;
    }

    .avatar.tool {
      background: #12161f;
      color: var(--text-muted);
      border: 1px solid var(--border-color);
    }

    .avatar.system {
      background: rgba(239, 68, 68, 0.1);
      color: var(--color-red);
      border: 1px solid rgba(239, 68, 68, 0.2);
    }

    .message-content-col {
      flex: 1;
      min-width: 0; /* Important for code scroll overflow */
    }

    .message-sender-name {
      font-size: 0.8rem;
      font-weight: 600;
      color: var(--text-primary);
      margin-bottom: 0.4rem;
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }

    .message-bubble {
      font-size: 0.95rem;
      line-height: 1.6;
      color: #cbd5e1;
      word-break: break-word;
      overflow-wrap: anywhere;
    }

    /* Accordions styled exactly like Antigravity tool runs */
    .tool-accordion {
      background: var(--bg-card);
      border: 1px solid var(--border-color);
      border-radius: 6px;
      overflow: hidden;
      margin-top: 0.25rem;
      margin-bottom: 0.25rem;
      max-width: 100%;
    }

    .tool-accordion summary {
      display: flex;
      align-items: center;
      padding: 0.6rem 0.85rem;
      cursor: pointer;
      user-select: none;
      gap: 0.6rem;
      outline: none;
      min-width: 0;
      width: 100%;
      box-sizing: border-box;
    }

    .tool-accordion summary::-webkit-details-marker {
      display: none;
    }

    .tool-accordion summary:hover {
      background: rgba(255, 255, 255, 0.02);
    }

    .tool-accordion-icon {
      color: var(--color-indigo-light);
      font-size: 1.15rem !important;
      display: flex;
      align-items: center;
      flex-shrink: 0;
    }

    .tool-accordion-title {
      font-family: var(--font-mono);
      font-size: 0.8rem;
      font-weight: 650;
      color: #e2e8f0;
      flex-shrink: 0;
    }

    .tool-accordion-subtitle {
      font-size: 0.75rem;
      color: var(--text-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      flex: 1;
      min-width: 0;
    }

    .tool-accordion-status {
      margin-left: auto;
      display: flex;
      align-items: center;
    }

    .tool-status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background-color: var(--text-muted);
    }

    .tool-status-dot.success {
      background-color: var(--color-green);
      box-shadow: 0 0 6px var(--color-green);
    }

    .tool-status-dot.running {
      background-color: var(--color-amber);
      box-shadow: 0 0 6px var(--color-amber);
      animation: toolPulse 1.5s infinite;
    }

    .tool-status-dot.error {
      background-color: var(--color-red);
      box-shadow: 0 0 6px var(--color-red);
    }

    @keyframes toolPulse {
      0% { opacity: 0.4; }
      50% { opacity: 1; }
      100% { opacity: 0.4; }
    }

    .tool-accordion-body {
      padding: 0.75rem 1rem;
      background: #090b0e;
      border-top: 1px solid var(--border-color);
    }

    .tool-accordion-body pre {
      font-family: var(--font-mono);
      font-size: 0.8rem;
      color: #a7b5c6;
      white-space: pre-wrap;
      word-break: break-all;
      margin: 0;
    }

    /* Thinking Collapsible Box */
    .thinking-details {
      background: rgba(255, 255, 255, 0.015);
      border: 1px solid rgba(255, 255, 255, 0.04);
      border-radius: 6px;
      margin-bottom: 0.75rem;
      overflow: hidden;
    }

    .thinking-details summary {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.4rem 0.6rem;
      font-size: 0.75rem;
      color: var(--text-muted);
      cursor: pointer;
      user-select: none;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }

    .thinking-details summary:hover {
      background: rgba(255, 255, 255, 0.02);
      color: var(--text-primary);
    }

    .thinking-content {
      padding: 0.6rem;
      font-size: 0.8rem;
      color: #94a3b8;
      line-height: 1.5;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-wrap: anywhere;
      border-top: 1px solid rgba(255, 255, 255, 0.03);
      background: #090b0e;
      font-family: var(--font-mono);
    }

    /* Markdown content tags */
    .message-bubble h1, .message-bubble h2, .message-bubble h3 {
      font-weight: 700;
      margin: 0.85rem 0 0.5rem 0;
      color: #fff;
    }
    .message-bubble h1 { font-size: 1.2rem; }
    .message-bubble h2 { font-size: 1.1rem; }
    .message-bubble h3 { font-size: 1rem; }
    .message-bubble p {
      margin-bottom: 0.75rem;
    }
    .message-bubble p:last-child {
      margin-bottom: 0;
    }
    .message-bubble ul, .message-bubble ol {
      margin-left: 1.25rem;
      margin-bottom: 0.75rem;
    }
    .message-bubble li {
      margin-bottom: 0.25rem;
    }
    .message-bubble code {
      font-family: var(--font-mono);
      background: rgba(255, 255, 255, 0.06);
      padding: 0.15rem 0.35rem;
      border-radius: 4px;
      font-size: 0.85em;
      color: #e2e8f0;
    }
    .message-bubble pre {
      margin: 0.85rem 0;
      border-radius: 6px !important;
      font-size: 0.8rem !important;
      border: 1px solid var(--border-color);
      background: #090b0e !important;
      overflow-x: auto;
      max-width: 100%;
    }
    .message-bubble pre code {
      padding: 0;
      background: transparent;
      color: inherit;
      white-space: pre;
    }

    /* Table styling to prevent overflows */
    .message-bubble table {
      width: 100%;
      border-collapse: collapse;
      margin: 0.85rem 0;
      display: block;
      overflow-x: auto;
      max-width: 100%;
    }
    .message-bubble th, .message-bubble td {
      border: 1px solid var(--border-color);
      padding: 0.5rem 0.75rem;
      text-align: left;
    }
    .message-bubble th {
      background-color: rgba(255, 255, 255, 0.04);
      font-weight: 600;
      color: #fff;
    }

    /* Error Message rows style */
    .message-row.error {
      background: rgba(239, 68, 68, 0.03);
      border-bottom: 1px solid rgba(239, 68, 68, 0.1);
    }

    .message-row.error .message-bubble {
      color: #fca5a5;
      font-family: var(--font-mono);
      font-size: 0.85rem;
    }

    .cli-output {
      width: 100%;
      min-height: 120px;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-wrap: anywhere;
      margin: 0;
      padding: 0.85rem 1rem;
      border-radius: 8px;
      border: 1px solid var(--border-color);
      background: #070a0d;
      color: #cbd5e1;
      font-family: var(--font-mono);
      font-size: 0.83rem;
      line-height: 1.55;
    }

    .cli-transcript-toolbar {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.45rem;
      color: var(--text-muted);
      font-size: 0.72rem;
      font-family: var(--font-mono);
    }

    .cli-copy-btn {
      margin-left: auto;
      border: 1px solid var(--border-color);
      background: rgba(255, 255, 255, 0.03);
      color: #cbd5e1;
      border-radius: 7px;
      padding: 0.3rem 0.55rem;
      font-family: var(--font-ui);
      font-size: 0.72rem;
      font-weight: 650;
      cursor: pointer;
    }

    .cli-row[data-state="running"] .cli-output {
      border-color: rgba(245, 158, 11, 0.25);
    }

    .cli-row[data-state="error"] .cli-output {
      border-color: rgba(239, 68, 68, 0.35);
      color: #fecaca;
    }

    /* System Message rows style */
    .message-row.system {
      background: transparent;
      padding-top: 0.35rem;
      padding-bottom: 0.35rem;
      border-bottom: none;
    }
    
    .message-row.system .message-bubble {
      color: var(--text-muted);
      font-family: var(--font-mono);
      font-size: 0.75rem;
    }

    /* Input Footer */
    .footer {
      padding: 1rem 1.5rem;
      padding-bottom: max(1rem, env(safe-area-inset-bottom));
      background: var(--bg-primary);
      border-top: 1px solid var(--border-color);
    }

    .input-wrapper {
      max-width: 800px;
      margin: 0 auto;
      display: flex;
      gap: 0.75rem;
      background: #11151d;
      border: 1px solid var(--border-color);
      padding: 0.25rem 0.5rem;
      border-radius: 20px;
      align-items: center;
    }

    .cli-options {
      max-width: 800px;
      margin: 0 auto 0.6rem auto;
      display: flex;
      align-items: center;
      gap: 0.6rem;
      color: var(--text-muted);
      font-size: 0.75rem;
    }

    .cli-model-input {
      width: 170px;
      background: #11151d;
      border: 1px solid var(--border-color);
      color: var(--text-primary);
      font-family: var(--font-mono);
      font-size: 0.72rem;
      padding: 0.42rem 0.55rem;
      border-radius: 7px;
      outline: none;
    }

    .cli-toggle {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      white-space: nowrap;
    }

    .cli-stop-btn {
      margin-left: auto;
      border: 1px solid rgba(239, 68, 68, 0.25);
      background: rgba(239, 68, 68, 0.08);
      color: #fca5a5;
      font-family: var(--font-ui);
      font-size: 0.75rem;
      font-weight: 650;
      padding: 0.4rem 0.65rem;
      border-radius: 7px;
      cursor: pointer;
    }

    .setup-card {
      max-width: 560px;
    }

    .setup-content {
      display: grid;
      gap: 0.9rem;
    }

    .setup-hero {
      display: grid;
      grid-template-columns: 180px 1fr;
      gap: 1rem;
      align-items: center;
    }

    .setup-qr {
      width: 180px;
      aspect-ratio: 1;
      border-radius: 10px;
      background: #fff;
      padding: 0.55rem;
      border: 1px solid var(--border-color);
    }

    .setup-qr img {
      width: 100%;
      height: 100%;
      display: block;
    }

    .setup-url {
      font-family: var(--font-mono);
      font-size: 0.72rem;
      line-height: 1.5;
      color: #cbd5e1;
      word-break: break-all;
      background: rgba(0, 0, 0, 0.22);
      border: 1px solid var(--border-color);
      border-radius: 8px;
      padding: 0.65rem;
      margin-top: 0.55rem;
    }

    .setup-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.6rem;
    }

    .setup-status-item {
      border: 1px solid var(--border-color);
      background: rgba(255, 255, 255, 0.025);
      border-radius: 8px;
      padding: 0.7rem;
      min-width: 0;
    }

    .setup-status-label {
      color: var(--text-muted);
      font-size: 0.7rem;
      text-transform: uppercase;
      font-weight: 750;
      letter-spacing: 0.8px;
      margin-bottom: 0.35rem;
    }

    .setup-status-value {
      color: #e2e8f0;
      font-size: 0.82rem;
      font-weight: 650;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .setup-status-value.ok {
      color: var(--color-green);
    }

    .setup-status-value.warn {
      color: var(--color-amber);
    }

    .setup-status-value.bad {
      color: var(--color-red);
    }

    .network-toast {
      position: fixed;
      left: 50%;
      bottom: calc(88px + env(safe-area-inset-bottom));
      transform: translateX(-50%);
      background: #111827;
      border: 1px solid var(--border-color);
      color: #e2e8f0;
      box-shadow: 0 12px 30px rgba(0,0,0,0.32);
      border-radius: 999px;
      padding: 0.55rem 0.85rem;
      z-index: 1200;
      display: none;
      align-items: center;
      gap: 0.45rem;
      font-size: 0.8rem;
      font-weight: 650;
    }

    .network-toast.visible {
      display: inline-flex;
    }

    .chat-input {
      flex: 1;
      min-width: 0;
      background: transparent;
      border: none;
      outline: none;
      color: #fff;
      font-family: var(--font-ui);
      font-size: 0.95rem;
      padding: 0.4rem 0.85rem;
      text-overflow: ellipsis;
    }

    .chat-input::placeholder {
      color: var(--text-muted);
    }

    .send-btn {
      background: var(--color-indigo);
      border: none;
      color: #fff;
      width: 32px;
      height: 32px;
      border-radius: 50%;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: all 0.15s ease;
      flex-shrink: 0;
    }

    .send-btn:hover:not(:disabled) {
      background: var(--color-indigo-light);
      transform: scale(1.05);
    }
    
    .send-btn:disabled {
      background: rgba(255, 255, 255, 0.04);
      color: var(--text-muted);
      cursor: not-allowed;
    }

    .image-preview-container {
      max-width: 800px;
      margin: 0 auto 0.75rem auto;
      display: flex;
      gap: 0.75rem;
      flex-wrap: wrap;
    }

    .image-preview-card {
      position: relative;
      width: 80px;
      height: 80px;
      border-radius: 8px;
      border: 1px solid var(--border-color);
      background-size: cover;
      background-position: center;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06);
    }

    .image-preview-card .remove-btn {
      position: absolute;
      top: -6px;
      right: -6px;
      background: #ef4444;
      color: white;
      border: none;
      border-radius: 50%;
      width: 18px;
      height: 18px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 11px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.3);
      transition: background-color 0.2s;
      line-height: 1;
    }

    .image-preview-card .remove-btn:hover {
      background: #dc2626;
    }

    .attach-btn {
      background: none;
      border: none;
      color: var(--text-muted);
      cursor: pointer;
      padding: 0 4px 0 8px;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: color 0.2s, transform 0.1s;
      flex-shrink: 0;
    }

    .attach-btn:hover:not(:disabled) {
      color: var(--color-indigo-light);
      transform: scale(1.05);
    }

    .attach-btn:active:not(:disabled) {
      transform: scale(0.95);
    }

    .attach-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }

    .message-images-container {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 8px;
    }

    .message-image {
      max-width: 250px;
      max-height: 250px;
      border-radius: 6px;
      border: 1px solid var(--border-color);
      cursor: pointer;
      transition: opacity 0.2s;
    }

    .message-image:hover {
      opacity: 0.9;
    }

    /* Sidebar overlay for Mobile */
    .sidebar-overlay {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: rgba(0, 0, 0, 0.6);
      backdrop-filter: blur(2px);
      z-index: 99;
      display: none;
    }

    /* Mobile Adaptations */
    @media (max-width: 768px) {
      body {
        padding-top: env(safe-area-inset-top);
        overflow: hidden;
      }
      .main-container {
        min-width: 0;
        overflow: hidden;
      }
      .sidebar {
        position: fixed;
        left: 0;
        top: 0;
        bottom: 0;
        transform: translateX(-100%);
      }
      .sidebar.open {
        transform: translateX(0);
      }
      .sidebar-overlay.visible {
        display: block;
      }
      .menu-btn {
        display: flex;
        width: 36px;
        height: 36px;
        flex-shrink: 0;
        align-items: center;
        justify-content: center;
        border-radius: 8px;
      }
      .topbar-new-chat {
        display: flex !important;
      }
      .message-row {
        padding: 1rem 1.25rem;
      }
      .footer {
        padding: 0.75rem 1rem max(0.75rem, env(safe-area-inset-bottom));
      }
      .mac-badge {
        display: none;
      }
      .topbar {
        height: 56px;
        padding: 0 0.65rem;
        gap: 0.4rem;
        overflow: hidden;
      }
      .topbar-left {
        flex: 1 1 0;
        min-width: 0;
        gap: 0.45rem;
      }
      .topbar-title {
        max-width: 100%;
        font-size: 0.9rem;
      }
      .topbar-title .material-symbols-outlined {
        font-size: 1rem;
      }
      .topbar-right {
        flex: 0 0 auto;
        gap: 0.35rem;
        min-width: 0;
      }
      .mode-switch {
        flex-shrink: 0;
      }
      .mode-btn span:last-child {
        display: none;
      }
      .mode-btn {
        width: 36px;
        height: 32px;
        justify-content: center;
        padding: 0;
      }
      .full-access-indicator {
        width: 36px;
        height: 36px;
        min-width: 36px;
        padding: 0;
      }
      .full-access-indicator span:last-child {
        display: none;
      }
      .cli-status-badge {
        display: none;
      }
      .cli-options {
        flex-wrap: wrap;
        gap: 0.45rem;
      }
      .cli-model-input {
        flex: 1;
        min-width: 130px;
      }
      .setup-btn span:last-child {
        display: none;
      }
      .setup-btn {
        width: 36px;
        height: 36px;
        min-width: 36px;
        flex-shrink: 0;
        justify-content: center;
        padding: 0;
      }
      .topbar-new-chat {
        width: 36px;
        height: 36px;
        min-width: 36px;
        flex-shrink: 0;
        padding: 0;
      }
      .chat-placeholder {
        max-width: min(340px, calc(100vw - 2rem));
        padding: 1.25rem;
      }
      .chat-placeholder-icon {
        font-size: 2.2rem !important;
        padding: 0.8rem;
      }
      .chat-placeholder h3 {
        font-size: 1.05rem;
      }
      .setup-hero {
        grid-template-columns: 1fr;
        justify-items: center;
        text-align: center;
      }
      .setup-grid {
        grid-template-columns: 1fr;
      }
      .input-wrapper {
        min-height: 48px;
        border-radius: 24px;
      }
      .send-btn {
        width: 40px;
        height: 40px;
      }
      .attach-btn {
        min-width: 40px;
        min-height: 40px;
      }
      .cli-stop-btn,
      .cli-toggle,
      .cli-model-input {
        min-height: 40px;
      }
    }

    /* Topbar New Chat (mobile only) */
    .topbar-new-chat {
      display: none;
      align-items: center;
      justify-content: center;
      background: var(--color-indigo);
      border: none;
      color: #fff;
      width: 32px;
      height: 32px;
      border-radius: 8px;
      cursor: pointer;
      transition: all 0.15s ease;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
    }

    .topbar-new-chat:hover, .topbar-new-chat:active {
      background: var(--color-indigo-light);
      transform: scale(1.05);
    }

    /* Touch improvements */
    button, .convo-item, .project-item, .btn-blank-chat, .modal-close, .btn-new-chat {
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
    }

    /* Placeholder New Chat button */
    .placeholder-new-chat {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      margin-top: 0.5rem;
      padding: 0.65rem 1.5rem;
      border-radius: 12px;
      border: none;
      background: linear-gradient(135deg, var(--color-indigo) 0%, #7c3aed 100%);
      color: #fff;
      font-family: var(--font-ui);
      font-size: 0.9rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.2s ease;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
    }

    .placeholder-new-chat:hover, .placeholder-new-chat:active {
      transform: translateY(-2px);
      box-shadow: 0 6px 20px rgba(79, 70, 229, 0.35);
    }

    /* ===== Approval Card Styles ===== */
    .approval-card {
      background: linear-gradient(135deg, rgba(79, 70, 229, 0.08) 0%, rgba(168, 85, 247, 0.04) 100%);
      border: 1px solid rgba(79, 70, 229, 0.25);
      border-radius: 12px;
      padding: 1rem 1.15rem;
      margin-top: 0.5rem;
      position: relative;
      overflow: hidden;
      animation: approvalSlideIn 0.35s cubic-bezier(0.16, 1, 0.3, 1);
    }

    .approval-card::before {
      content: '';
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 2px;
      background: linear-gradient(90deg, var(--color-indigo), #a855f7, var(--color-indigo));
      background-size: 200% 100%;
      animation: approvalShimmer 2.5s ease-in-out infinite;
    }

    @keyframes approvalSlideIn {
      from { opacity: 0; transform: translateY(8px) scale(0.98); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }

    @keyframes approvalShimmer {
      0%, 100% { background-position: 200% 0; }
      50% { background-position: -200% 0; }
    }

    .approval-header {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.6rem;
    }

    .approval-pulse {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--color-amber);
      box-shadow: 0 0 8px var(--color-amber);
      animation: approvalPulse 1.5s ease-in-out infinite;
      flex-shrink: 0;
    }

    @keyframes approvalPulse {
      0%, 100% { opacity: 0.5; transform: scale(0.9); }
      50% { opacity: 1; transform: scale(1.15); }
    }

    .approval-label {
      font-size: 0.7rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 1.2px;
      color: var(--color-amber);
    }

    .approval-title {
      font-size: 0.9rem;
      font-weight: 600;
      color: #e2e8f0;
      margin-bottom: 0.35rem;
      display: flex;
      align-items: center;
      gap: 0.45rem;
    }

    .approval-title .material-symbols-outlined {
      font-size: 1.1rem;
      color: var(--color-indigo-light);
    }

    .approval-desc {
      font-size: 0.8rem;
      color: #94a3b8;
      font-family: var(--font-mono);
      line-height: 1.5;
      margin-bottom: 0.85rem;
      white-space: pre-wrap;
      word-break: break-all;
      background: rgba(0, 0, 0, 0.2);
      padding: 0.5rem 0.65rem;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.03);
      max-height: 200px;
      overflow-y: auto;
    }

    .approval-buttons {
      display: flex;
      gap: 0.6rem;
    }

    .approval-btn {
      flex: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.4rem;
      padding: 0.6rem 1rem;
      border-radius: 8px;
      border: none;
      font-family: var(--font-ui);
      font-size: 0.85rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.2s ease;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
    }

    .approval-btn .material-symbols-outlined {
      font-size: 1.05rem;
    }

    .approval-btn-approve {
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.2) 0%, rgba(16, 185, 129, 0.1) 100%);
      color: var(--color-green);
      border: 1px solid rgba(16, 185, 129, 0.3);
    }

    .approval-btn-approve:hover {
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.35) 0%, rgba(16, 185, 129, 0.2) 100%);
      border-color: rgba(16, 185, 129, 0.5);
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(16, 185, 129, 0.15);
    }

    .approval-btn-approve:active {
      transform: translateY(0);
    }

    .approval-btn-reject {
      background: linear-gradient(135deg, rgba(239, 68, 68, 0.12) 0%, rgba(239, 68, 68, 0.06) 100%);
      color: var(--color-red);
      border: 1px solid rgba(239, 68, 68, 0.2);
    }

    .approval-btn-reject:hover {
      background: linear-gradient(135deg, rgba(239, 68, 68, 0.25) 0%, rgba(239, 68, 68, 0.12) 100%);
      border-color: rgba(239, 68, 68, 0.4);
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(239, 68, 68, 0.12);
    }

    .approval-btn-reject:active {
      transform: translateY(0);
    }

    .approval-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
      transform: none !important;
      box-shadow: none !important;
    }

    .approval-resolved {
      border-color: rgba(16, 185, 129, 0.2);
      background: rgba(16, 185, 129, 0.03);
    }

    .approval-resolved::before {
      display: none;
    }

    .approval-resolved .approval-pulse {
      background: var(--color-green);
      box-shadow: 0 0 6px var(--color-green);
      animation: none;
    }

    .approval-resolved .approval-label {
      color: var(--color-green);
    }

    .approval-rejected {
      border-color: rgba(239, 68, 68, 0.2);
      background: rgba(239, 68, 68, 0.03);
    }

    .approval-rejected::before {
      display: none;
    }

    .approval-rejected .approval-pulse {
      background: var(--color-red);
      box-shadow: 0 0 6px var(--color-red);
      animation: none;
    }

    .approval-rejected .approval-label {
      color: var(--color-red);
    }

    @media (max-width: 768px) {
      .approval-card {
        padding: 0.85rem 1rem;
      }
      .approval-desc {
        font-size: 0.75rem;
        max-height: 150px;
      }
      .approval-btn {
        padding: 0.55rem 0.75rem;
        font-size: 0.8rem;
      }
    }

    /* ===== Gemini-inspired app shell ===== */
    :root {
      --bg-primary: #f3f6fb;
      --bg-chat-canvas: #f8fbff;
      --bg-sidebar: #eef4fb;
      --bg-card: #ffffff;
      --border-color: #dbe5f1;
      --text-primary: #1f2937;
      --text-muted: #697586;
      --color-indigo: #1a73e8;
      --color-indigo-light: #4f8df7;
      --color-green: #0f9d58;
      --color-amber: #f29900;
      --color-red: #d93025;
      --gemini-blue: #1a73e8;
      --gemini-cyan: #24c6dc;
      --gemini-violet: #8b5cf6;
      --surface-raised: rgba(255, 255, 255, 0.86);
      --surface-hover: rgba(232, 240, 254, 0.84);
      --soft-shadow: 0 18px 55px rgba(60, 64, 67, 0.12);
      --ring-shadow: 0 0 0 3px rgba(26, 115, 232, 0.14);
    }

    body {
      background:
        radial-gradient(circle at 76% 12%, rgba(36, 198, 220, 0.12), transparent 28%),
        radial-gradient(circle at 36% 34%, rgba(139, 92, 246, 0.10), transparent 30%),
        var(--bg-primary);
      color: var(--text-primary);
    }

    ::-webkit-scrollbar-thumb {
      background: #c7d2e2;
    }

    .sidebar {
      width: 292px;
      background: linear-gradient(180deg, rgba(238, 244, 251, 0.98), rgba(244, 248, 252, 0.94));
      border-right: 1px solid rgba(209, 222, 237, 0.85);
      box-shadow: 8px 0 30px rgba(76, 90, 110, 0.05);
    }

    .sidebar-header {
      padding: 1.15rem 1.05rem 0.85rem;
      border-bottom: none;
    }

    .sidebar-title {
      color: #253044;
      font-size: 1.02rem;
      font-weight: 700;
      letter-spacing: 0;
    }

    .brand-logo {
      width: 28px;
      height: 28px;
      filter: drop-shadow(0 4px 10px rgba(26, 115, 232, 0.18));
    }

    .badge-status {
      background: rgba(255, 255, 255, 0.72);
      border-color: rgba(210, 222, 235, 0.92);
      color: #5f6f84;
      box-shadow: 0 1px 2px rgba(60, 64, 67, 0.04);
    }

    .btn-new-chat {
      min-height: 46px;
      border: 1px solid transparent;
      border-radius: 999px;
      background: #ffffff;
      color: #263246;
      box-shadow: 0 6px 20px rgba(60, 64, 67, 0.08);
      justify-content: flex-start;
      padding: 0.75rem 1rem;
    }

    .btn-new-chat:hover {
      background: var(--surface-hover);
      border-color: rgba(26, 115, 232, 0.14);
      color: #172033;
      transform: translateY(-1px);
      box-shadow: 0 9px 26px rgba(60, 64, 67, 0.12);
    }

    .btn-new-chat .material-symbols-outlined {
      color: var(--gemini-blue);
    }

    .sidebar-scroll {
      padding: 0.4rem 0.75rem 1rem;
    }

    .section-label {
      color: #78879a;
      letter-spacing: 0.04em;
      text-transform: none;
      font-size: 0.76rem;
      font-weight: 650;
      margin: 0.55rem 0.55rem 0.7rem;
    }

    .btn-refresh {
      color: #5f7fb8;
      border-radius: 999px;
      padding: 0.2rem;
    }

    .btn-refresh:hover {
      background: rgba(26, 115, 232, 0.08);
    }

    .convo-item {
      border-left: none;
      border-radius: 999px;
      color: #56657a;
      padding: 0.72rem 0.82rem;
      margin-bottom: 0.22rem;
    }

    .convo-item:hover {
      background: rgba(255, 255, 255, 0.70);
      color: #1f2937;
    }

    .convo-item.selected {
      background: #dfeaff;
      color: #1f2937;
      border-left-color: transparent;
      border-radius: 999px;
    }

    .convo-icon,
    .convo-item.selected .convo-icon {
      color: var(--gemini-blue);
    }

    .convo-meta,
    .project-item-path,
    .modal-section-label {
      color: #7c8ca1;
    }

    .main-container {
      background:
        linear-gradient(180deg, rgba(248, 251, 255, 0.96), rgba(243, 246, 251, 0.98)),
        var(--bg-chat-canvas);
    }

    .topbar {
      height: 64px;
      background: rgba(248, 251, 255, 0.78);
      border-bottom: 1px solid rgba(219, 229, 241, 0.72);
      backdrop-filter: blur(18px);
      padding: 0 1.35rem;
    }

    .topbar-title {
      color: #2f3b4f;
      font-weight: 650;
    }

    .menu-btn {
      color: #3d4c63;
      border-radius: 999px;
    }

    .menu-btn:hover {
      background: rgba(26, 115, 232, 0.08);
    }

    .topbar-right {
      gap: 0.65rem;
    }

    .mode-switch {
      background: #e8f0fe;
      border: 1px solid rgba(196, 212, 233, 0.92);
      border-radius: 999px;
      padding: 3px;
      box-shadow: inset 0 1px 2px rgba(60, 64, 67, 0.04);
    }

    .mode-btn {
      color: #5f6f84;
      border-radius: 999px;
      padding: 0.42rem 0.72rem;
      font-weight: 650;
    }

    .mode-btn.active {
      background: #ffffff;
      color: #1a73e8;
      box-shadow: 0 3px 10px rgba(60, 64, 67, 0.10);
    }

    .cli-status-badge,
    .quota-badge,
    .mac-badge,
    .setup-btn,
    .model-select {
      border-radius: 999px;
      background-color: rgba(255, 255, 255, 0.76);
      border-color: rgba(210, 222, 235, 0.92);
      color: #536174;
      box-shadow: 0 1px 2px rgba(60, 64, 67, 0.04);
    }

    .cli-status-badge {
      color: #b3261e;
      background: #fce8e6;
      border-color: #fad2cf;
    }

    .cli-status-badge.active {
      color: #137333;
      background: #e6f4ea;
      border-color: #ceead6;
    }

    .setup-btn:hover,
    .model-select:hover {
      background-color: #ffffff;
      border-color: rgba(26, 115, 232, 0.26);
      color: #1f2937;
      box-shadow: 0 4px 14px rgba(60, 64, 67, 0.10);
    }

    .model-select {
      color: #3b4758;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%235f6f84'%3E%3Cpath d='M7 10l5 5 5-5z'/%3E%3C/svg%3E");
    }

    .model-select:focus,
    .chat-input:focus,
    .cli-model-input:focus {
      box-shadow: var(--ring-shadow);
    }

    .connection-banner {
      background: #fce8e6;
      border-bottom-color: #fad2cf;
      color: #b3261e;
    }

    .connection-banner-btn {
      background: #b3261e;
      border-radius: 999px;
    }

    .chat-container {
      background: transparent;
      padding: 0 0.8rem;
    }

    .chat-placeholder {
      max-width: 760px;
      gap: 1rem;
      padding: 3rem 2rem 2rem;
    }

    .chat-placeholder-icon {
      color: #ffffff;
      background: linear-gradient(135deg, var(--gemini-blue), var(--gemini-cyan) 48%, var(--gemini-violet));
      padding: 0.82rem;
      box-shadow: 0 18px 42px rgba(26, 115, 232, 0.18);
    }

    .chat-placeholder h3 {
      font-size: clamp(2.4rem, 6vw, 4.9rem);
      line-height: 1.02;
      letter-spacing: 0;
      font-weight: 760;
      background: linear-gradient(90deg, #1a73e8 0%, #24a9d8 45%, #8b5cf6 76%, #d96570 100%);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
      margin-top: 0.25rem;
    }

    .chat-placeholder p {
      color: #5f6f84;
      font-size: clamp(1.02rem, 2vw, 1.35rem);
      line-height: 1.45;
    }

    .placeholder-new-chat {
      background: #e8f0fe;
      color: #1a73e8;
      border: 1px solid rgba(26, 115, 232, 0.10);
      border-radius: 999px;
      box-shadow: none;
    }

    .placeholder-new-chat:hover,
    .placeholder-new-chat:active {
      background: #dfeaff;
      color: #1557b0;
      box-shadow: 0 7px 20px rgba(26, 115, 232, 0.14);
    }

    .message-row {
      max-width: 920px;
      width: calc(100% - 1rem);
      margin: 0.75rem auto 0;
      padding: 0.75rem 0.25rem;
      border-bottom: none;
      background: transparent;
    }

    .message-row.user {
      justify-content: flex-end;
    }

    .message-row.user .message-avatar-col {
      order: 2;
      margin-right: 0;
      margin-left: 12px;
    }

    .message-row.user .message-content-col {
      align-items: flex-end;
      display: flex;
      flex-direction: column;
    }

    .message-row.user .message-bubble {
      background: #e8f0fe;
      color: #1f2937;
      border-radius: 22px 22px 6px 22px;
      padding: 0.82rem 1rem;
    }

    .message-row.agent .message-bubble,
    .message-row.system .message-bubble {
      color: #263246;
    }

    .message-bubble {
      color: #263246;
      font-size: 0.96rem;
      line-height: 1.62;
    }

    .message-sender-name {
      color: #536174;
      font-weight: 650;
    }

    .avatar.user {
      background: #dfeaff;
      color: #1a73e8;
      border-color: rgba(26, 115, 232, 0.10);
    }

    .avatar.agent {
      background: linear-gradient(135deg, var(--gemini-blue), var(--gemini-cyan), var(--gemini-violet));
      box-shadow: 0 8px 18px rgba(26, 115, 232, 0.16);
    }

    .avatar.tool,
    .avatar.system {
      background: #f7f9fc;
      color: #5f6f84;
      border-color: #dbe5f1;
    }

    .tool-accordion,
    .thinking-details,
    .cli-output,
    .approval-card {
      background: #ffffff;
      border-color: #dbe5f1;
      color: #263246;
      box-shadow: 0 3px 14px rgba(60, 64, 67, 0.06);
    }

    .tool-accordion summary:hover {
      background: #f5f8fc;
    }

    .tool-accordion-title,
    .message-bubble h1,
    .message-bubble h2,
    .message-bubble h3,
    .approval-title,
    .project-item-name {
      color: #263246;
    }

    .tool-accordion-body,
    .message-bubble pre,
    .thinking-content {
      background: #f6f8fb !important;
      border-color: #dbe5f1;
      color: #39465a;
    }

    .message-bubble code {
      background: #eef4fb;
      color: #253044;
    }

    .message-bubble th {
      background-color: #eef4fb;
      color: #263246;
    }

    .message-bubble th,
    .message-bubble td {
      border-color: #dbe5f1;
    }

    .message-row.error {
      background: transparent;
    }

    .message-row.error .message-bubble {
      background: #fce8e6;
      color: #b3261e;
      border-radius: 18px;
      padding: 0.8rem 1rem;
    }

    .footer {
      background: linear-gradient(180deg, rgba(248, 251, 255, 0), rgba(248, 251, 255, 0.94) 28%, rgba(248, 251, 255, 0.98));
      border-top: none;
      padding: 0.85rem 1.5rem;
      padding-bottom: max(1rem, env(safe-area-inset-bottom));
    }

    .input-wrapper {
      max-width: 860px;
      min-height: 60px;
      border-radius: 30px;
      background: #ffffff;
      border: 1px solid rgba(210, 222, 235, 0.92);
      padding: 0.4rem 0.55rem;
      gap: 0.55rem;
      box-shadow: var(--soft-shadow);
    }

    .chat-input {
      color: #263246;
      font-size: 1rem;
    }

    .chat-input::placeholder {
      color: #7c8ca1;
    }

    .attach-btn {
      color: #68778c;
      width: 42px;
      height: 42px;
      padding: 0;
      border-radius: 999px;
    }

    .attach-btn:hover:not(:disabled) {
      color: var(--gemini-blue);
      background: #e8f0fe;
    }

    .send-btn {
      width: 44px;
      height: 44px;
      background: linear-gradient(135deg, var(--gemini-blue), var(--gemini-cyan));
      box-shadow: 0 8px 18px rgba(26, 115, 232, 0.22);
    }

    .send-btn:hover:not(:disabled) {
      background: linear-gradient(135deg, #1557b0, var(--gemini-blue));
    }

    .send-btn:disabled {
      background: #eef3f8;
      color: #9aa8ba;
      box-shadow: none;
    }

    .cli-options {
      max-width: 860px;
      color: #5f6f84;
      background: rgba(255, 255, 255, 0.72);
      border: 1px solid rgba(210, 222, 235, 0.78);
      border-radius: 999px;
      width: fit-content;
      padding: 0.35rem 0.45rem;
      box-shadow: 0 4px 16px rgba(60, 64, 67, 0.06);
    }

    .cli-model-input {
      background: #f6f9fd;
      border-color: #dbe5f1;
      color: #263246;
      border-radius: 999px;
      font-family: var(--font-ui);
    }

    .cli-toggle {
      padding: 0 0.45rem;
    }

    .cli-stop-btn {
      color: #b3261e;
      background: #fce8e6;
      border-color: #fad2cf;
      border-radius: 999px;
    }

    .modal-overlay {
      background: rgba(235, 241, 250, 0.66);
      backdrop-filter: blur(10px);
    }

    .modal-card {
      background: rgba(255, 255, 255, 0.94);
      border-color: rgba(210, 222, 235, 0.9);
      border-radius: 28px;
      box-shadow: 0 28px 80px rgba(60, 64, 67, 0.22);
    }

    .modal-header,
    .modal-footer {
      border-color: #e3ebf5;
    }

    .modal-header h2 {
      color: #263246;
    }

    .modal-close,
    .modal-btn-secondary {
      color: #5f6f84;
    }

    .modal-close:hover,
    .modal-btn-secondary:hover {
      background: #eef4fb;
      color: #263246;
    }

    .modal-btn {
      border-radius: 999px;
    }

    .project-item,
    .btn-blank-chat,
    .setup-status-item {
      border-radius: 18px;
    }

    .project-item:hover,
    .btn-blank-chat:hover {
      background: #f3f7fd;
      color: #263246;
      border-color: #dbe5f1;
    }

    .setup-card {
      max-width: 590px;
    }

    .setup-url,
    .approval-desc {
      background: #f6f8fb;
      border-color: #dbe5f1;
      color: #39465a;
    }

    .setup-status-item {
      background: #f8fbff;
      border-color: #dbe5f1;
    }

    .setup-status-value {
      color: #263246;
    }

    .setup-status-value.ok {
      color: #137333;
    }

    .setup-status-value.warn {
      color: #b06000;
    }

    .setup-status-value.bad {
      color: #b3261e;
    }

    .network-toast {
      background: #263246;
      border-color: #263246;
      color: #ffffff;
      box-shadow: 0 14px 34px rgba(60, 64, 67, 0.20);
    }

    .topbar-new-chat {
      background: #e8f0fe;
      color: #1a73e8;
      border-radius: 999px;
    }

    .topbar-new-chat:hover,
    .topbar-new-chat:active {
      background: #dfeaff;
      color: #1557b0;
    }

    @media (max-width: 768px) {
      .sidebar {
        width: min(86vw, 320px);
      }

      .topbar {
        height: 58px;
        padding: 0 0.7rem;
        background: rgba(248, 251, 255, 0.88);
      }

      .topbar-title {
        font-size: 0.88rem;
      }

      .mode-switch {
        padding: 2px;
      }

      .mode-btn {
        width: 34px;
        height: 32px;
      }

      .setup-btn,
      .topbar-new-chat,
      .menu-btn {
        width: 36px;
        height: 36px;
        border-radius: 999px;
      }

      .chat-container {
        padding: 0;
      }

      .chat-placeholder {
        padding: 2rem 1.1rem 1.25rem;
        gap: 0.75rem;
      }

      .chat-placeholder h3 {
        font-size: clamp(2.15rem, 14vw, 3.9rem);
      }

      .chat-placeholder p {
        font-size: 1rem;
      }

      .placeholder-new-chat {
        margin-top: 0.2rem;
      }

      .footer {
        padding: 0.65rem 0.8rem max(0.8rem, env(safe-area-inset-bottom));
      }

      .input-wrapper {
        min-height: 56px;
        border-radius: 28px;
        padding: 0.32rem 0.42rem;
      }

      .attach-btn,
      .send-btn {
        width: 42px;
        height: 42px;
      }

      .cli-options {
        border-radius: 24px;
        width: 100%;
        justify-content: space-between;
        padding: 0.35rem;
      }

      .message-row {
        width: 100%;
        padding: 0.75rem 1rem;
      }
    }

    /* ===== Dark Gemini-style mobile shell ===== */
    :root {
      --bg-primary: #000000;
      --bg-chat-canvas: #000000;
      --bg-sidebar: #000000;
      --bg-card: #1f1f1f;
      --border-color: #2a2a2a;
      --text-primary: #f1f3f4;
      --text-muted: #9aa0a6;
      --color-indigo: #1a73e8;
      --color-indigo-light: #8ab4f8;
      --color-green: #81c995;
      --color-amber: #fdd663;
      --color-red: #f28b82;
      --gemini-blue: #8ab4f8;
      --gemini-cyan: #78d9ec;
      --gemini-violet: #c58af9;
      --surface-raised: #1f1f1f;
      --surface-hover: #2b2b2b;
      --soft-shadow: 0 10px 34px rgba(0, 0, 0, 0.42);
      --ring-shadow: 0 0 0 2px rgba(138, 180, 248, 0.28);
    }

    body {
      background: #000000;
      color: var(--text-primary);
    }

    .main-container {
      background: linear-gradient(180deg, #000000 0%, #000000 70%, #07133a 100%);
    }

    .sidebar {
      width: 320px;
      background: #000000;
      border-right: 1px solid #171717;
      box-shadow: none;
    }

    .sidebar-header {
      padding: 1.25rem 1.5rem 0.8rem;
      border-bottom: none;
    }

    .sidebar-title {
      color: #f1f3f4;
      font-size: 1.4rem;
      font-weight: 500;
      gap: 0;
    }

    .brand-logo {
      display: none;
    }

    .badge-status {
      margin-top: 0.45rem;
      background: #151515;
      border-color: #2a2a2a;
      color: #c4c7c5;
      box-shadow: none;
    }

    .btn-new-chat {
      min-height: 48px;
      border: none;
      border-radius: 999px;
      background: #1b1b1b;
      color: #f1f3f4;
      box-shadow: none;
      font-size: 1rem;
      font-weight: 400;
      padding: 0.78rem 1rem;
    }

    .btn-new-chat:hover {
      background: #2a2a2a;
      border-color: transparent;
      color: #ffffff;
      transform: none;
      box-shadow: none;
    }

    .btn-new-chat .material-symbols-outlined,
    .sidebar-action .material-symbols-outlined {
      color: #f1f3f4;
      font-size: 1.45rem;
    }

    .sidebar-actions {
      display: flex;
      flex-direction: column;
      gap: 0.15rem;
      padding: 0.15rem 1.2rem 0.7rem;
    }

    .sidebar-action {
      width: 100%;
      min-height: 44px;
      border: 0;
      border-radius: 999px;
      background: transparent;
      color: #f1f3f4;
      display: flex;
      align-items: center;
      gap: 1.05rem;
      padding: 0 0.65rem;
      font-family: var(--font-ui);
      font-size: 1rem;
      font-weight: 400;
      cursor: pointer;
      text-align: left;
    }

    .sidebar-action:hover {
      background: #1b1b1b;
    }

    .full-access-toggle.enabled {
      background: rgba(138, 180, 248, 0.14);
      color: #e8f0fe;
    }

    .full-access-toggle.enabled .material-symbols-outlined {
      color: #8ab4f8;
    }

    .full-access-state {
      margin-left: auto;
      border-radius: 999px;
      background: #242424;
      color: #9aa0a6;
      padding: 0.12rem 0.48rem;
      font-size: 0.72rem;
      font-weight: 600;
      line-height: 1.3;
    }

    .full-access-toggle.enabled .full-access-state {
      background: #8ab4f8;
      color: #071326;
    }

    .sidebar-scroll {
      padding: 0.4rem 1.2rem 1rem;
    }

    .section-label {
      color: #9aa0a6;
      text-transform: none;
      letter-spacing: 0;
      font-size: 0.98rem;
      font-weight: 400;
      margin: 0.9rem 0.35rem 0.65rem;
    }

    .btn-refresh {
      color: #c4c7c5;
      width: 32px;
      height: 32px;
      align-items: center;
      justify-content: center;
      border-radius: 999px;
    }

    .btn-refresh:hover {
      background: #1f1f1f;
    }

    .convo-item {
      border-left: none;
      border-radius: 999px;
      color: #e3e3e3;
      padding: 0.68rem 0.65rem;
      margin-bottom: 0.08rem;
    }

    .convo-item:hover,
    .convo-item.selected {
      background: #1b1b1b;
      color: #ffffff;
      border-left-color: transparent;
      border-radius: 999px;
      font-weight: 400;
    }

    .convo-icon,
    .convo-item.selected .convo-icon {
      color: #c4c7c5;
    }

    .convo-name {
      font-size: 0.98rem;
    }

    .convo-meta {
      display: none;
    }

    .sidebar-footer {
      display: flex;
      align-items: center;
      gap: 0.8rem;
      padding: 0.85rem 1.45rem calc(0.85rem + env(safe-area-inset-bottom));
      border-top: 1px solid #171717;
    }

    .profile-avatar {
      width: 42px;
      height: 42px;
      border-radius: 50%;
      background: linear-gradient(135deg, #1a73e8, #78d9ec, #c58af9);
      color: #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 700;
      border: 2px solid #1f1f1f;
      flex: 0 0 auto;
    }

    .profile-copy {
      min-width: 0;
      flex: 1;
      color: #f1f3f4;
      font-size: 0.94rem;
      line-height: 1.25;
    }

    .profile-copy span {
      display: block;
      color: #9aa0a6;
      font-size: 0.82rem;
      margin-top: 0.1rem;
    }

    .profile-settings {
      border: 0;
      background: transparent;
      color: #c4c7c5;
      width: 38px;
      height: 38px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }

    .profile-settings:hover {
      background: #1f1f1f;
      color: #ffffff;
    }

    .topbar {
      height: 72px;
      background: #000000;
      border-bottom: none;
      backdrop-filter: none;
      padding: 0 1.45rem;
    }

    .topbar-left {
      gap: 0.7rem;
      flex: 1 1 auto;
    }

    .menu-btn {
      color: #f1f3f4;
      width: 42px;
      height: 42px;
      border-radius: 50%;
      display: flex;
    }

    .menu-btn:hover {
      background: #1f1f1f;
    }

    .model-picker-shell {
      min-width: 0;
      display: inline-flex;
      align-items: center;
      gap: 0.55rem;
      flex-wrap: wrap;
    }

    .model-select {
      max-width: min(260px, 42vw);
      min-width: 0;
      border: 0;
      border-radius: 0;
      background-color: transparent;
      color: #f1f3f4;
      box-shadow: none;
      font-size: 1.12rem;
      font-weight: 400;
      padding: 0.25rem 1.35rem 0.25rem 0;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='%23c4c7c5'%3E%3Cpath d='M7 10l5 5 5-5z'/%3E%3C/svg%3E");
      background-position: right 0.05rem center;
    }

    .model-select:hover,
    .model-select:focus {
      background-color: transparent;
      border-color: transparent;
      color: #ffffff;
      box-shadow: none;
    }

    .quota-badge {
      min-height: 28px;
      border-radius: 999px;
      background: #151515;
      border-color: #2a2a2a;
      color: #c4c7c5;
      box-shadow: none;
      font-size: 0.75rem;
      font-weight: 500;
      padding: 0.35rem 0.62rem;
      gap: 0.38rem;
    }

    .quota-dot {
      width: 7px;
      height: 7px;
      background-color: #81c995;
      box-shadow: 0 0 8px rgba(129, 201, 149, 0.8);
    }

    .quota-dot.warning {
      background-color: #fdd663;
      box-shadow: 0 0 8px rgba(253, 214, 99, 0.8);
    }

    .quota-dot.danger {
      background-color: #f28b82;
      box-shadow: 0 0 8px rgba(242, 139, 130, 0.8);
    }

    .quota-dot.muted {
      background-color: #80868b;
      box-shadow: none;
    }

    .topbar-title {
      display: none;
    }

    .topbar-right {
      gap: 0.45rem;
    }

    .mode-switch {
      background: #151515;
      border-color: #2a2a2a;
      border-radius: 999px;
      padding: 3px;
      box-shadow: none;
    }

    .mode-btn {
      color: #9aa0a6;
      border-radius: 999px;
      padding: 0.42rem 0.72rem;
      font-weight: 500;
    }

    .mode-btn.active {
      background: #2b2b2b;
      color: #f1f3f4;
      box-shadow: none;
    }

    .cli-status-badge,
    .mac-badge {
      display: none;
    }

    .setup-btn,
    .topbar-new-chat {
      width: 42px;
      height: 42px;
      min-width: 42px;
      border-radius: 50%;
      background: transparent;
      border: 0;
      color: #f1f3f4;
      box-shadow: none;
      padding: 0;
      justify-content: center;
    }

    .setup-btn span:last-child {
      display: none;
    }

    .setup-btn:hover,
    .topbar-new-chat:hover,
    .topbar-new-chat:active {
      background: #1f1f1f;
      color: #ffffff;
      transform: none;
      box-shadow: none;
    }

    .topbar-new-chat {
      display: inline-flex;
    }

    .connection-banner {
      background: #210f0d;
      border-bottom: 1px solid #5f2620;
      color: #f28b82;
    }

    .connection-banner-btn {
      background: #f28b82;
      color: #202124;
      border-radius: 999px;
    }

    .chat-container {
      background: transparent;
      padding: 0 0.6rem;
    }

    .chat-placeholder {
      max-width: 720px;
      gap: 0.55rem;
      padding: 4rem 1.5rem 1.5rem;
    }

    .chat-placeholder-icon {
      font-size: 3rem !important;
      padding: 0;
      background: linear-gradient(135deg, #8ab4f8 0%, #78d9ec 38%, #c58af9 72%, #f28b82 100%);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
      box-shadow: none;
    }

    .chat-placeholder h3 {
      color: #e8eaed;
      background: none;
      -webkit-background-clip: initial;
      background-clip: initial;
      font-size: clamp(2rem, 6vw, 3.4rem);
      line-height: 1.12;
      font-weight: 400;
      letter-spacing: 0;
      margin-top: 0.15rem;
    }

    .chat-placeholder p {
      display: none;
    }

    .placeholder-new-chat {
      margin-top: 0.4rem;
      background: #1b1b1b;
      color: #f1f3f4;
      border: 1px solid #2a2a2a;
      box-shadow: none;
      border-radius: 999px;
    }

    .placeholder-new-chat:hover,
    .placeholder-new-chat:active {
      background: #2a2a2a;
      color: #ffffff;
      box-shadow: none;
      transform: none;
    }

    .message-row {
      max-width: 860px;
      width: calc(100% - 1rem);
      margin: 0.45rem auto 0;
      padding: 0.65rem 0;
      border-bottom: none;
      background: transparent;
    }

    .message-row.user {
      background: transparent;
      justify-content: flex-end;
    }

    .message-row.user .message-bubble {
      background: #1f1f1f;
      color: #f1f3f4;
      border-radius: 24px 24px 8px 24px;
      padding: 0.82rem 1rem;
    }

    .message-row.agent .message-bubble,
    .message-row.system .message-bubble,
    .message-bubble {
      color: #e3e3e3;
    }

    .message-sender-name {
      color: #c4c7c5;
      font-weight: 500;
    }

    .avatar.user {
      background: #1f1f1f;
      color: #e8eaed;
      border-color: #2a2a2a;
    }

    .avatar.agent {
      background: transparent;
      border-color: transparent;
      box-shadow: none;
    }

    .avatar.agent .avatar-logo {
      filter: drop-shadow(0 2px 8px rgba(26, 115, 232, 0.26));
    }

    .avatar.cli-avatar {
      background: #151515;
      color: #c4c7c5;
      border-color: #2a2a2a;
    }

    .avatar.tool,
    .avatar.system {
      background: #151515;
      color: #c4c7c5;
      border-color: #2a2a2a;
    }

    .tool-accordion,
    .thinking-details,
    .cli-output,
    .approval-card {
      background: #151515;
      border-color: #2a2a2a;
      color: #e3e3e3;
      box-shadow: none;
    }

    .tool-accordion summary:hover {
      background: #1f1f1f;
    }

    .tool-accordion-title,
    .message-bubble h1,
    .message-bubble h2,
    .message-bubble h3,
    .approval-title,
    .project-item-name {
      color: #f1f3f4;
    }

    .tool-accordion-body,
    .message-bubble pre,
    .thinking-content {
      background: #0b0b0b !important;
      border-color: #2a2a2a;
      color: #d7dadd;
    }

    .message-bubble code {
      background: #1f1f1f;
      color: #f1f3f4;
    }

    .message-bubble th {
      background-color: #1f1f1f;
      color: #f1f3f4;
    }

    .message-bubble th,
    .message-bubble td {
      border-color: #2a2a2a;
    }

    .message-row.error .message-bubble {
      background: #210f0d;
      color: #f28b82;
    }

    .footer {
      background: linear-gradient(180deg, rgba(0, 0, 0, 0), rgba(0, 0, 0, 0.88) 24%, #06133a 100%);
      border-top: none;
      padding: 0.9rem 1.5rem;
      padding-bottom: max(1rem, env(safe-area-inset-bottom));
    }

    .input-wrapper {
      max-width: 860px;
      min-height: 60px;
      border-radius: 999px;
      background: #1f1f1f;
      border: 1px solid #2a2a2a;
      padding: 0.38rem 0.45rem;
      gap: 0.45rem;
      box-shadow: none;
    }

    .chat-input {
      color: #f1f3f4;
      font-size: 1rem;
    }

    .chat-input::placeholder {
      color: #9aa0a6;
    }

    .attach-btn {
      color: #f1f3f4;
      width: 44px;
      height: 44px;
      padding: 0;
      border-radius: 50%;
    }

    .attach-btn:hover:not(:disabled) {
      color: #ffffff;
      background: #2b2b2b;
    }

    .send-btn {
      width: 46px;
      height: 46px;
      background: #123c9c;
      color: #ffffff;
      box-shadow: none;
    }

    .send-btn:hover:not(:disabled) {
      background: #185abc;
    }

    .send-btn:disabled {
      background: #2a2a2a;
      color: #80868b;
      box-shadow: none;
    }

    .image-preview-card,
    .message-image {
      border-color: #2a2a2a;
      border-radius: 14px;
    }

    .cli-options {
      max-width: 860px;
      width: fit-content;
      background: #151515;
      border: 1px solid #2a2a2a;
      color: #c4c7c5;
      border-radius: 999px;
      box-shadow: none;
    }

    .cli-model-input {
      background: #1f1f1f;
      border-color: #2a2a2a;
      color: #f1f3f4;
      border-radius: 999px;
      font-family: var(--font-ui);
    }

    .cli-stop-btn {
      color: #f28b82;
      background: #210f0d;
      border-color: #5f2620;
      border-radius: 999px;
    }

    .modal-overlay {
      background: rgba(0, 0, 0, 0.72);
      backdrop-filter: blur(8px);
    }

    .modal-card {
      background: #1f1f1f;
      border-color: #2a2a2a;
      border-radius: 28px;
      box-shadow: 0 28px 80px rgba(0, 0, 0, 0.58);
    }

    .modal-header,
    .modal-body,
    .modal-footer {
      background: #1f1f1f;
    }

    .modal-header,
    .modal-footer {
      border-color: #2a2a2a;
    }

    .modal-header h2,
    .modal-close:hover,
    .modal-btn-secondary:hover,
    .setup-status-value {
      color: #f1f3f4;
    }

    .modal-close,
    .modal-btn-secondary,
    .project-item,
    .btn-blank-chat {
      color: #c4c7c5;
    }

    .modal-close:hover,
    .modal-btn-secondary:hover,
    .project-item:hover,
    .btn-blank-chat:hover {
      background: #2a2a2a;
      border-color: #333333;
    }

    .setup-url,
    .approval-desc,
    .setup-status-item {
      background: #151515;
      border-color: #2a2a2a;
      color: #e3e3e3;
    }

    .setup-status-label,
    .project-item-path,
    .modal-section-label {
      color: #9aa0a6;
    }

    .setup-status-value.ok {
      color: #81c995;
    }

    .setup-status-value.warn {
      color: #fdd663;
    }

    .setup-status-value.bad {
      color: #f28b82;
    }

    .network-toast {
      background: #1f1f1f;
      border-color: #2a2a2a;
      color: #f1f3f4;
      box-shadow: var(--soft-shadow);
    }

    .sidebar-overlay {
      background: rgba(0, 0, 0, 0.62);
      backdrop-filter: none;
    }

    @media (max-width: 768px) {
      body {
        background: #000000;
      }

      .sidebar {
        width: min(82vw, 330px);
      }

      .topbar {
        height: 74px;
        padding: 0 1rem;
        background: #000000;
      }

      .topbar-left {
        gap: 0.55rem;
        min-width: 0;
      }

      .model-picker-shell {
        flex: 1 1 auto;
        gap: 0.35rem;
      }

      .model-select {
        max-width: min(48vw, 210px);
        font-size: 1.08rem;
      }

      .quota-badge {
        font-size: 0.68rem;
        padding: 0.28rem 0.48rem;
      }

      .mode-switch {
        display: none;
      }

      .setup-btn,
      .topbar-new-chat,
      .menu-btn {
        width: 42px;
        height: 42px;
      }

      .setup-btn {
        display: none;
      }

      .chat-container {
        padding: 0;
      }

      .chat-placeholder {
        margin: auto auto 28vh;
        padding: 1rem 1.2rem;
      }

      .chat-placeholder h3 {
        font-size: clamp(1.9rem, 7vw, 2.65rem);
      }

      .chat-placeholder p,
      .placeholder-new-chat {
        display: none;
      }

      .footer {
        padding: 0.75rem 1rem max(0.85rem, env(safe-area-inset-bottom));
      }

      .input-wrapper {
        min-height: 58px;
        border-radius: 999px;
      }

      .attach-btn,
      .send-btn {
        width: 44px;
        height: 44px;
      }

      .chat-input {
        font-size: 1rem;
        padding: 0.4rem 0.35rem;
      }

      .message-row {
        width: 100%;
        padding: 0.7rem 1rem;
      }

      .message-avatar-col {
        width: 34px;
        margin-right: 10px;
      }

      .avatar {
        width: 30px;
        height: 30px;
      }

      .cli-options {
        width: 100%;
        border-radius: 24px;
      }
    }
  </style>
</head>
<body>

  <!-- Sidebar Panel -->
  <div class="sidebar" id="sidebar">
    <div class="sidebar-header">
      <div class="sidebar-title">
        <svg class="brand-logo" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 2L2 7L12 12L22 7L12 2Z" stroke="url(#logoGrad)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M2 17L12 22L22 17" stroke="url(#logoGrad)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M2 12L12 17L22 12" stroke="url(#logoGrad)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          <defs>
            <linearGradient id="logoGrad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop stop-color="#1a73e8"/>
              <stop offset="0.52" stop-color="#24c6dc"/>
              <stop offset="1" stop-color="#8b5cf6"/>
            </linearGradient>
          </defs>
        </svg>
        <span>Antigravity</span>
      </div>
      <div class="badge-status">
        <span class="status-dot ${creds.running ? 'active' : ''}"></span>
        <span>${creds.running ? 'Connected to Mac' : 'Disconnected'}</span>
      </div>
    </div>
    
    <div style="padding: 0.75rem;">
      <button class="btn-new-chat" onclick="openProjectPicker()">
        <span class="material-symbols-outlined">edit</span>
        <span>New Chat</span>
      </button>
    </div>

    <div class="sidebar-actions">
      <button class="sidebar-action" onclick="setViewMode('desktop'); toggleSidebar(false);">
        <span class="material-symbols-outlined">chat_bubble</span>
        <span>Desktop session</span>
      </button>
      <button class="sidebar-action" onclick="setViewMode('cli'); toggleSidebar(false);">
        <span class="material-symbols-outlined">terminal</span>
        <span>CLI mode</span>
      </button>
      <button id="full-access-toggle" class="sidebar-action full-access-toggle" onclick="toggleFullAccessMode()" aria-pressed="false" title="Auto-approve Antigravity action requests">
        <span class="material-symbols-outlined">verified_user</span>
        <span>Full access</span>
        <span id="full-access-state" class="full-access-state">Off</span>
      </button>
      <button class="sidebar-action" onclick="loadConversations()">
        <span class="material-symbols-outlined">search</span>
        <span>Search runs</span>
      </button>
      <button class="sidebar-action" onclick="openSetupPanel()">
        <span class="material-symbols-outlined">qr_code_2</span>
        <span>Setup</span>
      </button>
    </div>
    
    <div class="sidebar-scroll">
      <div class="section-label">
        <span>Recents</span>
        <button class="btn-refresh" onclick="loadConversations()" title="Refresh conversations">
          <span class="material-symbols-outlined" style="font-size: 1.1rem;">refresh</span>
        </button>
      </div>
      <div class="convo-list" id="convo-list">
        <!-- Dynamic active runs get loaded here -->
      </div>
    </div>

    <div class="sidebar-footer">
      <div class="profile-avatar">A</div>
      <div class="profile-copy">
        <div>Amitt Bhardwaj</div>
        <span>${creds.running ? 'Connected' : 'Offline'}</span>
      </div>
      <button class="profile-settings" onclick="openSetupPanel()" title="Bridge setup">
        <span class="material-symbols-outlined">settings</span>
      </button>
    </div>
  </div>
  
  <div class="sidebar-overlay" id="sidebar-overlay" onclick="toggleSidebar(false)"></div>

  <!-- Main Canvas -->
  <div class="main-container">
    <div class="topbar">
      <div class="topbar-left">
        <button class="menu-btn" onclick="toggleSidebar(true)">
          <span class="material-symbols-outlined">menu</span>
        </button>
        <div class="model-picker-shell">
          <select id="model-select" class="model-select" onchange="onModelChanged()" aria-label="Select Antigravity model">
            <option value="">Loading models...</option>
          </select>
          <div id="quota-badge" class="quota-badge" style="display: none;" aria-live="polite">
            <span id="quota-dot" class="quota-dot"></span>
            <span id="quota-text"></span>
          </div>
        </div>
        <div class="topbar-title" id="active-title">
          <span>Antigravity Bridge</span>
        </div>
      </div>
      
      <div class="topbar-right">
        <button id="full-access-indicator" class="full-access-indicator" onclick="toggleFullAccessMode()" aria-pressed="false" title="Full access is off">
          <span class="material-symbols-outlined">verified_user</span>
          <span>Full access</span>
        </button>
        <div class="mode-switch" aria-label="Control mode">
          <button class="mode-btn active" data-mode="desktop" onclick="setViewMode('desktop')" title="Use Antigravity desktop session">
            <span class="material-symbols-outlined">chat</span>
            <span>Desktop</span>
          </button>
          <button class="mode-btn" data-mode="cli" onclick="setViewMode('cli')" title="Use agy CLI">
            <span class="material-symbols-outlined">terminal</span>
            <span>CLI</span>
          </button>
        </div>
        <div id="cli-status-badge" class="cli-status-badge">CLI check</div>
        <button class="topbar-new-chat" onclick="openProjectPicker()" title="New Chat">
          <span class="material-symbols-outlined" style="font-size: 1.2rem;">add</span>
        </button>
        <button class="setup-btn" onclick="openSetupPanel()" title="Bridge setup">
          <span class="material-symbols-outlined" style="font-size: 1.05rem;">qr_code_2</span>
          <span>Setup</span>
        </button>
        <div class="mac-badge">Mac: ${tailscaleIp}</div>
      </div>
    </div>

    <div id="connection-banner" class="connection-banner" style="display: none;">
      <span style="display: inline-flex; align-items: center; gap: 0.45rem;">
        <span class="material-symbols-outlined" style="font-size: 1.15rem; color: var(--color-red); vertical-align: middle;">warning</span>
        <span>Disconnected from Antigravity local server.</span>
      </span>
      <button class="connection-banner-btn" onclick="wakeAntigravity()">
        <span class="material-symbols-outlined" style="font-size: 0.95rem;">power_settings_new</span>
        <span>Wake App</span>
      </button>
    </div>

    <!-- Scrollable Chat Panel -->
    <div class="chat-container" id="chat-container">
      <div class="chat-placeholder" id="chat-placeholder">
        <span class="material-symbols-outlined chat-placeholder-icon">auto_awesome</span>
        <h3>What's the vibe, Amitt?</h3>
        <p>Ask Antigravity from your phone.</p>
        <button class="placeholder-new-chat" onclick="openProjectPicker()">
          <span class="material-symbols-outlined" style="font-size: 1.1rem;">add_circle</span>
          <span>New Chat</span>
        </button>
      </div>
    </div>

    <!-- Footer Input Bar -->
    <div class="footer">
      <div class="cli-options" id="cli-options" style="display: none;">
        <input class="cli-model-input" id="cli-model-input" type="text" placeholder="model (optional)">
        <label class="cli-toggle">
          <input id="cli-continue-toggle" type="checkbox">
          <span>continue</span>
        </label>
        <button class="cli-stop-btn" onclick="stopCliPrompt()">Stop CLI</button>
      </div>
      <div class="image-preview-container" id="image-preview-container" style="display: none;"></div>
      <div class="input-wrapper">
        <button class="attach-btn" id="attach-btn" onclick="triggerAttachImage()" disabled title="Attach Image">
          <span class="material-symbols-outlined" style="font-size: 1.25rem;">image</span>
        </button>
        <input type="file" id="image-attachment-input" accept="image/*" style="display: none;" onchange="handleImageFileSelected(event)">
        <input type="text" class="chat-input" id="prompt-input" placeholder="Ask Antigravity Bridge" onkeydown="if(event.key === 'Enter') sendPrompt()" disabled>
        <button class="send-btn" id="send-btn" onclick="sendPrompt()" disabled>
          <span class="material-symbols-outlined" style="font-size: 1.15rem;">send</span>
        </button>
      </div>
    </div>
  </div>

  <!-- Project Picker Modal (must be last for z-index on mobile) -->
  <div class="modal-overlay" id="project-modal" onclick="if(event.target===this)closeProjectPicker()">
    <div class="modal-card">
      <div class="modal-header">
        <h2>
          <span class="material-symbols-outlined">rocket_launch</span>
          <span>Start New Chat</span>
        </h2>
        <button class="modal-close" onclick="closeProjectPicker()">
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>
      <div class="modal-body">
        <button class="btn-blank-chat" onclick="startNewChat(null)">
          <span class="material-symbols-outlined">chat_bubble</span>
          <div>
            <div style="font-weight: 600; color: #e2e8f0;">Blank Chat</div>
            <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 0.1rem;">Start without a workspace</div>
          </div>
        </button>
        <hr class="project-divider">
        <div class="modal-section-label">Home Folders</div>
        <div class="project-list" id="home-workspace-list">
          <div class="spinner"></div>
        </div>
        <hr class="project-divider">
        <div class="modal-section-label">Registered Projects</div>
        <div class="project-list" id="project-list">
          <div class="spinner"></div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="modal-btn modal-btn-secondary" onclick="closeProjectPicker()">Cancel</button>
      </div>
    </div>
  </div>

  <div class="modal-overlay" id="setup-modal" onclick="if(event.target===this)closeSetupPanel()">
    <div class="modal-card setup-card">
      <div class="modal-header">
        <h2>
          <span class="material-symbols-outlined">qr_code_2</span>
          <span>Bridge Setup</span>
        </h2>
        <button class="modal-close" onclick="closeSetupPanel()">
          <span class="material-symbols-outlined">close</span>
        </button>
      </div>
      <div class="modal-body">
        <div id="setup-content" class="setup-content">
          <div class="spinner"></div>
        </div>
      </div>
      <div class="modal-footer">
        <button class="modal-btn modal-btn-secondary" onclick="copySetupLoginUrl()">Copy URL</button>
        <button class="modal-btn modal-btn-secondary" onclick="closeSetupPanel()">Close</button>
      </div>
    </div>
  </div>

  <div class="network-toast" id="network-toast">
    <span class="material-symbols-outlined" style="font-size: 1rem;">wifi_off</span>
    <span id="network-toast-text">Offline</span>
  </div>

  <script src="/app.js"></script>
</body>
</html>
  `);
});

function startServer() {
  const port = DEFAULT_PORT;
  const tailscaleIp = getTailscaleIp();
  const host = resolveBindHost(tailscaleIp);
  const publicHost = getPublicHost(host, tailscaleIp);

  return app.listen(port, host, () => {
  console.log(`\n==================================================`);
  console.log(`🚀 Antigravity Tailscale Bridge is running!`);
  console.log(`📡 Local Access:      http://127.0.0.1:${port}`);
    console.log(`🌐 Bound Interface:   ${host}:${port}`);
  if (tailscaleIp) {
      const tokenSuffix = AUTH_TOKEN ? `?token=${encodeURIComponent(AUTH_TOKEN)}` : '';
      console.log(`🔒 Tailscale Access:  http://${tailscaleIp}:${port}${tokenSuffix}`);
  } else {
      console.log(`⚠️  Tailscale not detected. Server listening on localhost only.`);
  }
    if (!AUTH_TOKEN) {
      console.log(`⚠️  AG_BRIDGE_AUTH_TOKEN is not set. Relying on Tailnet access only.`);
    }
    console.log(`🤖 CLI Status:        ${getAgyPath() ? 'agy available' : 'agy not found'}`);
    console.log(`📱 Open on phone:     http://${publicHost}:${port}${AUTH_TOKEN ? `?token=${encodeURIComponent(AUTH_TOKEN)}` : ''}`);
  console.log(`==================================================\n`);
});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer();
}

export {
  app,
  buildAgyPromptArgs,
  getAntigravityCredentials,
  getCliStatus,
  isAuthorizedRequest,
  listHomeWorkspaceFolders,
  limitTrajectoryStepsForClient,
  normalizeSendUserCascadeMessageBody,
  normalizeCliWorkingDirectory,
  parseLanguageServerLogPorts,
  parseLanguageServerProcessLine,
  pickTailscaleIp,
  resolveBindHost,
  startServer
};
