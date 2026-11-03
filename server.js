const http = require('http');
const fs = require('fs');
const path = require('path');

const INDEX_PATH = path.join(__dirname, 'promptforge.html');
const REQUEST_TIMEOUT_MS = 45000;
const MAX_BODY_BYTES = 48 * 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;

// Minimal dependency-free .env loader. Existing environment variables win, so
// systemd's EnvironmentFile and one-off `KEY=... npm start` overrides still work.
function loadEnvFile(file = path.join(__dirname, '.env')) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const separator = trimmed.indexOf('=');
    if (separator === -1) continue;

    const key = trimmed.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;

    let value = trimmed.slice(separator + 1).trim();
    const quoted = (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"));
    if (quoted && value.length > 1) value = value.slice(1, -1);
    process.env[key] = value;
  }
}

const PROVIDERS = {
  gemini: {
    model: 'gemini-2.5-flash',
    keyEnv: 'GEMINI_API_KEY'
  },
  groq: {
    model: 'openai/gpt-oss-120b',
    keyEnv: 'GROQ_API_KEY'
  }
};

const rateBuckets = new Map();

function securityHeaders(contentType = 'text/plain; charset=utf-8') {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com",
      "connect-src 'self'",
      "img-src 'self' data:",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'none'"
    ].join('; ')
  };
}

function send(res, status, body, contentType) {
  res.writeHead(status, securityHeaders(contentType));
  res.end(body);
}

function sendJSON(res, status, payload) {
  send(res, status, JSON.stringify(payload), 'application/json; charset=utf-8');
}

function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function normalizeIP(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';

  const withoutPort = raw.startsWith('[')
    ? raw.slice(1, raw.indexOf(']'))
    : raw.replace(/^::ffff:/, '').replace(/^([0-9.]+):\d+$/, '$1');

  return withoutPort.trim();
}

// Behind the bundled nginx config every connection comes from loopback, so the
// forwarded client address is only trusted when the peer itself is local.
function getClientIP(req) {
  const remote = req.socket.remoteAddress || '';
  if (isLoopback(remote)) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0];
    const candidate = normalizeIP(forwarded) || normalizeIP(req.headers['x-real-ip']);
    if (candidate) return candidate;
  }
  return normalizeIP(remote) || 'unknown';
}

let lastRateSweep = Date.now();

function pruneRateBuckets(now) {
  for (const [ip, bucket] of rateBuckets) {
    if (now - bucket.start > RATE_LIMIT_WINDOW_MS) rateBuckets.delete(ip);
  }
}

function isRateLimited(req) {
  const now = Date.now();
  if (now - lastRateSweep > RATE_LIMIT_WINDOW_MS) {
    pruneRateBuckets(now);
    lastRateSweep = now;
  }

  const ip = getClientIP(req);
  const bucket = rateBuckets.get(ip) || { start: now, count: 0 };
  if (now - bucket.start > RATE_LIMIT_WINDOW_MS) {
    bucket.start = now;
    bucket.count = 0;
  }
  bucket.count += 1;
  rateBuckets.set(ip, bucket);
  return bucket.count > RATE_LIMIT_MAX;
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;

  const allowedHosts = [
    req.headers.host,
    req.headers['x-forwarded-host']
  ]
    .filter(Boolean)
    .flatMap(value => String(value).split(','))
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);

  if (!allowedHosts.length) return false;

  try {
    const originHost = new URL(origin).host.toLowerCase();
    return allowedHosts.includes(originHost);
  } catch {
    return false;
  }
}

function readJSONBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let raw = '';
    let settled = false;

    // Drain the rest of the upload instead of destroying the socket, otherwise
    // the client only sees a connection reset and never the 413 response.
    const fail = code => {
      if (settled) return;
      settled = true;
      reject(new Error(code));
      req.resume();
    };

    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        fail('PAYLOAD_TOO_LARGE');
        return;
      }
      raw += chunk;
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });

    req.on('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function sanitizeProfile(profile = {}) {
  const maxTokens = Number(profile.maxTokens);
  const temperature = Number(profile.temperature);
  return {
    maxTokens: Number.isFinite(maxTokens) ? Math.min(Math.max(maxTokens, 100), 8192) : 1200,
    temperature: Number.isFinite(temperature) ? Math.min(Math.max(temperature, 0), 1) : 0.3,
    json: Boolean(profile.json)
  };
}

