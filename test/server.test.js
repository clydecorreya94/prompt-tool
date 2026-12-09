const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');

const {
  getProviderModel,
  consumeSSE,
  sanitizeProfile,
  validateAIRequest,
  isAllowedOrigin,
  getClientIP,
  isRateLimited,
  isUnlockRateLimited,
  readJSONBody,
  createServer,
  rateBuckets,
  createSessionToken,
  verifySessionToken,
  reserveBudget,
  releaseBudget,
  recordUsage,
  usageSnapshot,
  budgetExhausted,
  getDailyTokenBudget,
  MAX_BODY_BYTES,
  RATE_LIMIT_MAX,
  UNLOCK_MAX
} = require('../server.js');

function mockRequest(chunks = []) {
  const req = new PassThrough();
  req.headers = {};
  req.socket = { remoteAddress: '127.0.0.1' };
  for (const chunk of chunks) req.write(chunk);
  req.end();
  return req;
}

function request(port, { method = 'GET', path = '/api/ai', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('getProviderModel uses defaults and honors env overrides', () => {
  delete process.env.GEMINI_MODEL;
  assert.strictEqual(getProviderModel('gemini'), 'gemini-3.8-flash');
  assert.strictEqual(getProviderModel('groq'), 'openai/gpt-oss-120b');
  assert.strictEqual(getProviderModel('unknown'), '');

  process.env.GEMINI_MODEL = 'gemini-test-model';
  try {
    assert.strictEqual(getProviderModel('gemini'), 'gemini-test-model');
  } finally {
    delete process.env.GEMINI_MODEL;
  }
});

test('consumeSSE parses events split across chunks', async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"delta":"he'));
      controller.enqueue(encoder.encode('llo"}\n\ndata: {"delta":"!"}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    }
  });

  const events = [];
  await consumeSSE({ body: stream }, event => events.push(event));
  assert.deepStrictEqual(events, [{ delta: 'hello' }, { delta: '!' }]);
});

test('validateAIRequest only streams on an explicit request', () => {
  const base = { provider: 'gemini', systemPrompt: 'You are a prompt engineer.', userMsg: 'hi' };

  assert.strictEqual(validateAIRequest(base).stream, false);
  assert.strictEqual(validateAIRequest({ ...base, stream: true }).stream, true);
  assert.strictEqual(validateAIRequest({ ...base, stream: 'true' }).stream, false);
});

test('sanitizeProfile clamps values and applies defaults', () => {
  assert.deepStrictEqual(sanitizeProfile({ maxTokens: 999999, temperature: 3, json: 1 }), {
    maxTokens: 8192,
    temperature: 1,
    json: true
  });
  assert.deepStrictEqual(sanitizeProfile({ maxTokens: 1, temperature: -5 }), {
    maxTokens: 100,
    temperature: 0,
    json: false
  });
  assert.deepStrictEqual(sanitizeProfile({}), { maxTokens: 1200, temperature: 0.3, json: false });
});

test('validateAIRequest accepts a well-formed payload', () => {
  const request = validateAIRequest({
    provider: 'gemini',
    systemPrompt: 'You are a prompt engineer.',
    userMsg: 'Write a prompt.',
    profile: { maxTokens: 500 }
  });

  assert.strictEqual(request.provider, 'gemini');
  assert.strictEqual(request.profile.maxTokens, 500);
});

test('validateAIRequest rejects bad input', () => {
  const base = { provider: 'groq', systemPrompt: 'You are a prompt engineer.', userMsg: 'hi' };

  assert.throws(() => validateAIRequest({ ...base, provider: 'openai' }), /INVALID_PROVIDER/);
  assert.throws(() => validateAIRequest({ ...base, systemPrompt: 'short' }), /INVALID_PROMPT/);
  assert.throws(() => validateAIRequest({ ...base, userMsg: '' }), /INVALID_PROMPT/);
  assert.throws(() => validateAIRequest({ ...base, systemPrompt: 'x'.repeat(8001) }), /PROMPT_TOO_LARGE/);
  assert.throws(() => validateAIRequest({ ...base, userMsg: 'x'.repeat(12001) }), /PROMPT_TOO_LARGE/);
});

test('isAllowedOrigin allows same-hop requests and denies others', () => {
  assert.strictEqual(isAllowedOrigin({ headers: {} }), true);
  assert.strictEqual(isAllowedOrigin({
    headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' }
  }), true);
  assert.strictEqual(isAllowedOrigin({
    headers: { origin: 'https://prompt.example', host: '127.0.0.1:3000', 'x-forwarded-host': 'prompt.example, proxy.internal' }
  }), true);
  assert.strictEqual(isAllowedOrigin({
    headers: { origin: 'https://evil.example', host: 'prompt.example' }
  }), false);
  assert.strictEqual(isAllowedOrigin({
    headers: { origin: 'not a url', host: 'prompt.example' }
  }), false);
  assert.strictEqual(isAllowedOrigin({
    headers: { origin: 'https://prompt.example' }
  }), false);
});

test('getClientIP trusts forwarded headers only from loopback peers', () => {
  assert.strictEqual(getClientIP({
    headers: { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
    socket: { remoteAddress: '127.0.0.1' }
  }), '203.0.113.9');

  assert.strictEqual(getClientIP({
    headers: { 'x-real-ip': '198.51.100.4' },
    socket: { remoteAddress: '::1' }
  }), '198.51.100.4');

  assert.strictEqual(getClientIP({
    headers: { 'x-forwarded-for': '203.0.113.9' },
    socket: { remoteAddress: '192.0.2.10' }
  }), '192.0.2.10');

  assert.strictEqual(getClientIP({
    headers: {},
    socket: { remoteAddress: '::ffff:127.0.0.1' }
  }), '127.0.0.1');
});

test('isRateLimited keeps separate buckets per forwarded client', () => {
  const make = ip => ({ headers: { 'x-forwarded-for': ip }, socket: { remoteAddress: '127.0.0.1' } });

  for (let i = 0; i < RATE_LIMIT_MAX; i += 1) {
    assert.strictEqual(isRateLimited(make('192.0.2.50')), false);
  }
  assert.strictEqual(isRateLimited(make('192.0.2.50')), true);
  assert.strictEqual(isRateLimited(make('192.0.2.51')), false);
  assert.ok(rateBuckets.has('192.0.2.50'));
});

test('readJSONBody parses valid bodies and rejects oversized ones without erroring out', async () => {
  const parsed = await readJSONBody(mockRequest(['{"provider":"gemini",', '"userMsg":"hi"}']));
  assert.strictEqual(parsed.userMsg, 'hi');

  await assert.rejects(readJSONBody(mockRequest(['x'.repeat(MAX_BODY_BYTES + 1)])), /PAYLOAD_TOO_LARGE/);
  await assert.rejects(readJSONBody(mockRequest(['{oops'])), /INVALID_JSON/);
});

test('server enforces proxy guards and returns JSON errors', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  const index = await request(port, { path: '/', method: 'GET' });
  assert.strictEqual(index.status, 200);
  assert.match(index.headers['content-security-policy'], /default-src 'self'/);

  const getAI = await request(port);
  assert.strictEqual(getAI.status, 405);
  assert.deepStrictEqual(JSON.parse(getAI.body), { error: 'METHOD_NOT_ALLOWED' });

  const notJSON = await request(port, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'X-Forwarded-For': '198.51.100.11' },
    body: 'hello'
  });
  assert.strictEqual(notJSON.status, 415);

  const foreign = await request(port, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
      'X-Forwarded-For': '198.51.100.12'
    },
    body: JSON.stringify({ provider: 'gemini', systemPrompt: 'You are a prompt engineer.', userMsg: 'hi' })
  });
  assert.strictEqual(foreign.status, 403);
  assert.deepStrictEqual(JSON.parse(foreign.body), { error: 'ORIGIN_DENIED' });

  const oversized = await request(port, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.13' },
    body: JSON.stringify({ provider: 'gemini', systemPrompt: 'x'.repeat(MAX_BODY_BYTES), userMsg: 'hi' })
  });
  assert.strictEqual(oversized.status, 413);
  assert.deepStrictEqual(JSON.parse(oversized.body), { error: 'PAYLOAD_TOO_LARGE' });

  const emptyPrompt = await request(port, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.14' },
    body: JSON.stringify({ provider: 'gemini' })
  });
  assert.strictEqual(emptyPrompt.status, 400);
  assert.deepStrictEqual(JSON.parse(emptyPrompt.body), { error: 'INVALID_PROMPT' });
});

