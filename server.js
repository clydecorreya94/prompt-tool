const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const INDEX_PATH = path.join(__dirname, 'promptforge.html');
const REQUEST_TIMEOUT_MS = 45000;
const MAX_BODY_BYTES = 48 * 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 30;
const UNLOCK_WINDOW_MS = 10 * 60 * 1000;
const UNLOCK_MAX = 10;
const SESSION_COOKIE = 'pf_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_DAILY_TOKEN_BUDGET = 250000;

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

// Model IDs change faster than deployments do, so each provider can be pinned
// with an env var (read at request time, after .env is loaded).
const PROVIDERS = {
  gemini: {
    model: 'gemini-3.8-flash',
    modelEnv: 'GEMINI_MODEL',
    keyEnv: 'GEMINI_API_KEY'
  },
  groq: {
    model: 'openai/gpt-oss-120b',
    modelEnv: 'GROQ_MODEL',
    keyEnv: 'GROQ_API_KEY'
  }
};

function getProviderModel(provider) {
  const config = PROVIDERS[provider];
  if (!config) return '';
  return String(process.env[config.modelEnv] || '').trim() || config.model;
}

const rateBuckets = new Map();
const unlockBuckets = new Map();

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

function send(res, status, body, contentType, extraHeaders = {}) {
  res.writeHead(status, { ...securityHeaders(contentType), ...extraHeaders });
  res.end(body);
}

function sendJSON(res, status, payload, extraHeaders = {}) {
  send(res, status, JSON.stringify(payload), 'application/json; charset=utf-8', extraHeaders);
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
  for (const [ip, bucket] of unlockBuckets) {
    if (now - bucket.start > UNLOCK_WINDOW_MS) unlockBuckets.delete(ip);
  }
}

function checkRateLimit(buckets, key, windowMs, max) {
  const now = Date.now();
  const bucket = buckets.get(key) || { start: now, count: 0 };
  if (now - bucket.start > windowMs) {
    bucket.start = now;
    bucket.count = 0;
  }
  bucket.count += 1;
  buckets.set(key, bucket);
  return bucket.count > max;
}

function isRateLimited(req) {
  const now = Date.now();
  if (now - lastRateSweep > RATE_LIMIT_WINDOW_MS) {
    pruneRateBuckets(now);
    lastRateSweep = now;
  }
  return checkRateLimit(rateBuckets, getClientIP(req), RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX);
}

function isUnlockRateLimited(req) {
  return checkRateLimit(unlockBuckets, getClientIP(req), UNLOCK_WINDOW_MS, UNLOCK_MAX);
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

// ─── Access gate ──────────────────────────────────────────────
// When ACCESS_CODE is set, /api/ai requires a signed session cookie obtained
// from /api/unlock. Without it the proxy stays open, matching prior behavior.
function getAccessCode() {
  return String(process.env.ACCESS_CODE || '').trim();
}

function isGateEnabled() {
  return getAccessCode().length > 0;
}

function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  return crypto.createHmac('sha256', 'promptforge-session-v1').update(getAccessCode()).digest();
}

function signSession(payload) {
  return crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
}

function createSessionToken(now = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ exp: now + SESSION_TTL_SECONDS * 1000 })).toString('base64url');
  return `${payload}.${signSession(payload)}`;
}

function verifySessionToken(token) {
  const [payload, signature] = String(token || '').split('.');
  if (!payload || !signature) return false;

  const expected = Buffer.from(signSession(payload));
  const provided = Buffer.from(signature);
  if (expected.length !== provided.length) return false;
  if (!crypto.timingSafeEqual(expected, provided)) return false;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number(data.exp) > Date.now();
  } catch {
    return false;
  }
}

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator === -1) continue;
    cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
  }
  return cookies;
}

function isAuthenticated(req) {
  if (!isGateEnabled()) return true;
  return verifySessionToken(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
}

function sessionCookie(value, req, maxAge = SESSION_TTL_SECONDS) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = Boolean(req.socket.encrypted) || forwardedProto === 'https';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function safeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

// ─── Daily token budget ───────────────────────────────────────
// The ledger lives in memory and is mirrored to a JSON file so a restart does
// not silently hand the instance a fresh budget.
const USAGE_FILE_DEFAULT = path.join(__dirname, 'data', 'usage.json');
let usage = { day: utcDay(), tokens: 0 };
let reservedTokens = 0;

function utcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function usageFilePath() {
  return process.env.USAGE_FILE || USAGE_FILE_DEFAULT;
}

function getDailyTokenBudget() {
  const raw = process.env.DAILY_TOKEN_BUDGET;
  if (raw === undefined || raw === '') return DEFAULT_DAILY_TOKEN_BUDGET;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DAILY_TOKEN_BUDGET;
}

function rollUsageDay(now = Date.now()) {
  const day = utcDay(now);
  if (usage.day !== day) {
    usage = { day, tokens: 0 };
    reservedTokens = 0;
  }
}

function loadUsage() {
  try {
    const stored = JSON.parse(fs.readFileSync(usageFilePath(), 'utf8'));
    const tokens = Number(stored.tokens);
    if (stored.day === utcDay() && Number.isFinite(tokens) && tokens >= 0) {
      usage = { day: stored.day, tokens };
    }
  } catch {
    // Missing or unreadable ledger: start from zero for today.
  }
}

function saveUsage() {
  try {
    const file = usageFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(usage));
    fs.renameSync(tmp, file);
  } catch {
    // A read-only disk must not break generation; the in-memory ledger stands.
  }
}

