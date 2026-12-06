// Shared configuration and transport for the extension and model evaluation.
const PROVIDERS = {
  openai: { mode: 'cloud', model: 'gpt-4o', endpoint: 'https://api.openai.com/v1' },
  gemini: { mode: 'cloud', model: 'gemini-2.5-pro' },
  anthropic: { mode: 'cloud', model: 'claude-sonnet-4-6' },
  hosted: { mode: 'cloud' },
  ollama: { mode: 'local', model: 'qwen2.5vl:3b', endpoint: 'http://localhost:11434' },
  selfHosted: { mode: 'local', endpoint: 'http://localhost:8000/v1' }
};

function normalizeInference(config) {
  const provider = config.provider || 'openai';
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error('Select a supported provider.');
  const defaults = PROVIDERS[provider];
  if (config.mode && config.mode !== defaults.mode) throw new Error('Provider does not match the selected inference mode.');
  const mode = defaults.mode;
  const model = (config.model || defaults.model || '').trim();
  const apiKey = (config.apiKey || '').trim();
  if (!model || !/^[\w./:@-]+$/.test(model)) throw new Error('Enter a valid vision model name.');
  if (mode === 'cloud' && !apiKey) throw new Error('Enter an API key for the cloud provider.');
  let endpoint = defaults.endpoint;
  if (['hosted', 'ollama', 'selfHosted'].includes(provider)) {
    let url;
    try {
      url = new URL(config.endpoint || defaults.endpoint);
    } catch {
      throw new Error('Enter a valid server base URL.');
    }
    if (url.username || url.password || url.search || url.hash) {
      throw new Error('Use a base URL without credentials, query parameters, or a fragment.');
    }
    if (mode === 'cloud' && url.protocol !== 'https:') throw new Error('Cloud endpoints require HTTPS.');
    if (mode === 'local' && (!['http:', 'https:'].includes(url.protocol) ||
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      throw new Error('Local mode requires a loopback URL. Use an SSH tunnel for a remote GPU server.');
    }
    if (provider === 'ollama' && (url.pathname !== '/' || /(?:cloud|@)/i.test(model))) {
      throw new Error('Use the Ollama server root URL and a locally installed model tag.');
    }
    endpoint = url.href.replace(/\/+$/, '');
  }
  return { provider, mode, model, apiKey, endpoint };
}

function endpointPermission(config) {
  if (!['hosted', 'ollama', 'selfHosted'].includes(config.provider)) return null;
  const url = new URL(config.endpoint);
  return `${url.protocol}//${url.hostname}/*`;
}

function detectImageMediaType(b64) {
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  if (b64.startsWith('UklGR')) return 'image/webp';
  throw new Error('Unsupported image. Use PNG, JPEG, WebP, or GIF.');
}

async function requestInference(url, body, headers = {}) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120000)
    });
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error('Inference timed out. Try fewer pages or a faster model.');
    throw new Error('Could not connect to the inference server. Check its URL, permissions, and that it is running. Redirects are blocked.');
  }
  if (!response.ok) {
    const hints = {
      400: 'Check that the selected model accepts images and that the request fits its limits.',
      401: 'Check the API key.',
      403: 'Check the API key and server access settings.',
      404: 'Check the base URL and exact model name. For Ollama, pull the model first.',
      429: 'Check provider quota or wait and retry.'
    };
    throw new Error(`Inference server returned HTTP ${response.status}. ${hints[response.status] || 'Check the provider or server status.'}`);
  }
  try {
    return await response.json();
  } catch {
    throw new Error('Inference server returned a non-JSON response. Check the base URL.');
  }
}

async function callCompatibleModel(config, systemPrompt, prompt, images, maxTokens) {
  const headers = config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {};
  const system = { role: 'system', content: systemPrompt };
  if (config.provider === 'ollama') {
    // Ollama also serves cloud models. Require a locally installed vision model.
    const details = await requestInference(`${config.endpoint}/api/show`, { model: config.model }, headers);
    if (!details.capabilities?.includes('vision') || details.remote_host || details.remote_model ||
        !/^FROM\s+.*(?:sha256[:-]|blobs\/)/m.test(details.modelfile || '')) {
      throw new Error('Ollama model must be installed locally and support vision.');
    }
    const result = await requestInference(`${config.endpoint}/api/chat`, {
      model: config.model,
      messages: [system, { role: 'user', content: prompt, images }],
      format: 'json',
      stream: false,
      options: { temperature: 0.3, num_predict: maxTokens }
    }, headers);
    if (result.done_reason === 'length') throw new Error('Ollama response was truncated. Try fewer pages or another model.');
    return {
      content: result.message?.content,
      usage: { prompt_tokens: result.prompt_eval_count, completion_tokens: result.eval_count }
    };
  }

  const result = await requestInference(`${config.endpoint}/chat/completions`, {
    model: config.model,
    messages: [system, {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        ...images.map(image => ({
          type: 'image_url',
          image_url: { url: `data:${detectImageMediaType(image)};base64,${image}` }
        }))
      ]
    }],
    ...(config.provider === 'openai'
      ? { max_completion_tokens: maxTokens, response_format: { type: 'json_object' } }
      : { max_tokens: maxTokens })
  }, headers);
  const choice = result.choices?.[0];
  if (choice?.finish_reason && choice.finish_reason !== 'stop') {
    throw new Error('Model did not finish its response. Check the model, image limits, and output budget.');
  }
  return { content: choice?.message?.content, usage: result.usage };
}

function parseModelJSON(content) {
  if (typeof content === 'string') {
    const value = content.trim();
    const fenced = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    try {
      const result = JSON.parse(fenced ? fenced[1] : value);
      if (result && typeof result === 'object' && !Array.isArray(result)) return result;
    } catch {
      // Report a fixed message without exposing model output.
    }
  }
  throw new Error('Model did not return a valid JSON object. Try a different vision model.');
}
