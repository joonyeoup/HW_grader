/**
 * Gradescope AI Grader - Content Script
 * Injects UI and automates grading workflow
 */


// State management
let isGrading = false;
let isPaused = false;

// Main initialization
function init() {
  // Check if we're on a grading page
  if (!isGradingPage()) {
    return;
  }


  // Wait for page to fully load
  setTimeout(() => {
    injectAIGraderButton();
    setupKeyboardShortcuts();
  }, 1000);
}

// Check if we're on the grading interface
function isGradingPage() {
  const url = window.location.href;
  return url.includes('/submissions/') && url.includes('/grade') &&
         (document.querySelector('.rubricItem--pointsAndDescription') ||
          document.querySelector('[class*="rubricItem"]') ||
          document.querySelector('.rubricField'));
}

// Inject the "AI Grade All" button
function injectAIGraderButton() {
  // Find the right panel - look for the container with rubric items
  const rubricPanel = document.querySelector('.rubricItem--pointsAndDescription')?.parentElement?.parentElement ||
                      document.querySelector('[class*="rubricItem"]')?.parentElement?.parentElement ||
                      document.querySelector('[class*="sidebar"]') ||
                      document.querySelector('.row')?.querySelector('.col-md-4');

  if (!rubricPanel) {
    return;
  }


  // Create button container
  const container = document.createElement('div');
  container.id = 'ai-grader-container';
  container.innerHTML = `
    <div class="ai-grader-panel">
      <button id="ai-grade-button" class="ai-grade-btn">
        <span class="icon">🤖</span>
        <span class="text">AI Grade All</span>
      </button>
      <button id="ai-pause-button" class="ai-pause-btn" style="display: none;">
        <span class="icon">⏸️</span>
        <span class="text">Pause</span>
      </button>
      <div id="ai-grader-progress" class="progress-container" style="display: none;">
        <div class="progress-bar">
          <div class="progress-fill" style="width: 0%"></div>
        </div>
        <div class="progress-text">Ready</div>
      </div>
      <div id="ai-grader-mode" class="status-text"></div>
      <div id="ai-grader-status" class="status-text" role="status"></div>
    </div>
  `;

  // Insert at the top of the rubric panel
  rubricPanel.insertBefore(container, rubricPanel.firstChild);

  // Add event listeners
  document.getElementById('ai-grade-button').addEventListener('click', startAIGrading);
  document.getElementById('ai-pause-button').addEventListener('click', pauseAIGrading);

}

// Setup keyboard shortcuts
function setupKeyboardShortcuts() {
  document.addEventListener('keydown', (e) => {
    // Ctrl+Shift+G to start grading
    if (e.ctrlKey && e.shiftKey && e.key === 'G') {
      e.preventDefault();
      startAIGrading();
    }
    // Ctrl+Shift+P to pause
    if (e.ctrlKey && e.shiftKey && e.key === 'P') {
      e.preventDefault();
      pauseAIGrading();
    }
  });
}

// Start AI grading workflow
async function startAIGrading() {
  if (isGrading) {
    updateStatus('Already grading...', 'warning');
    return;
  }

  isGrading = true;
  isPaused = false;
  const gradeButton = document.getElementById('ai-grade-button');
  const pauseButton = document.getElementById('ai-pause-button');
  gradeButton.style.display = 'none';
  pauseButton.style.display = 'inline-block';

  try {
    const config = await chrome.runtime.sendMessage({ action: 'gradingStatus' });
    if (config?.error) throw new Error(config.error);
    if (!config?.revision) throw new Error('Save inference settings from the extension popup first.');
    if (!config.hasAnswerKey && !confirm('No answer key is configured. Continue with the rubric alone?')) {
      updateStatus('Grading stopped.', 'warning');
      return;
    }
    document.getElementById('ai-grader-progress').style.display = 'block';
    document.getElementById('ai-grader-mode').textContent =
      `${config.mode === 'local' ? 'Local / Self-hosted' : 'Cloud API'} · ${config.model}`;
    await runGradingLoop(config);
  } catch (error) {
    const message = error.message.includes('Extension context invalidated')
      ? 'The extension was reloaded. Refresh Gradescope and try again.'
      : error.message;
    updateStatus(`Grading stopped. ${message}`, 'error');
  } finally {
    isGrading = false;
    gradeButton.style.display = 'inline-block';
    pauseButton.style.display = 'none';
  }
}

