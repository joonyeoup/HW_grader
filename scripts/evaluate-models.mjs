import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const extension = new URL('../chrome-extension/', import.meta.url);
const context = vm.createContext({ fetch, URL, AbortSignal });
for (const script of ['inference.js', 'grading.js']) {
  vm.runInContext(await readFile(new URL(script, extension), 'utf8'), context, { filename: script });
}
const normalizeInference = vm.runInContext('normalizeInference', context);
const gradeWithModel = vm.runInContext('gradeWithModel', context);

const rubric = [
  { label: 'Correct sum', points: '+1' },
  { label: 'Incorrect sum', points: '+0' }
];
const cases = [
  { question: '1: Add 2 and 3', key: 'sum-correct', submission: 'sum-correct', expected: 0 },
  { question: '1: Add 2 and 3', key: 'sum-correct', submission: 'sum-incorrect', expected: 1 },
  { question: '2: Add 3 and 4', key: 'sum-seven', submission: 'sum-seven', expected: 0 }
];
const image = async name => (await readFile(new URL(`fixtures/${name}.png`, extension))).toString('base64');
const fixtures = await Promise.all(cases.map(async item => ({
  ...item, answerImage: await image(item.key), submissionImage: await image(item.submission)
})));

if (!process.argv[2]) {
  console.error('Usage: node [--env-file=.env] scripts/evaluate-models.mjs model-configs.json');
  process.exit(1);
}

const definitions = JSON.parse(await readFile(process.argv[2], 'utf8'));
if (!Array.isArray(definitions) || !definitions.length) throw new Error('Provide a nonempty array of model configurations.');
let failed = false;
for (const definition of definitions) {
  const { apiKeyEnv, inputUsdPerMillion, outputUsdPerMillion } = definition;
  const rates = [inputUsdPerMillion, outputUsdPerMillion];
  if (rates.some(rate => rate !== undefined && (!Number.isFinite(rate) || rate < 0))) {
    throw new Error('Token prices must be nonnegative USD values per million tokens.');
  }
  const config = normalizeInference({ ...definition, apiKey: apiKeyEnv ? process.env[apiKeyEnv] : '' });
  const samples = [];
  for (const fixture of fixtures) {
    const start = performance.now();
    try {
      const result = await gradeWithModel(config, fixture.question, rubric,
        'This one-point question awards either one point for the correct sum or zero for an incorrect sum. Select exactly one item.',
        [fixture.answerImage], [fixture.submissionImage], false);
      const { warnings, usage, rubricItemIndexes: selected } = result;
      const input = usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokenCount;
      const output = usage?.completion_tokens ?? usage?.output_tokens ??
        (usage?.candidatesTokenCount === undefined ? undefined : usage.candidatesTokenCount + (usage.thoughtsTokenCount || 0));
      const accepted = !warnings.length && selected.length === 1;
      const expected = fixture.expected;
      samples.push({
        id: fixture.submission,
        latencyMs: Math.round(performance.now() - start),
        agreement: accepted ? selected[0] === expected : null,
        absoluteScoreError: accepted ? Math.abs(Number(rubric[selected[0]].points) - Number(rubric[expected].points)) : null,
        ...(accepted ? {} : { manualReview: warnings.length ? warnings : ['Expected one rubric choice.'] }),
        inputTokens: input ?? null,
        outputTokens: output ?? null,
        estimatedCostUsd: config.mode === 'local' && !rates.some(rate => rate !== undefined) ? 0 :
          rates.every(Number.isFinite) && Number.isFinite(input) && Number.isFinite(output)
            ? (input * rates[0] + output * rates[1]) / 1e6 : null
      });
    } catch (error) {
      failed = true;
      samples.push({ id: fixture.submission, latencyMs: Math.round(performance.now() - start), error: error.message });
    }
  }
  const scored = samples.filter(sample => sample.agreement === true || sample.agreement === false);
  const costed = samples.filter(sample => Number.isFinite(sample.estimatedCostUsd));
  const mean = (values, key) => values.length ? values.reduce((sum, value) => sum + value[key], 0) / values.length : null;
  console.log(JSON.stringify({
    provider: config.provider,
    model: config.model,
    attempted: samples.length,
    scored: scored.length,
    errors: samples.filter(sample => sample.error).length,
    exactRubricAgreement: scored.length ? scored.filter(sample => sample.agreement).length / scored.length : null,
    meanAbsoluteScoreError: mean(scored, 'absoluteScoreError'),
    meanLatencyMs: mean(samples, 'latencyMs'),
    meanEstimatedCostUsd: mean(costed, 'estimatedCostUsd'),
    samples
  }, null, 2));
}
if (failed) process.exitCode = 1;