function budgetExhausted(reservation) {
  const budget = getDailyTokenBudget();
  if (budget <= 0) return false;
  rollUsageDay();
  return usage.tokens + reservedTokens + reservation > budget;
}

function reserveBudget(tokens) {
  rollUsageDay();
  reservedTokens += Math.max(0, Math.floor(tokens));
}

function releaseBudget(tokens) {
  reservedTokens = Math.max(0, reservedTokens - Math.max(0, Math.floor(tokens)));
}

function recordUsage(tokens) {
  rollUsageDay();
  usage.tokens += Math.max(0, Math.floor(tokens));
  saveUsage();
}

function usageSnapshot() {
  rollUsageDay();
  return { day: usage.day, tokens: usage.tokens, reserved: reservedTokens, budget: getDailyTokenBudget() };
}

function secondsUntilUtcMidnight(now = Date.now()) {
  const date = new Date(now);
  const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  return Math.max(1, Math.ceil((next - now) / 1000));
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

  return {
    provider,
    systemPrompt,
    userMsg,
    profile: sanitizeProfile(body.profile),
    stream: body.stream === true
  };
}

// Providers emit server-sent events; forward the decoded JSON objects so the
// browser never has to depend on a specific vendor wire format.
async function consumeSSE(response, onData) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');

      const events = buffer.split('\n\n');
      buffer = events.pop() || '';
      for (const event of events) {
        for (const line of event.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const raw = trimmed.slice(5).trim();
          if (!raw || raw === '[DONE]') continue;
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            continue;
          }
          onData(parsed);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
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

  const model = getProviderModel('gemini');
  const res = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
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
  return { text, model, tokens: Number(data.usageMetadata?.totalTokenCount) || 0 };
}