function pauseAIGrading() {
  if (!isGrading) return;
  isPaused = true;
  const review = document.getElementById('ai-grader-review');
  if (review?.open) review.close('stop');
  updateStatus('Grading stopped. Start again to resume.', 'warning');
}

async function runGradingLoop(config) {
  const question = getCurrentQuestion();
  if (!question) throw new Error('Could not detect the current question.');
  const totalStudents = await getTotalStudents();
  let reviewed = 0;
  let applied = 0;
  updateProgress(0, totalStudents);

  for (let i = 0; i < totalStudents; i++) {
    if (isPaused) return;
    updateStatus(`Preparing suggestion ${i + 1}/${totalStudents}…`);
    const submissionUrl = location.href;
    const submissionData = await extractSubmissionData();
    if (isPaused) return;
    const rubric = extractRubricItems();
    if (!rubric.length) throw new Error('No rubric items found.');
    const currentImage = findCurrentPageImage();
    const currentSrc = currentImage?.src;
    const rubricState = items => JSON.stringify(items.map(({ label, points, element }) =>
      [label, points, rubricItemSelected(element)]));
    const initialState = rubricState(rubric);
    const sameSubmission = () => {
      const image = findCurrentPageImage();
      return location.href === submissionUrl && getCurrentQuestion() === question &&
        (currentSrc ? image?.src === currentSrc : image === currentImage);
    };
    if (!sameSubmission()) throw new Error('The submission changed during capture. Restart grading.');

    const result = await gradeSubmission(submissionData, rubric, question, config);
    if (isPaused) return;
    if (!sameSubmission() || rubricState(extractRubricItems()) !== initialState) {
      throw new Error('The submission or rubric changed while the model was working. Restart grading.');
    }
    const indexes = result.rubricItemIndexes;
    const proposed = new Set(indexes);
    const warnings = [...result.warnings];
    if (rubric.some((item, index) => rubricItemSelected(item.element) && !proposed.has(index))) {
      warnings.push('This submission already has different rubric selections. Review it manually.');
    }
    const comment = result.comment;
    const commentField = findCommentTextarea();
    const existingComment = commentField?.value?.trim();
    if (comment && !commentField) {
      warnings.push('The student comment field is unavailable. Review this submission manually.');
    } else if (comment && existingComment && existingComment !== comment) {
      warnings.push('This submission already has a different comment. Review it manually.');
    }

    const decision = await reviewSuggestion(question, rubric, result, comment, warnings);
    if (isPaused || decision === 'stop') {
      updateStatus('Grading stopped.', 'warning');
      return;
    }
    if (!sameSubmission() || rubricState(extractRubricItems()) !== initialState) {
      throw new Error('The submission or rubric changed during review. Restart grading.');
    }
    if (decision === 'approve') {
      const rubricDefinition = items => JSON.stringify(items.map(({ label, points }) => [label, points]));
      const reviewedDefinition = rubricDefinition(rubric);
      for (const index of indexes) {
        const currentRubric = extractRubricItems();
        if (!sameSubmission() || rubricDefinition(currentRubric) !== reviewedDefinition) {
          throw new Error('The submission or rubric changed while applying the grade.');
        }
        await selectRubricItem(index);
      }
      if (!sameSubmission()) throw new Error('The submission changed while applying the grade.');
      if (comment && (findCommentTextarea()?.value?.trim() !== existingComment ||
          !await writeStudentComment(comment, sameSubmission))) {
        throw new Error('Rubric selections were applied, but the comment could not be saved. Check this submission.');
      }
      applied++;
      await sleep(5000);
    }
    reviewed++;
    updateProgress(reviewed, totalStudents);
    if (i < totalStudents - 1) {
      if (isPaused) return;
      if (!sameSubmission()) throw new Error('The current submission changed before advancing.');
      await clickNextButton();
      await waitForNewSubmission(submissionUrl, currentSrc);
    }
  }
  updateStatus(`Reviewed ${reviewed} suggestions. Applied ${applied} grades.`, 'success');
}

