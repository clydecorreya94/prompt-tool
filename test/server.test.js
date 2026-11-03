const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { PassThrough } = require('stream');

const {
  sanitizeProfile,
  validateAIRequest,
  isAllowedOrigin,
  getClientIP,
  isRateLimited,
  readJSONBody,
  createServer,
  rateBuckets,
  MAX_BODY_BYTES,
  RATE_LIMIT_MAX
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
