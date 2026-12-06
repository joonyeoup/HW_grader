importScripts('inference.js', 'grading.js');

let migration;
function migrateSettings() {
  if (!migration) {
    migration = (async () => {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      const saved = await chrome.storage.local.get('gradingSettings');
      if (!saved.gradingSettings) {
        const legacy = await chrome.storage.sync.get(['apiKey', 'rubricText', 'provider', 'model']);
        if (Object.keys(legacy).length) {
          await chrome.storage.local.set({ gradingSettings: { ...legacy, revision: crypto.randomUUID() } });
        }
      }
      await chrome.storage.sync.remove(['apiKey', 'rubricText', 'provider', 'model']);
    })().catch(error => {
      migration = undefined;
      throw error;
    });
  }
  return migration;
}

async function getSettings() {
  await migrateSettings();
  const saved = await chrome.storage.local.get(['gradingSettings', 'answerKeyImages']);
  return {
    ...saved,
    inference: normalizeInference(saved.gradingSettings || {})
  };
}

async function verifyPermission(config) {
  const origin = endpointPermission(config);
  if (origin && !(await chrome.permissions.contains({ origins: [origin] }))) {
    throw new Error('Allow access to this inference server from the extension settings.');
  }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const settingsPage = sender.url === chrome.runtime.getURL('popup.html');
  const handlers = {
    ping: async () => ({ status: 'ok' }),
    migrateSettings: async () => { if (settingsPage) await migrateSettings(); return {}; },
    gradingStatus: async () => {
      const { gradingSettings, inference, answerKeyImages } = await getSettings();
      await verifyPermission(inference);
      return {
        revision: gradingSettings?.revision,
        mode: inference.mode,
        model: inference.model,
        hasAnswerKey: Boolean(answerKeyImages?.length)
      };
    },
    gradeSubmission: () => handleGradingRequest(request.data),
    testConnection: () => {
      if (!settingsPage) throw new Error('Run the connection test from extension settings.');
      return testConnection(request.config);
    }
  };
  if (!Object.hasOwn(handlers, request.action)) return false;
  Promise.resolve().then(handlers[request.action]).then(sendResponse, error => {
    sendResponse({ error: error.message });
  });
  return true;
});

async function handleGradingRequest({ submissionData, rubricItems, question, revision }) {
  const { gradingSettings, inference, answerKeyImages } = await getSettings();
  if (revision !== gradingSettings?.revision) throw new Error('Settings changed. Restart grading to use the new inference settings.');
  await verifyPermission(inference);

  const imageInputs = submissionData.images || [];
  if (submissionData.noSubmission && imageInputs.length === 0) {
    const matches = rubricItems.map((item, index) => /no (submission|selection)/i.test(item.label) ? index : -1)
      .filter(index => index !== -1);
    if (matches.length !== 1) throw new Error('No pages were selected and there is no unique matching rubric item. Review manually.');
    return {
      rubricItemIndexes: matches,
      reasoning: 'Gradescope reports that no pages were selected.',
      comment: '',
      warnings: []
    };
  }
  if (!imageInputs.length || imageInputs.length < submissionData.totalPages) {
    throw new Error('Could not capture all submission pages. Open the submission and retry.');
  }
  const images = await Promise.all(imageInputs.map(async image => {
    if (typeof image === 'string') return image;
    if (image.type === 'base64' && image.data) return image.data;
    if (image.type === 'url') return fetchImageAsBase64(image.url);
    throw new Error('A submission page could not be read. Retry after Gradescope loads.');
  }));

  const isPaperMode = submissionData.totalPages > 1 || images.length > 1;
  return gradeWithModel(inference, question, rubricItems, gradingSettings.rubricText, answerKeyImages, images, isPaperMode);
}

async function fetchImageAsBase64(url) {
  const source = new URL(url);
  const host = source.hostname;
  if (source.protocol !== 'https:' ||
      !(['www.gradescope.com', 'gradescope.com'].includes(host) ||
        /\\.s3(?:-us-west-2)?\\.amazonaws\\.com$/.test(host))) {
    throw new Error('Unexpected image location. Reload the original Gradescope submission.');
  }
  try {
    const response = await fetch(source, { credentials: 'omit', redirect: 'error' });
    if (!response.ok) throw new Error();
    return await blobToBase64(await response.blob());
  } catch {
    throw new Error('Could not download a submission page. Reload Gradescope and retry.');
  }
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function testConnection(raw) {
  const config = normalizeInference(raw);
  await verifyPermission(config);
  const sample = await fetch(chrome.runtime.getURL('fixtures/sum-correct.png'));
  const { content } = await callModel(config, 'Read the image. Return only a JSON object.',
    'What single digit is handwritten after the equals sign? Return {"digit": "<digit>"}.', [
      await blobToBase64(await sample.blob())
    ], 1024);
  if (String(parseModelJSON(content).digit) !== '5') {
    throw new Error('The model did not read the synthetic vision sample correctly. Check that the model supports images.');
  }
  return { mode: config.mode, model: config.model };
}

chrome.runtime.onInstalled.addListener(details => {
  migrateSettings().catch(() => {});
  if (details.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('popup.html') });
});