function reviewSuggestion(question, rubric, result, comment, warnings) {
  const dialog = document.createElement('dialog');
  dialog.id = 'ai-grader-review';
  const addText = (tag, text) => {
    const element = document.createElement(tag);
    element.textContent = text;
    dialog.append(element);
    return element;
  };
  addText('h2', 'Review proposed grade').id = 'ai-grader-review-heading';
  dialog.setAttribute('aria-labelledby', 'ai-grader-review-heading');
  addText('p', question);
  const list = addText('ul', '');
  for (const index of result.rubricItemIndexes) {
    const item = document.createElement('li');
    item.textContent = `${rubric[index].label} (${rubric[index].points} points)`;
    list.append(item);
  }
  addText('p', result.reasoning);
  if (comment) addText('p', `Comment to student: ${comment}`);
  for (const warning of warnings) addText('p', warning).className = 'ai-grader-review-warning';

  let decision = 'stop';
  for (const [value, label] of [['stop', 'Stop'], ['skip', 'Skip submission'], ['approve', 'Approve and apply']]) {
    const button = addText('button', label);
    button.type = 'button';
    if (value === 'stop') button.autofocus = true;
    if (value === 'approve') button.disabled = warnings.length > 0 || !result.rubricItemIndexes.length;
    button.addEventListener('click', event => {
      if (event.isTrusted && dialog.open && !button.disabled) {
        decision = value;
        dialog.close();
      }
    });
  }
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(decision);
    }, { once: true });
    dialog.showModal();
  });
}

// Extract current question from dropdown
function getCurrentQuestion() {

  // Strategy 1: Look for select dropdown
  const dropdowns = document.querySelectorAll('select');

  for (let i = 0; i < dropdowns.length; i++) {
    const dropdown = dropdowns[i];
    const selectedOption = dropdown.options[dropdown.selectedIndex];
    const text = selectedOption?.text || selectedOption?.value || '';

    // Check if this looks like a question (e.g., "3: Exercise 2" or "1: Statement")
    if (text.match(/^\d+:\s*.+/)) {
      return text.trim();
    }
  }

  // Strategy 2: Look for role="combobox"
  const comboboxes = document.querySelectorAll('[role="combobox"]');

  for (let i = 0; i < comboboxes.length; i++) {
    const combobox = comboboxes[i];
    const text = combobox.textContent.trim();

    if (text.match(/^\d+:\s*.+/)) {
      return text.trim();
    }
  }

  // Strategy 3: Look for any element with pattern "N: Text"
  const allElements = document.querySelectorAll('*');
  const candidates = [];

  for (const el of allElements) {
    // Only check elements with few or no children (leaf nodes)
    if (el.children.length <= 2) {
      const text = el.textContent.trim();
      // Match pattern like "3: Exercise 2" or "1: Statement"
      if (text.match(/^\d+:\s*.+$/) && text.length < 100) {
        candidates.push({ element: el, text: text });
      }
    }
  }

  // Prefer candidates that are in visible, prominent locations
  // (e.g., near the top, larger font, inside headings)
  for (const candidate of candidates) {
    const el = candidate.element;
    const computedStyle = window.getComputedStyle(el);
    const fontSize = parseFloat(computedStyle.fontSize);
    const isVisible = computedStyle.display !== 'none' && computedStyle.visibility !== 'hidden';

    // Prefer larger font sizes (headings) and visible elements
    if (isVisible && fontSize > 12) {
      return candidate.text;
    }
  }

  // If no good candidates, just return the first one
  if (candidates.length > 0) {
    return candidates[0].text;
  }

  return null;
}

