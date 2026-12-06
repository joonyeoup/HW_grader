const $ = id => document.getElementById(id);
const labels = {
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic Claude',
  hosted: 'OpenAI-compatible (hosted Qwen and others)',
  ollama: 'Ollama',
  selfHosted: 'OpenAI-compatible (vLLM and others)'
};
const models = {
  openai: ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo'],
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash'],
  anthropic: ['claude-sonnet-4-6', 'claude-opus-4-7', 'claude-haiku-4-5-20251001'],
  ollama: ['qwen2.5vl:3b', 'qwen2.5vl:7b']
};
let profiles = {};
let activeProvider;
let answerKeyImages;

function readFields() {
  return {
    provider: activeProvider,
    model: $('model').value.trim(),
    endpoint: $('endpoint').value.trim(),
    apiKey: $('apiKey').value.trim()
  };
}

function showProvider(provider) {
  if (activeProvider) profiles[activeProvider] = readFields();
  activeProvider = provider;
  const config = { ...PROVIDERS[provider], ...profiles[provider] };
  $('endpointSection').hidden = !['hosted', 'selfHosted', 'ollama'].includes(provider);
  $('endpoint').value = config.endpoint || '';
  $('endpoint').placeholder = 'https://server.example/v1';
  $('model').value = config.model || '';
  $('modelOptions').replaceChildren(...(models[provider] || []).map(model => new Option(model, model)));
  $('apiKey').value = config.apiKey || '';
  $('apiKeyLabel').textContent = config.mode === 'cloud' ? 'API key (required)' : 'API key (optional)';
  $('modeHelp').textContent = config.mode === 'local'
    ? 'Submissions go to your loopback server or SSH tunnel.'
    : 'Submissions go to the selected cloud API. Requests may incur provider charges.';
}

function showMode(mode, selection) {
  $('mode').value = mode;
  $('provider').replaceChildren(...Object.keys(PROVIDERS)
    .filter(provider => PROVIDERS[provider].mode === mode)
    .map(provider => new Option(labels[provider], provider)));
  if (selection) $('provider').value = selection;
  showProvider($('provider').value);
}

function status(message, type) {
  $('statusMessage').textContent = message;
  $('statusMessage').className = `status ${type}`;
}

function displayAnswerKey(images) {
  $('answerKeyList').textContent = images?.length ? `${images.length} answer-key page(s)` : '';
}

async function readAnswerKey() {
  const files = Array.from($('answerKeyFiles').files);
  if ($('clearAnswerKey').checked) return null;
  if (!files.length) return answerKeyImages;
  return Promise.all(files.map(file => new Promise((resolve, reject) => {
    if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
      reject(new Error('Upload PNG, JPEG, WebP, or GIF answer-key images.'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read an answer-key image.'));
    reader.readAsDataURL(file);
  })));
}

function setBusy(busy) {
  $('saveButton').disabled = busy;
  $('testButton').disabled = busy;
}

async function updateSettings(testOnly) {
  try {
    const fields = readFields();
    const config = normalizeInference({ ...fields, mode: $('mode').value });
    const origin = endpointPermission(config);
    setBusy(true);
    // The permission dialog must open directly within the button's user gesture.
    if (origin && !(await chrome.permissions.request({ origins: [origin] }))) {
      throw new Error('Allow access to the selected server to continue.');
    }
    if (testOnly) {
      status('Sending a synthetic handwriting sample…', 'info');
      const result = await chrome.runtime.sendMessage({ action: 'testConnection', config });
      if (result?.error) throw new Error(result.error);
      if (!result?.model) throw new Error('Connection test did not finish. Retry after the model starts.');
      status(`${result.model} read the synthetic image correctly.`, 'success');
      return;
    }
    const images = await readAnswerKey();
    await chrome.storage.local.set({
      gradingSettings: {
        ...config,
        rubricText: $('rubricText').value.trim(),
        revision: crypto.randomUUID()
      },
      providerProfiles: { ...profiles, [fields.provider]: fields },
      answerKeyImages: images || null
    });
    answerKeyImages = images;
    $('answerKeyFiles').value = '';
    $('clearAnswerKey').checked = false;
    displayAnswerKey(images);
    status(`Saved ${config.mode === 'local' ? 'Local / Self-hosted' : 'Cloud API'} · ${config.model}`, 'success');
  } catch (error) {
    status(error.message, 'error');
  } finally {
    setBusy(false);
  }
}

$('mode').addEventListener('change', event => showMode(event.target.value));
$('provider').addEventListener('change', event => showProvider(event.target.value));
$('saveButton').addEventListener('click', () => updateSettings(false));
$('testButton').addEventListener('click', () => updateSettings(true));

(async () => {
  try {
    const migrated = await chrome.runtime.sendMessage({ action: 'migrateSettings' });
    if (migrated?.error) throw new Error(migrated.error);
    const saved = await chrome.storage.local.get(['gradingSettings', 'providerProfiles', 'answerKeyImages']);
    const { provider = 'openai', rubricText } = saved.gradingSettings || {};
    profiles = saved.providerProfiles || {};
    if (saved.gradingSettings) {
      const { model, endpoint, apiKey } = saved.gradingSettings;
      profiles[provider] = { model, endpoint, apiKey };
    }
    showMode(PROVIDERS[provider]?.mode || 'cloud', provider);
    $('rubricText').value = rubricText || '';
    answerKeyImages = saved.answerKeyImages;
    displayAnswerKey(answerKeyImages);
    setBusy(false);
  } catch {
    status('Could not load grading settings. Reload the extension and try again.', 'error');
  }
})();
