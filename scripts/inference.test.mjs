import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const root = new URL('../chrome-extension/', import.meta.url);
const scripts = await Promise.all(['inference.js', 'grading.js']
  .map(file => readFile(new URL(file, root), 'utf8')));
const image = (await readFile(new URL('fixtures/sum-correct.png', root))).toString('base64');
const question = '1: Add 2 and 3';
const rubric = [{ label: 'Correct', points: '+1' }];
const syntheticGrade = {
  sectionFound: question,
  rubricItemIndexes: [0],
  reasoning: 'The handwritten sum is correct.',
  comment: '',
  needsReview: false
};

function engine(fetch) {
  const context = vm.createContext({ fetch, URL, AbortSignal });
  scripts.forEach(script => vm.runInContext(script, context));
  return vm.runInContext('({ normalizeInference, gradeWithModel, validateGrade })', context);
}

test('cloud mode sends vision content only to its configured HTTPS endpoint', async () => {
  const { normalizeInference, gradeWithModel } = engine(async (url, request) => {
    assert.equal(url, 'https://example.com/compatible/v1/chat/completions');
    assert.equal(request.headers.Authorization, 'Bearer test-key');
    assert.equal(request.redirect, 'error');
    const { messages } = JSON.parse(request.body);
    assert.equal(messages[1].content[1].image_url.url, `data:image/png;base64,${image}`);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(syntheticGrade) } }] });
  });
  const config = normalizeInference({ mode: 'cloud', provider: 'hosted', model: 'qwen-vl', apiKey: 'test-key',
    endpoint: 'https://example.com/compatible/v1' });
  const result = await gradeWithModel(config, question, rubric, '', [image], [image], false);
  assert.equal(result.rubricItemIndexes[0], 0);
  assert.equal(result.warnings.length, 0);
});

test('legacy OpenAI config retains the official provider and key', () => {
  const { normalizeInference } = engine();
  const config = normalizeInference({ apiKey: 'legacy-key', model: 'gpt-4o' });
  assert.equal(config.provider, 'openai');
  assert.equal(config.apiKey, 'legacy-key');
  assert.equal(config.endpoint, 'https://api.openai.com/v1');
});

test('Ollama requires a local vision model and sends base64 without credentials', async () => {
  const calls = [];
  const { normalizeInference, gradeWithModel } = engine(async (url, request) => {
    calls.push(url);
    assert.equal(request.headers.Authorization, undefined);
    const body = JSON.parse(request.body);
    if (url.endsWith('/api/show')) {
      return Response.json({ capabilities: ['vision'], modelfile: 'FROM /models/blobs/sha256-abc' });
    }
    assert.equal(body.messages[1].images[0], image);
    return Response.json({ message: { content: JSON.stringify(syntheticGrade) } });
  });
  const config = normalizeInference({ provider: 'ollama' });
  await gradeWithModel(config, question, rubric, '', [], [image], false);
  assert.deepEqual(calls, ['http://localhost:11434/api/show', 'http://localhost:11434/api/chat']);
});

test('local mode rejects cloud endpoints and makes no fallback after inference failure', async () => {
  const calls = [];
  const { normalizeInference, gradeWithModel } = engine(async (url, request) => {
    calls.push(url);
    assert.equal(request.redirect, 'error');
    throw new TypeError('fetch failed');
  });
  assert.throws(() => normalizeInference({
    provider: 'selfHosted', model: 'qwen-vl', endpoint: 'https://example.com/v1'
  }), /loopback/);
  const config = normalizeInference({ provider: 'selfHosted', model: 'qwen-vl' });
  await assert.rejects(gradeWithModel(config, question, rubric, '', [], [image], false), /Could not connect/);
  assert.deepEqual(calls, ['http://localhost:8000/v1/chat/completions']);
});

test('invalid responses fail and ambiguous results require manual review', () => {
  const { validateGrade } = engine();
  const validate = fields => validateGrade(JSON.stringify({ ...syntheticGrade, ...fields }), rubric, question, false);
  assert.throws(() => validate({ rubricItemIndexes: [1] }), /invalid or duplicate/);
  assert.throws(() => validate({ rubricItemIndexes: [0, 0] }), /invalid or duplicate/);
  assert.throws(() => validate({ rubricItemIndexes: ['0'] }), /invalid or duplicate/);
  assert.throws(() => validate({ reasoning: '' }), /incomplete/);
  assert.equal(validate({ needsReview: true }).warnings.length, 1);
  assert.equal(validate({ sectionFound: '2: Add 3 and 4' }).warnings.length, 1);
  assert.equal(validate({ rubricItemIndexes: [] }).warnings.length, 1);
});