// Extract rubric items from the page
function extractRubricItems() {
  const items = [];
  const seenContainers = new Set();

  // The wildcard selector also matches inner elements of each rubric item
  // (drag handle, description, points). We dedupe by the toggle button so
  // each real rubric item appears exactly once and we don't log spurious
  // warnings for the inner sub-elements.
  const rubricContainers = document.querySelectorAll('.rubricItem--pointsAndDescription, [class*="rubricItem"]');

  rubricContainers.forEach((container) => {
    const toggleButton = container.querySelector('.rubricItem--key, button.rubricItem--key');
    if (!toggleButton) return; // Sub-element of a rubric item, not a real one
    if (seenContainers.has(toggleButton)) return; // Already recorded via outer container
    seenContainers.add(toggleButton);

    const pointsButton = container.querySelector('.rubricField-points, button[class*="rubricField"]');
    if (!pointsButton) return;
    const points = pointsButton.textContent.trim();

    const descElement = container.querySelector('.rubricField-description, [class*="description"]');
    const label = descElement?.textContent.trim() || 'Unknown';

    items.push({
      index: items.length,
      element: toggleButton,
      container,
      pointsButton,
      points,
      label,
      fullText: container.textContent.trim()
    });
  });

  return items;
}

// Get total number of students
async function getTotalStudents() {
  // Look for "X of Y graded" text (from the screenshot: "0 of 101 graded")
  const gradedText = Array.from(document.querySelectorAll('*')).find(el =>
    el.textContent.match(/\d+\s+of\s+\d+\s+graded/i)
  );

  if (gradedText) {
    const match = gradedText.textContent.match(/of\s+(\d+)\s+graded/i);
    if (match) {
      return parseInt(match[1]);
    }
  }

  // Fallback: look for any "X of Y" pattern
  const ofPattern = Array.from(document.querySelectorAll('*')).find(el =>
    el.textContent.match(/\d+\s+of\s+\d+/i) && el.children.length === 0
  );

  if (ofPattern) {
    const match = ofPattern.textContent.match(/of\s+(\d+)/i);
    if (match) {
      return parseInt(match[1]);
    }
  }

  // When the assignment count cannot be verified, review only the current submission.
  return 1;
}

// Detect "page X of Y" indicator — Gradescope shows e.g. "Q1 page 1 of 10"
function getPageInfo() {
  const allElements = document.querySelectorAll('*');
  for (const el of allElements) {
    if (el.children.length > 2) continue;
    const text = (el.textContent || '').trim();
    if (text.length > 80) continue;
    const match = text.match(/page\s+(\d+)\s+of\s+(\d+)/i);
    if (match) {
      return { current: parseInt(match[1]), total: parseInt(match[2]) };
    }
  }
  return null;
}

// Dispatch a single key (Gradescope listens for J/K to navigate pages)
function dispatchKeyPress(key, keyCode) {
  let code;
  if (/^[a-zA-Z]$/.test(key)) code = `Key${key.toUpperCase()}`;
  else if (/^\d$/.test(key)) code = `Digit${key}`;
  else code = key;

  const target = document.activeElement && document.activeElement.tagName !== 'INPUT' &&
                 document.activeElement.tagName !== 'TEXTAREA'
    ? document.activeElement
    : document.body;

  for (const eventType of ['keydown', 'keypress', 'keyup']) {
    target.dispatchEvent(new KeyboardEvent(eventType, {
      key, code, keyCode, which: keyCode,
      bubbles: true, cancelable: true, view: window
    }));
  }
}

// Find the largest visible image element — that's the current page
function findCurrentPageImage() {
  const selectors = [
    'img[src*="submission"]',
    'img[src*="page"]',
    'img[src*="blob"]',
    'img.page-image',
    '[class*="pageImage"]',
    'canvas'
  ];
  let bestImg = null;
  let bestSize = 0;
  for (const selector of selectors) {
    const found = document.querySelectorAll(selector);
    for (const img of found) {
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w < 300 || h < 300) continue;
      const size = w * h;
      if (size > bestSize) { bestSize = size; bestImg = img; }
    }
  }
  return bestImg;
}