async function callGroq({ systemPrompt, userMsg, profile }) {
  const key = process.env[PROVIDERS.groq.keyEnv];
  if (!key) throw new Error('NO_KEY');

  const model = getProviderModel('groq');
  const body = {
    model,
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
  return { text, model, tokens: Number(data.usage?.total_tokens) || 0 };
}

async function callGeminiStream({ systemPrompt, userMsg, profile, onDelta }) {
  const key = process.env[PROVIDERS.gemini.keyEnv];
  if (!key) throw new Error('NO_KEY');

  const generationConfig = {
    maxOutputTokens: profile.maxTokens,
    temperature: profile.temperature
  };
  if (profile.json) generationConfig.responseMimeType = 'application/json';

  const model = getProviderModel('gemini');
  const res = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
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
  if (!res.ok || !res.body) throw new Error(`GEMINI_${res.status}`);

  let tokens = 0;
  await consumeSSE(res, chunk => {
    tokens = Number(chunk.usageMetadata?.totalTokenCount) || tokens;
    const parts = chunk.candidates?.[0]?.content?.parts || [];
    for (const part of parts) {
      if (part.text) onDelta(part.text);
    }
  });

  return { model, tokens };
}

async function callGroqStream({ systemPrompt, userMsg, profile, onDelta }) {
  const key = process.env[PROVIDERS.groq.keyEnv];
  if (!key) throw new Error('NO_KEY');

  const model = getProviderModel('groq');
  const body = {
    model,
    max_tokens: profile.maxTokens,
    temperature: profile.temperature,
    stream: true,
    stream_options: { include_usage: true },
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
  if (!res.ok || !res.body) throw new Error(`GROQ_${res.status}`);

  let tokens = 0;
  await consumeSSE(res, chunk => {
    tokens = Number(chunk.usage?.total_tokens) || tokens;
    const delta = chunk.choices?.[0]?.delta?.content;
    if (delta) onDelta(delta);
  });

  return { model, tokens };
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
  if (!isAuthenticated(req)) {
    sendJSON(res, 401, { error: 'UNAUTHORIZED' });
    return;
  }
  if (isRateLimited(req)) {
    sendJSON(res, 429, { error: 'RATE_LIMIT' });
    return;
  }

  let reservation = 0;
  let streaming = false;
  try {
    const request = validateAIRequest(await readJSONBody(req));

    if (budgetExhausted(request.profile.maxTokens)) {
      sendJSON(res, 429, { error: 'DAILY_BUDGET_EXHAUSTED' }, {
        'Retry-After': String(secondsUntilUtcMidnight())
      });
      return;
    }

    reservation = request.profile.maxTokens;
    reserveBudget(reservation);

    if (request.stream) {
      streaming = true;
      res.writeHead(200, {
        ...securityHeaders('text/event-stream; charset=utf-8'),
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      const emit = payload => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      emit({ provider: request.provider, model: getProviderModel(request.provider) });
      const streamCall = request.provider === 'gemini' ? callGeminiStream : callGroqStream;
      const result = await streamCall({ ...request, onDelta: delta => emit({ delta }) });

      releaseBudget(reservation);
      reservation = 0;
      recordUsage(result.tokens || request.profile.maxTokens);

      emit({ done: true, provider: request.provider, model: result.model });
      res.end();
      return;
    }

    const result = request.provider === 'gemini'
      ? await callGemini(request)
      : await callGroq(request);

    releaseBudget(reservation);
    reservation = 0;
    recordUsage(result.tokens || request.profile.maxTokens);

    sendJSON(res, 200, { text: result.text, provider: request.provider, model: result.model });
  } catch (error) {
    const code = error.message || 'PROXY_ERROR';
    if (streaming) {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ error: code })}\n\n`);
        res.end();
      }
      return;
    }
    const status = code === 'NO_KEY' ? 503
      : code === 'RATE_LIMIT' || code === 'DAILY_BUDGET_EXHAUSTED' ? 429
      : code === 'UNAUTHORIZED' ? 401
      : code === 'PAYLOAD_TOO_LARGE' || code === 'PROMPT_TOO_LARGE' ? 413
      : code === 'INVALID_JSON' || code === 'INVALID_PROVIDER' || code === 'INVALID_PROMPT' ? 400
      : 502;
    sendJSON(res, status, { error: code });
  } finally {
    if (reservation) releaseBudget(reservation);
  }
}

async function handleUnlock(req, res) {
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
  if (!isGateEnabled()) {
    sendJSON(res, 200, { ok: true, required: false });
    return;
  }
  if (isUnlockRateLimited(req)) {
    sendJSON(res, 429, { error: 'RATE_LIMIT' });
    return;
  }

  try {
    const body = await readJSONBody(req);
    if (!safeEqual(String(body.code || ''), getAccessCode())) {
      sendJSON(res, 401, { error: 'INVALID_CODE' });
      return;
    }
    sendJSON(res, 200, { ok: true, required: true }, {
      'Set-Cookie': sessionCookie(createSessionToken(), req)
    });
  } catch (error) {
    const code = error.message || 'INVALID_JSON';
    sendJSON(res, code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: code });
  }
}

function handleSession(req, res) {
  if (req.method !== 'GET') {
    sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    return;
  }

  const required = isGateEnabled();
  const authenticated = isAuthenticated(req);
  const payload = { required, authenticated };
  if (!required || authenticated) payload.usage = usageSnapshot();
  sendJSON(res, 200, payload);
}

function handleLock(req, res) {
  if (req.method !== 'POST') {
    sendJSON(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    return;
  }
  if (!isAllowedOrigin(req)) {
    sendJSON(res, 403, { error: 'ORIGIN_DENIED' });
    return;
  }
  sendJSON(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', req, 0) });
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
    if (url.pathname === '/api/unlock') {
      handleUnlock(req, res);
      return;
    }
    if (url.pathname === '/api/session') {
      handleSession(req, res);
      return;
    }
    if (url.pathname === '/api/lock') {
      handleLock(req, res);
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
  loadUsage();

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
  getProviderModel,
  PROVIDERS,
  consumeSSE,
  sanitizeProfile,
  validateAIRequest,
  isAllowedOrigin,
  getClientIP,
  isRateLimited,
  isUnlockRateLimited,
  pruneRateBuckets,
  readJSONBody,
  rateBuckets,
  unlockBuckets,
  isGateEnabled,
  isAuthenticated,
  createSessionToken,
  verifySessionToken,
  getAccessCode,
  getDailyTokenBudget,
  budgetExhausted,
  reserveBudget,
  releaseBudget,
  recordUsage,
  loadUsage,
  usageSnapshot,
  rollUsageDay,
  secondsUntilUtcMidnight,
  MAX_BODY_BYTES,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  UNLOCK_MAX
};