test('access gate blocks the proxy until the correct code is unlocked', async t => {
  process.env.ACCESS_CODE = 'test-code';
  t.after(() => { delete process.env.ACCESS_CODE; });

  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  // Deliberately incomplete payload: once authenticated it must fail validation
  // instead of reaching a provider, which keeps this test offline.
  const body = JSON.stringify({ provider: 'gemini' });
  const callAI = cookie => request(port, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body
  });

  const session = await request(port, { path: '/api/session' });
  assert.deepStrictEqual(JSON.parse(session.body), { required: true, authenticated: false });

  const lockedOut = await callAI();
  assert.strictEqual(lockedOut.status, 401);
  assert.deepStrictEqual(JSON.parse(lockedOut.body), { error: 'UNAUTHORIZED' });

  const wrongCode = await request(port, {
    method: 'POST',
    path: '/api/unlock',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'nope' })
  });
  assert.strictEqual(wrongCode.status, 401);
  assert.deepStrictEqual(JSON.parse(wrongCode.body), { error: 'INVALID_CODE' });

  const unlocked = await request(port, {
    method: 'POST',
    path: '/api/unlock',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: 'test-code' })
  });
  assert.strictEqual(unlocked.status, 200);
  const setCookie = unlocked.headers['set-cookie'][0];
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);

  const cookie = setCookie.split(';')[0];
  const accepted = await callAI(cookie);
  assert.strictEqual(accepted.status, 400, 'authenticated request should reach validation');
  assert.deepStrictEqual(JSON.parse(accepted.body), { error: 'INVALID_PROMPT' });

  const tampered = cookie.slice(0, -1) + (cookie.endsWith('A') ? 'B' : 'A');
  const rejected = await callAI(tampered);
  assert.strictEqual(rejected.status, 401);
});