// Convert an image element to base64 with the standard fallback chain
async function captureImageAsBase64(img) {
  if (!img) return null;
  if (img.tagName === 'CANVAS') {
    try {
      return { type: 'base64', data: img.toDataURL('image/png').split(',')[1] };
    } catch (e) {
      return null;
    }
  }
  if (img.tagName !== 'IMG' || !img.src) return null;

  try {
    const base64 = await fetchAndConvertImage(img.src);
    return { type: 'base64', data: base64 };
  } catch (e1) {
    try {
      const base64 = await imageUrlToBase64ViaPageContext(img.src);
      return { type: 'base64', data: base64 };
    } catch (e2) {
      try {
        const base64 = await imageToBase64(img);
        return { type: 'base64', data: base64 };
      } catch (e3) {
        return {
          type: 'url',
          url: img.src,
          width: img.naturalWidth || img.width,
          height: img.naturalHeight || img.height
        };
      }
    }
  }
}

// Press K (next page) and return the new image element if the page advanced,
// or null if K had no effect (we're at the last page or the submission is
// genuinely single-page). Used to probe for hidden multi-page submissions
// when Gradescope omits the "page X of Y" indicator.
async function tryAdvanceToNextPage(previousSrc, timeoutMs = 2500) {
  dispatchKeyPress('k', 75);
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await sleep(150);
    const img = findCurrentPageImage();
    if (img && img.src && img.src !== previousSrc) {
      if (img.tagName === 'IMG' && !img.complete) {
        await new Promise(resolve => {
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
          setTimeout(done, 1500);
        });
      }
      return img;
    }
  }
  return null;
}

// Require a change in submission identity before reusing the page.
async function waitForNewSubmission(previousUrl, previousSrc) {
  const deadline = Date.now() + 7000;
  await sleep(500);
  while (Date.now() < deadline) {
    const image = findCurrentPageImage();
    const pageInfo = getPageInfo();
    if (location.href !== previousUrl &&
        (findNoPagesSelectedMessage() || (image?.src && image.src !== previousSrc &&
         image.complete && (!pageInfo || pageInfo.current === 1)))) return;
    await sleep(200);
  }
  throw new Error('Could not confirm the next submission loaded. Navigate to it and restart.');
}

// Wait for the page image to change after a navigation key press
async function waitForPageImageChange(previousSrc, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const img = findCurrentPageImage();
    if (img && img.src && img.src !== previousSrc) {
      if (img.tagName === 'IMG' && !img.complete) {
        await new Promise(resolve => {
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
          setTimeout(done, 1500);
        });
      }
      return img;
    }
    await sleep(150);
  }
  return null;
}

// Helper: scan DOM for the "did not select any pages" filler message
function findNoPagesSelectedMessage() {
  return Array.from(document.querySelectorAll('*')).find(el => {
    const text = el.childElementCount === 0 ? el.textContent.toLowerCase() : '';
    return text.includes('did not select any pages for this question') ||
           text.includes("didn't select any pages for this question");
  });
}