function validateAIRequest(body) {
  const provider = String(body.provider || '');
  if (!PROVIDERS[provider]) throw new Error('INVALID_PROVIDER');

  const systemPrompt = String(body.systemPrompt || '');
  const userMsg = String(body.userMsg || '');
  if (systemPrompt.length < 10 || userMsg.length < 1) throw new Error('INVALID_PROMPT');
  if (systemPrompt.length > 8000 || userMsg.length > 12000) throw new Error('PROMPT_TOO_LARGE');

  return { provider, systemPrompt, userMsg, profile: sanitizeProfile(body.profile) };
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini({ systemPrompt, userMsg, profile }) {
  const key = process.env[PROVIDERS.gemini.keyEnv];
  if (!key) throw new Error('NO_KEY');

  const generationConfig = {
    maxOutputTokens: profile.maxTokens,
    temperature: profile.temperature
  };
  if (profile.json) generationConfig.responseMimeType = 'application/json';

  const res = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${PROVIDERS.gemini.model}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userMsg }] }],
        generationConfig
      })
    }
  );

  if (res.status === 429) throw new Error('RATE_LIMIT');
  if (!res.ok) throw new Error(`GEMINI_${res.status}`);

  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('GEMINI_EMPTY');
  return text;
}

async function callGroq({ systemPrompt, userMsg, profile }) {
  const key = process.env[PROVIDERS.groq.keyEnv];
  if (!key) throw new Error('NO_KEY');

  const body = {
    model: PROVIDERS.groq.model,
    max_tokens: profile.maxTokens,
    temperature: profile.temperature,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMsg }
    ]
  };
  if (profile.json) body.response_format = { type: 'json_object' };

  const res = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`
    },
    body: JSON.stringify(body)
  });

  if (res.status === 429) throw new Error('RATE_LIMIT');
  if (!res.ok) throw new Error(`GROQ_${res.status}`);

  const data = await res.json();
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error('GROQ_EMPTY');
  return text;
}

async function handleAI(req, res) {
  if (req.method !== 'POST') {
    sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    return;
  }
  if (!String(req.headers['content-type'] || '').includes('application/json')) {
    sendJSON(res, 415, { error: 'JSON_REQUIRED' });
    return;
  }
  if (!isAllowedOrigin(req)) {
    sendJSON(res, 403, { error: 'ORIGIN_DENIED' });
    return;
  }
  if (isRateLimited(req)) {
    sendJSON(res, 429, { error: 'RATE_LIMIT' });
    return;
  }

  try {
    const request = validateAIRequest(await readJSONBody(req));
    const text = request.provider === 'gemini'
      ? await callGemini(request)
      : await callGroq(request);
    sendJSON(res, 200, { text });
  } catch (error) {
    const code = error.message || 'PROXY_ERROR';
    const status = code === 'NO_KEY' ? 503
      : code === 'RATE_LIMIT' ? 429
      : code === 'PAYLOAD_TOO_LARGE' || code === 'PROMPT_TOO_LARGE' ? 413
      : code === 'INVALID_JSON' || code === 'INVALID_PROVIDER' || code === 'INVALID_PROMPT' ? 400
      : 502;
    sendJSON(res, status, { error: code });
  }
}

function serveIndex(req, res) {
  fs.readFile(INDEX_PATH, (error, data) => {
    if (error) {
      sendJSON(res, 500, { error: 'INDEX_UNAVAILABLE' });
      return;
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        ...securityHeaders('text/html; charset=utf-8'),
        'Content-Length': data.length
      });
      res.end();
      return;
    }
    send(res, 200, data, 'text/html; charset=utf-8');
  });
}

function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/api/ai') {
      handleAI(req, res);
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/promptforge.html')) {
      serveIndex(req, res);
      return;
    }
    sendJSON(res, 404, { error: 'NOT_FOUND' });
  });
}

function startServer() {
  loadEnvFile();

  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();

  server.listen(port, host, () => {
    console.log(`PromptForge listening on http://${host}:${server.address().port}`);
  });

  return server;
}

if (require.main === module) startServer();

module.exports = {
  createServer,
  startServer,
  loadEnvFile,
  sanitizeProfile,
  validateAIRequest,
  isAllowedOrigin,
  getClientIP,
  isRateLimited,
  pruneRateBuckets,
  readJSONBody,
  rateBuckets,
  MAX_BODY_BYTES,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS
};
