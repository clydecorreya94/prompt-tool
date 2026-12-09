const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// The frontend ships as one HTML file with an inline script and no build step,
// so evaluate that exact script and pull out the JSON helpers under test.
function loadFrontendHelpers() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'promptforge.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match, 'inline script not found in promptforge.html');

  const factory = new Function(`${match[1]}\nreturn { extractJSON, parseAIJSON, buildExportPayload, diffLines };`);
  return factory();
}

const { extractJSON, parseAIJSON, buildExportPayload, diffLines } = loadFrontendHelpers();

test('extractJSON unwraps fenced and chatty model output', () => {
  assert.strictEqual(
    extractJSON('```json\n{"claude":"hi","chatgpt":"yo","gemini":"hey"}\n```'),
    '{"claude":"hi","chatgpt":"yo","gemini":"hey"}'
  );
  assert.strictEqual(
    extractJSON('Here you go: [{"id":"q1"},{"id":"q2"}] hope that helps', 'array'),
    '[{"id":"q1"},{"id":"q2"}]'
  );
  assert.strictEqual(
    extractJSON('{"text":"line one\nline two"}'),
    '{"text":"line one\\nline two"}'
  );
});

test('parseAIJSON parses valid objects and arrays', () => {
  assert.deepStrictEqual(parseAIJSON('{"claude":"hi"}'), { claude: 'hi' });
  assert.deepStrictEqual(parseAIJSON('noise [{"id":"q1"}] noise', 'array'), [{ id: 'q1' }]);
});

test('parseAIJSON reports truncated JSON as TRUNCATED_JSON', () => {
  assert.throws(() => parseAIJSON('{"claude":"a long prompt that got cut'), /TRUNCATED_JSON/);
  assert.throws(() => parseAIJSON('[{"id":"q1","question":"why', 'array'), /TRUNCATED_JSON/);
  assert.throws(() => parseAIJSON('```json\n{"claude":"abc'), /TRUNCATED_JSON/);
});

test('parseAIJSON keeps genuine parsing and non-JSON errors distinct', () => {
  assert.throws(() => parseAIJSON('I cannot help with that.'), /No JSON object found/);
  assert.throws(() => parseAIJSON('{"claude": }'), error => error.message !== 'TRUNCATED_JSON');
});

test('diffLines marks unchanged, added, and removed lines', () => {
  const rows = diffLines('one\ntwo\nthree', 'one\nTWO\nthree\nfour');

  assert.deepStrictEqual(rows, [
    { type: 'same', text: 'one' },
    { type: 'del', text: 'two' },
    { type: 'add', text: 'TWO' },
    { type: 'same', text: 'three' },
    { type: 'add', text: 'four' }
  ]);
});

test('diffLines treats a first rewrite as a full replacement', () => {
  assert.deepStrictEqual(diffLines('', 'brand new prompt'), [
    { type: 'add', text: 'brand new prompt' }
  ]);
});

test('buildExportPayload captures answers, prompts, insights, and runtime', () => {
  const payload = buildExportPayload({
    rawInput: 'Build a recipe app',
    questions: [{ id: 'q1', question: 'Who is the audience?' }],
    answers: { q1: 'Home cooks' },
    prompts: { claude: 'a', chatgpt: 'b', gemini: 'c' },
    insights: { claude: ['xml'], chatgpt: [], gemini: [] },
    lastProvider: 'gemini',
    lastModel: 'gemini-3.8-flash'
  });

  assert.deepStrictEqual(payload.answers, [{ question: 'Who is the audience?', answer: 'Home cooks' }]);
  assert.deepStrictEqual(payload.runtime, { provider: 'gemini', model: 'gemini-3.8-flash' });
  assert.deepStrictEqual(payload.prompts, { claude: 'a', chatgpt: 'b', gemini: 'c' });
  assert.ok(Date.parse(payload.generatedAt));
});