// Extract current student's submission data — handles multi-page papers
async function extractSubmissionData() {

  // Wait for the page state to settle. After clicking "Next student",
  // Gradescope can briefly show neither the page indicator NOR the filler
  // message, and the previous student's image may still be in the DOM.
  // We retry up to ~3 seconds for ANY definitive signal: filler message
  // OR a "page X of Y" indicator.
  let noSelectionMessage = null;
  let pageInfo = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    noSelectionMessage = findNoPagesSelectedMessage();
    pageInfo = getPageInfo();
    if (noSelectionMessage || pageInfo) break;
    await sleep(400);
  }

  if (noSelectionMessage) {
    return {
      images: [],
      noSubmission: true,
      totalPages: 0
    };
  }

  const totalPages = pageInfo?.total || 1;

  const submissionImages = [];

  if (totalPages > 1) {
    // Multi-page submission: walk every page using K (next) / J (prev)

    // Rewind to page 1 first
    let safety = totalPages + 5;
    while (safety-- > 0) {
      const info = getPageInfo();
      if (!info || info.current === 1) break;
      const prevImg = findCurrentPageImage();
      const prevSrc = prevImg?.src;
      dispatchKeyPress('j', 74);
      await sleep(400);
      if (prevSrc) await waitForPageImageChange(prevSrc, 2500);
    }
    await sleep(600);

    for (let p = 1; p <= totalPages; p++) {
      if (getPageInfo()?.current !== p) throw new Error('Could not confirm the submission page number.');
      const img = findCurrentPageImage();
      const captured = await captureImageAsBase64(img);
      if (!captured) throw new Error('Could not capture a submission page.');
      submissionImages.push(captured);

      if (p < totalPages) {
        const currentSrc = img?.src;
        dispatchKeyPress('k', 75);
        await sleep(500);
        if (!currentSrc || !await waitForPageImageChange(currentSrc, 4000)) {
          throw new Error('Could not confirm that the next page loaded.');
        }
      }
    }
  } else {
    // Single-page mode (or page indicator was missing). We can't trust
    // totalPages = 1 — Gradescope sometimes hides the indicator even for
    // multi-page submissions. So: capture the visible page, then PROBE
    // by pressing K. If K advances to a new image, we're actually multi-page
    // and just got an unreliable indicator; keep capturing until K stops
    // advancing.

    // Wait for an image to appear
    let firstImg = findCurrentPageImage();
    for (let attempt = 0; attempt < 4 && !firstImg; attempt++) {
      await sleep(700);
      firstImg = findCurrentPageImage();
    }

    if (firstImg) {
      const captured = await captureImageAsBase64(firstImg);
      if (!captured) throw new Error('Could not capture the visible submission page.');
      submissionImages.push(captured);

      // Probe for additional pages — handles the case where the
      // "page X of Y" indicator is missing despite a multi-page submission.
      const seenSrcs = new Set([firstImg.src]);
      let currentSrc = firstImg.src;
      let safety = 30;
      while (safety-- > 0) {
        const nextImg = await tryAdvanceToNextPage(currentSrc, 2000);
        if (!nextImg || !nextImg.src) break;
        if (seenSrcs.has(nextImg.src)) break; // Wrapped around
        seenSrcs.add(nextImg.src);

        const cap = await captureImageAsBase64(nextImg);
        if (!cap) throw new Error('Could not capture a submission page.');
        submissionImages.push(cap);
        currentSrc = nextImg.src;
      }

      if (safety < 0) throw new Error('Could not confirm all submission pages were captured.');
    }
  }

  if (!submissionImages.length) await sleep(500);
  return {
    images: submissionImages,
    noSubmission: !submissionImages.length && Boolean(findNoPagesSelectedMessage()),
    totalPages
  };
}

// Inject the converter script once on page load
let converterScriptInjected = false;

function injectImageConverterScript() {
  if (converterScriptInjected) return;

  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('inject-image-converter.js');
  script.onload = function() {
    this.remove();
  };
  script.onerror = () => { converterScriptInjected = false; script.remove(); };
  (document.head || document.documentElement).appendChild(script);
  converterScriptInjected = true;
}

// Helper: Use injected script to convert image in page context
async function imageUrlToBase64ViaPageContext(imageUrl) {
  // Ensure converter script is injected
  injectImageConverterScript();

  // Wait a bit for script to be ready
  await new Promise(resolve => setTimeout(resolve, 100));

  return new Promise((resolve, reject) => {
    const eventId = `convert_${Date.now()}_${Math.random()}`;

    // Listen for response
    const responseHandler = (event) => {
      if (event.detail && event.detail.eventId === eventId) {
        window.removeEventListener('CONVERT_IMAGE_RESPONSE', responseHandler);

        if (event.detail.success) {
          resolve(event.detail.base64);
        } else {
          reject(new Error(event.detail.error || 'Conversion failed'));
        }
      }
    };

    window.addEventListener('CONVERT_IMAGE_RESPONSE', responseHandler);

    // Send conversion request
    window.dispatchEvent(new CustomEvent('CONVERT_IMAGE_REQUEST', {
      detail: { imageUrl, eventId }
    }));

    // Timeout after 10 seconds
    setTimeout(() => {
      window.removeEventListener('CONVERT_IMAGE_RESPONSE', responseHandler);
      reject(new Error('Page context image conversion timeout'));
    }, 10000);
  });
}