test('unlock attempts are throttled per client', () => {
  const make = () => ({
    headers: { 'x-forwarded-for': '198.51.100.90' },
    socket: { remoteAddress: '127.0.0.1' }
  });

  for (let i = 0; i < UNLOCK_MAX; i += 1) {
    assert.strictEqual(isUnlockRateLimited(make()), false);
  }
  assert.strictEqual(isUnlockRateLimited(make()), true);
});

test('session tokens verify, reject tampering, and reject expiry', () => {
  process.env.ACCESS_CODE = 'secret-code';
  try {
    const token = createSessionToken();
    assert.strictEqual(verifySessionToken(token), true);
    assert.strictEqual(verifySessionToken(`${token}x`), false);
    assert.strictEqual(verifySessionToken('garbage'), false);
    assert.strictEqual(verifySessionToken(''), false);

    const expired = createSessionToken(Date.now() - 40 * 24 * 60 * 60 * 1000);
    assert.strictEqual(verifySessionToken(expired), false);
  } finally {
    delete process.env.ACCESS_CODE;
  }
});

test('daily token budget refuses work before a provider call', async t => {
  const usageFile = path.join(os.tmpdir(), `pf-usage-budget-${process.pid}.json`);
  fs.rmSync(usageFile, { force: true });
  process.env.USAGE_FILE = usageFile;
  process.env.DAILY_TOKEN_BUDGET = '1000';
  t.after(() => {
    delete process.env.USAGE_FILE;
    delete process.env.DAILY_TOKEN_BUDGET;
    fs.rmSync(usageFile, { force: true });
  });

  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  const overBudget = await request(port, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.60' },
    body: JSON.stringify({
      provider: 'gemini',
      systemPrompt: 'You are a prompt engineer.',
      userMsg: 'hi',
      profile: { maxTokens: 2000 }
    })
  });

  assert.strictEqual(overBudget.status, 429);
  assert.deepStrictEqual(JSON.parse(overBudget.body), { error: 'DAILY_BUDGET_EXHAUSTED' });
  assert.ok(Number(overBudget.headers['retry-after']) > 0);
  assert.strictEqual(usageSnapshot().reserved, 0, 'refused work must not hold a reservation');
});

test('token ledger reserves, releases, and persists spend for the day', () => {
  const usageFile = path.join(os.tmpdir(), `pf-usage-ledger-${process.pid}.json`);
  fs.rmSync(usageFile, { force: true });
  process.env.USAGE_FILE = usageFile;
  process.env.DAILY_TOKEN_BUDGET = '1000';

  try {
    assert.strictEqual(getDailyTokenBudget(), 1000);

    reserveBudget(400);
    assert.strictEqual(usageSnapshot().reserved, 400);
    assert.strictEqual(budgetExhausted(500), false);
    assert.strictEqual(budgetExhausted(700), true);

    releaseBudget(400);
    assert.strictEqual(usageSnapshot().reserved, 0);

    recordUsage(250);
    assert.strictEqual(usageSnapshot().tokens, 250);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(usageFile, 'utf8')).tokens, 250);

    process.env.DAILY_TOKEN_BUDGET = '0';
    assert.strictEqual(getDailyTokenBudget(), 0);
    assert.strictEqual(budgetExhausted(999999), false, '0 disables the cap');
  } finally {
    delete process.env.USAGE_FILE;
    delete process.env.DAILY_TOKEN_BUDGET;
    fs.rmSync(usageFile, { force: true });
  }
});

test('rate limiting is per forwarded client, not global behind the proxy', async t => {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  const payload = JSON.stringify({ provider: 'nope', systemPrompt: 'You are a prompt engineer.', userMsg: 'hi' });
  const send = ip => request(port, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
    body: payload
  });

  for (let i = 0; i < RATE_LIMIT_MAX; i += 1) {
    const res = await send('203.0.113.77');
    assert.strictEqual(res.status, 400);
  }

  const limited = await send('203.0.113.77');
  assert.strictEqual(limited.status, 429);
  assert.deepStrictEqual(JSON.parse(limited.body), { error: 'RATE_LIMIT' });

  const otherClient = await send('203.0.113.78');
  assert.strictEqual(otherClient.status, 400);
});