// Helper: Fetch image and convert to base64 (from content script context)
async function fetchAndConvertImage(imageUrl) {
  // Fetch the image from content script context (has better CORS access)
  const response = await fetch(imageUrl);

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${response.statusText}`);
  }

  const blob = await response.blob();

  if (blob.size === 0) {
    throw new Error('Fetched image is empty');
  }

  // Convert blob to base64
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64 = reader.result.split(',')[1];
      if (!base64 || base64.length === 0) {
        reject(new Error('Failed to convert blob to base64'));
      } else {
        resolve(base64);
      }
    };
    reader.onerror = () => reject(new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

// Helper: Convert image element to base64
async function imageToBase64(img) {
  return new Promise((resolve, reject) => {
    // Ensure image is loaded
    if (!img.complete) {
      img.onload = () => convertToBase64();
      img.onerror = () => reject(new Error('Image failed to load'));
      return;
    }

    convertToBase64();

    function convertToBase64() {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;

        if (canvas.width === 0 || canvas.height === 0) {
          reject(new Error('Image has zero dimensions'));
          return;
        }

        const ctx = canvas.getContext('2d');

        // Draw image to canvas
        ctx.drawImage(img, 0, 0);

        // Convert to base64
        const base64 = canvas.toDataURL('image/png').split(',')[1];

        if (!base64 || base64.length === 0) {
          reject(new Error('Failed to convert image to base64'));
          return;
        }

        resolve(base64);
      } catch (error) {
        // This will catch CORS errors
        reject(error);
      }
    }
  });
}

// Helper: Create a new image with CORS credentials and convert to base64
async function imageUrlToBase64WithCORS(imageUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();

    // Try with anonymous crossOrigin first
    img.crossOrigin = 'anonymous';

    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;

        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);

        const base64 = canvas.toDataURL('image/png').split(',')[1];

        if (!base64 || base64.length === 0) {
          reject(new Error('Failed to convert to base64'));
        } else {
          resolve(base64);
        }
      } catch (error) {
        reject(error);
      }
    };

    img.onerror = () => {
      // Try again with 'use-credentials'
      const img2 = new Image();
      img2.crossOrigin = 'use-credentials';

      img2.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img2.width;
          canvas.height = img2.height;

          const ctx = canvas.getContext('2d');
          ctx.drawImage(img2, 0, 0);

          const base64 = canvas.toDataURL('image/png').split(',')[1];

          if (!base64 || base64.length === 0) {
            reject(new Error('Failed to convert to base64'));
          } else {
            resolve(base64);
          }
        } catch (error) {
          reject(error);
        }
      };

      img2.onerror = () => reject(new Error('Failed to load image with CORS'));
      img2.src = imageUrl;
    };

    img.src = imageUrl;
  });
}

// Send submission to background script for AI grading
async function gradeSubmission(submissionData, rubricItems, question, config) {
  const response = await chrome.runtime.sendMessage({
    action: 'gradeSubmission',
    data: {
      submissionData: {
        images: submissionData.images,
        totalPages: submissionData.totalPages,
        noSubmission: submissionData.noSubmission
      },
      rubricItems: rubricItems.map(({ label, points }) => ({ label, points })),
      question,
      revision: config.revision
    }
  });
  if (response?.error) throw new Error(response.error);
  if (!response) throw new Error('The inference worker stopped responding. Retry after the server starts.');
  return response;
}

function rubricItemSelected(element) {
  return element.classList.contains('rubricItem--key-applied') || element.getAttribute('aria-pressed') === 'true';
}

async function selectRubricItem(index) {
  const element = extractRubricItems()[index]?.element;
  if (!element?.isConnected) throw new Error('The rubric changed before the selection could be applied.');
  if (rubricItemSelected(element)) return;
  element.click();
  await sleep(400);
  const updated = extractRubricItems()[index]?.element;
  if (!updated || !rubricItemSelected(updated)) {
    throw new Error('Could not verify the applied rubric item. Check the submission before retrying.');
  }
}

// Find Gradescope's per-question comment textarea. Gradescope's DOM has shifted
// over time, so we try several selectors and finally fall back to the largest
// visible textarea inside the rubric/grading panel. Returns null if none found.
function findCommentTextarea() {
  const candidates = [
    'textarea[aria-label*="comment" i]',
    'textarea[placeholder*="comment" i]',
    'textarea[placeholder*="feedback" i]',
    'textarea[name*="comment" i]',
    '.commentBox textarea',
    '.gradingPanel textarea',
    '.rubricComment textarea',
    'textarea.gradingComment'
  ];
  for (const sel of candidates) {
    const el = document.querySelector(sel);
    if (el && el.offsetParent !== null) return el;
  }

  // Fallback: pick the largest visible textarea on the page.
  const visible = Array.from(document.querySelectorAll('textarea'))
    .filter(t => t.offsetParent !== null);
  if (!visible.length) return null;
  visible.sort((a, b) =>
    (b.offsetWidth * b.offsetHeight) - (a.offsetWidth * a.offsetHeight));
  return visible[0];
}

// Type `text` into Gradescope's comment box. Gradescope uses React, so setting
// .value directly does NOT trigger a re-render — we have to call the native
// value setter and dispatch an 'input' event for React to pick up the change.
async function writeStudentComment(text, sameSubmission) {
  if (!text || !text.trim()) return false;

  const textarea = findCommentTextarea();
  if (!textarea) {
    return false;
  }

  textarea.focus();
  if (!sameSubmission() || !textarea.isConnected) return false;

  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype, 'value'
  ).set;
  setter.call(textarea, text);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('change', { bubbles: true }));

  // Some Gradescope panels save on blur; nudge it.
  await sleep(100);
  textarea.dispatchEvent(new Event('blur', { bubbles: true }));
  return true;
}

// Click the "Next" button (sequential next submission), NOT "Next Ungraded".
// Gradescope shows four buttons at the bottom: Previous Ungraded / Previous /
// Next / Next Ungraded. We must match "Next" exactly, otherwise a loose
// substring match grabs "Next Ungraded" and bounces back to skipped students.
async function clickNextButton() {
  const allButtons = Array.from(document.querySelectorAll('button'));

  const normalize = (btn) =>
    (btn.textContent || '').trim().toLowerCase().replace(/\s+/g, ' ');

  // Pass 1: exact "next" (with or without a trailing arrow glyph)
  let nextButton = allButtons.find(btn => {
    const text = normalize(btn);
    return text === 'next' || /^next\s*[▶›→»]?$/.test(text);
  });

  // Pass 2: starts with "next " but explicitly NOT "next ungraded"
  if (!nextButton) {
    nextButton = allButtons.find(btn => {
      const text = normalize(btn);
      return text.startsWith('next') &&
             !text.includes('ungraded') &&
             !text.includes('previous');
    });
  }

  if (!nextButton) {
    throw new Error('Could not find "Next" button (distinct from "Next Ungraded")');
  }

  nextButton.click();
}

// Update progress bar and text
function updateProgress(current, total) {
  const percentage = (current / total) * 100;

  const progressFill = document.querySelector('.progress-fill');
  const progressText = document.querySelector('.progress-text');

  if (progressFill) {
    progressFill.style.width = `${percentage}%`;
  }

  if (progressText) {
    progressText.textContent = `${current}/${total} students (${Math.round(percentage)}%)`;
  }
}

// Update status message
function updateStatus(message, type = 'info') {
  const statusElement = document.getElementById('ai-grader-status');
  if (statusElement) {
    statusElement.textContent = message;
    statusElement.className = `status-text status-${type}`;
  }
}

// Helper: sleep function
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

// Re-initialize on navigation (for SPAs)
let lastUrl = location.href;
new MutationObserver(() => {
  const url = location.href;
  if (url !== lastUrl) {
    lastUrl = url;
    init();
  }
}).observe(document, { subtree: true, childList: true });
