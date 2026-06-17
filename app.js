const BRIDGE_AUTH_STORAGE_KEY = 'antigravity_bridge_auth_token';
const CLI_TRANSCRIPT_STORAGE_KEY = 'antigravity_cli_transcript';
const FULL_ACCESS_STORAGE_KEY = 'antigravity_bridge_full_access';
const MAX_CLI_TRANSCRIPT_ENTRIES = 40;
const originalFetch = window.fetch.bind(window);

function getBridgeAuthTokenFromUrl() {
  const url = new URL(window.location.href);
  const token = url.searchParams.get('token') || url.searchParams.get('bridgeToken');
  if (!token) return '';

  sessionStorage.setItem(BRIDGE_AUTH_STORAGE_KEY, token);
  url.searchParams.delete('token');
  url.searchParams.delete('bridgeToken');
  window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
  return token;
}

let bridgeAuthToken = getBridgeAuthTokenFromUrl() || sessionStorage.getItem(BRIDGE_AUTH_STORAGE_KEY) || '';

window.fetch = function(input, init) {
  const requestUrl = typeof input === 'string' ? input : input.url;
  const isSameOrigin = !/^https?:\/\//i.test(requestUrl) || requestUrl.startsWith(window.location.origin);
  const nextInit = init ? { ...init } : {};
  if (bridgeAuthToken && isSameOrigin) {
    const headers = new Headers(nextInit.headers || (typeof input !== 'string' ? input.headers : undefined));
    headers.set('Authorization', 'Bearer ' + bridgeAuthToken);
    nextInit.headers = headers;
  }
  return originalFetch(input, nextInit);
};

// Fallbacks if CDN scripts haven't loaded yet
function safeParseMd(text) {
  if (typeof marked !== 'undefined' && marked.parse) return marked.parse(text);
  // Basic fallback - no regex literals or angle brackets (they break inside template HTML)
  var result = text;
  result = result.split('&').join('&amp;');
  result = result.split(String.fromCharCode(60)).join('&lt;');
  result = result.split(String.fromCharCode(62)).join('&gt;');
  result = result.split(String.fromCharCode(10)).join(String.fromCharCode(60) + 'br' + String.fromCharCode(62));
  return result;
}
function safeHighlight(el) {
  try { if (typeof Prism !== 'undefined' && Prism.highlightAllUnder) Prism.highlightAllUnder(el); } catch(e) {}
}

let activeCascadeId = '';
let isThinking = false;
let pollInterval = null;
let lastStepsJson = '';
let lastStepsLength = 0;

let availableModels = {};
let selectedModels = {}; // per-conversation model choice
let defaultModelId = '';

let optimisticMessage = null;
let activeCascadeConfigs = {};
let lastConnectionCheckTime = 0;
let lastModelLoadTime = 0;
let attachedImage = null;
let optimisticImageAttachment = null;
let sentImageAttachments = {};
let activeViewMode = 'desktop';
let cliRunning = false;
let cliAbortController = null;
let cliAvailable = false;
let currentWorkspacePath = '';
let latestSetupStatus = null;
let deferredInstallPrompt = null;
let cliTranscriptEntries = loadCliTranscript();
let fullAccessMode = loadFullAccessMode();

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  deferredInstallPrompt = event;
});

function loadCliTranscript() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CLI_TRANSCRIPT_STORAGE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.slice(-MAX_CLI_TRANSCRIPT_ENTRIES) : [];
  } catch {
    return [];
  }
}

function saveCliTranscript() {
  try {
    localStorage.setItem(CLI_TRANSCRIPT_STORAGE_KEY, JSON.stringify(cliTranscriptEntries.slice(-MAX_CLI_TRANSCRIPT_ENTRIES)));
  } catch (err) {
    console.warn('Failed to save CLI transcript:', err);
  }
}

function loadFullAccessMode() {
  try {
    return localStorage.getItem(FULL_ACCESS_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function saveFullAccessMode(enabled) {
  try {
    localStorage.setItem(FULL_ACCESS_STORAGE_KEY, enabled ? 'true' : 'false');
  } catch (err) {
    console.warn('Failed to save Full access setting:', err);
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch(err => {
    console.warn('Service worker registration failed:', err);
  });
}

function updateNetworkToast(message, forceVisible) {
  const toast = document.getElementById('network-toast');
  const text = document.getElementById('network-toast-text');
  if (!toast || !text) return;

  const visible = forceVisible !== undefined ? forceVisible : !navigator.onLine;
  text.textContent = message || (navigator.onLine ? 'Back online' : 'Offline');
  toast.classList.toggle('visible', visible);
}

function showTemporaryToast(message, durationMs = 1800) {
  updateNetworkToast(message, true);
  setTimeout(() => updateNetworkToast('', false), durationMs);
}

function updateFullAccessControls() {
  const toggle = document.getElementById('full-access-toggle');
  const state = document.getElementById('full-access-state');
  const indicator = document.getElementById('full-access-indicator');

  if (toggle) {
    toggle.classList.toggle('enabled', fullAccessMode);
    toggle.setAttribute('aria-pressed', fullAccessMode ? 'true' : 'false');
    toggle.title = fullAccessMode ? 'Disable Full access auto-approval' : 'Auto-approve Antigravity action requests';
  }

  if (state) {
    state.textContent = fullAccessMode ? 'On' : 'Off';
  }

  if (indicator) {
    indicator.style.display = fullAccessMode && activeViewMode === 'desktop' ? 'inline-flex' : 'none';
    indicator.setAttribute('aria-pressed', fullAccessMode ? 'true' : 'false');
    indicator.title = fullAccessMode ? 'Full access is auto-approving action requests' : 'Full access is off';
  }
}

function setFullAccessMode(enabled) {
  const nextValue = !!enabled;
  if (fullAccessMode === nextValue) {
    updateFullAccessControls();
    return;
  }

  fullAccessMode = nextValue;
  saveFullAccessMode(fullAccessMode);
  updateFullAccessControls();
  showTemporaryToast(fullAccessMode ? 'Full access enabled' : 'Full access disabled');

  if (fullAccessMode && activeCascadeId && activeViewMode === 'desktop') {
    lastStepsJson = '';
    updatePollingInterval(400);
    fetchActiveTrajectory();
  }
}

function toggleFullAccessMode() {
  setFullAccessMode(!fullAccessMode);
}

window.addEventListener('online', () => {
  updateNetworkToast('Back online', true);
  setTimeout(() => updateNetworkToast('', false), 1800);
  checkConnectionStatus();
  loadCliStatus();
});
window.addEventListener('offline', () => updateNetworkToast('Offline', true));

function updateInputStates(steps) {
  if (activeViewMode === 'cli') {
    const inputEl = document.getElementById('prompt-input');
    const btnEl = document.getElementById('send-btn');
    const attachBtn = document.getElementById('attach-btn');
    if (inputEl) {
      inputEl.disabled = cliRunning || !cliAvailable;
      inputEl.placeholder = cliAvailable ? (cliRunning ? "Antigravity CLI is working..." : "Ask Antigravity Bridge") : "CLI unavailable on this Mac";
    }
    if (btnEl) btnEl.disabled = cliRunning || !cliAvailable;
    if (attachBtn) attachBtn.disabled = true;
    return;
  }

  let isAgentRunning = false;
  if (steps.length > 0) {
    const lastStep = steps[steps.length - 1];
    const status = lastStep.status || '';
    // WAITING status means agent is paused for permission — don't lock the input
    if (status === 'CORTEX_STEP_STATUS_RUNNING' || status === 'running') {
      isAgentRunning = true;
    }
    if (status === 'CORTEX_STEP_STATUS_WAITING' || status === 'waiting') {
      isAgentRunning = false;
    }
  }

  const isDisabled = isThinking || isAgentRunning;
  const inputEl = document.getElementById('prompt-input');
  const btnEl = document.getElementById('send-btn');
  const attachBtn = document.getElementById('attach-btn');
  if (inputEl) {
    inputEl.disabled = isDisabled;
    if (isDisabled) {
      inputEl.placeholder = "Agent is thinking...";
    } else {
      inputEl.placeholder = "Send message to agent...";
      if (window.innerWidth > 768) {
        inputEl.focus();
      }
    }
  }
  if (btnEl) {
    btnEl.disabled = isDisabled;
  }
  if (attachBtn) {
    attachBtn.disabled = isDisabled;
  }
}

function showErrorInChat(message) {
  const chatContainer = document.getElementById('chat-container');
  if (!chatContainer) return;
  const errRow = document.createElement('div');
  errRow.className = 'message-row error';
  
  const avatarCol = document.createElement('div');
  avatarCol.className = 'message-avatar-col';
  const avatar = document.createElement('div');
  avatar.className = 'avatar system';
  avatar.innerHTML = '<span class="material-symbols-outlined" style="font-size: 1rem;">error</span>';
  avatarCol.appendChild(avatar);
  errRow.appendChild(avatarCol);

  const contentCol = document.createElement('div');
  contentCol.className = 'message-content-col';
  const senderName = document.createElement('div');
  senderName.className = 'message-sender-name';
  senderName.textContent = 'Error';
  contentCol.appendChild(senderName);

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  bubble.textContent = message;
  contentCol.appendChild(bubble);
  errRow.appendChild(contentCol);

  chatContainer.appendChild(errRow);
  chatContainer.scrollTop = chatContainer.scrollHeight;
}

let currentPollIntervalMs = 1500;

function updatePollingInterval(newIntervalMs) {
  if (currentPollIntervalMs === newIntervalMs) return;
  currentPollIntervalMs = newIntervalMs;
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = setInterval(fetchActiveTrajectory, newIntervalMs);
    console.log(`[Poll] Adjusted interval to ${newIntervalMs}ms`);
  }
}

async function loadModels() {
  const selectEl = document.getElementById('model-select');
  if (!selectEl) return;
  const prevValue = selectEl.value;
  try {
    const response = await fetch('/exa.language_server_pb.LanguageServerService/GetAvailableModels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    if (response.status === 503) {
      availableModels = {};
      defaultModelId = '';
      selectEl.innerHTML = '<option value="">Desktop offline</option>';
      updateQuotaDisplay();
      return;
    }
    if (!response.ok) throw new Error('Failed to fetch available models');
    const data = await response.json();
    const models = data?.response?.models || {};
    defaultModelId = data?.response?.defaultAgentModelId || 'gemini-pro-agent';
    
    availableModels = {};
    selectEl.innerHTML = '';
    
    // Sort keys alphabetically by displayName so the dropdown list is clean
    const sortedKeys = Object.keys(models).sort((a, b) => {
      const nameA = (models[a].displayName || '').toLowerCase();
      const nameB = (models[b].displayName || '').toLowerCase();
      return nameA.localeCompare(nameB);
    });
    
    sortedKeys.forEach(id => {
      const info = models[id];
      if (info && info.displayName) {
        availableModels[id] = info;
        const option = document.createElement('option');
        option.value = id;
        option.textContent = compactModelDisplayName(info.displayName);
        option.title = info.displayName;
        selectEl.appendChild(option);
      }
    });

    // Restore selection: prioritize active conversation's manual selection,
    // then the previous UI select value, then the default model.
    let modelToSet = '';
    if (activeCascadeId && selectedModels[activeCascadeId] && availableModels[selectedModels[activeCascadeId]]) {
      modelToSet = selectedModels[activeCascadeId];
    } else if (prevValue && availableModels[prevValue]) {
      modelToSet = prevValue;
    } else if (availableModels[defaultModelId]) {
      modelToSet = defaultModelId;
    } else {
      const keys = Object.keys(availableModels);
      if (keys.length > 0) {
        modelToSet = keys[0];
      }
    }
    if (modelToSet) {
      selectEl.value = modelToSet;
    }
    updateQuotaDisplay();
  } catch (err) {
    console.debug('Models unavailable:', err.message);
    availableModels = {};
    defaultModelId = '';
    selectEl.innerHTML = '<option value="">Error loading models</option>';
    updateQuotaDisplay();
  }
}

function compactModelDisplayName(displayName) {
  const name = String(displayName || '').trim();
  const tierMatch = name.match(/\s+\((low|medium|high)\)$/i);
  if (!tierMatch) return name;

  const baseName = name.replace(/\s+\((low|medium|high)\)$/i, '');
  return `${baseName} ${tierMatch[1].slice(0, 1).toUpperCase()}`;
}

function updateQuotaDisplay() {
  const selectEl = document.getElementById('model-select');
  const badgeEl = document.getElementById('quota-badge');
  const dotEl = document.getElementById('quota-dot');
  const textEl = document.getElementById('quota-text');
  
  if (!selectEl || !badgeEl || !dotEl || !textEl) return;
  if (activeViewMode === 'cli') {
    badgeEl.style.display = 'none';
    return;
  }
  
  const selectedModelId = selectEl.value;
  const modelInfo = availableModels[selectedModelId];
  dotEl.className = 'quota-dot';
  
  if (modelInfo && modelInfo.quotaInfo) {
    const rawFraction = modelInfo.quotaInfo.remainingFraction !== undefined ? modelInfo.quotaInfo.remainingFraction : 1.0;
    const fraction = Math.max(0, Math.min(1, Number(rawFraction)));
    const percentLeft = Math.round(fraction * 100);
    
    textEl.textContent = `${percentLeft}% left`;
    
    if (fraction <= 0.2) {
      dotEl.classList.add('danger');
    } else if (fraction <= 0.5) {
      dotEl.classList.add('warning');
    }
    
    if (modelInfo.quotaInfo.resetTime) {
      try {
        const resetDate = new Date(modelInfo.quotaInfo.resetTime);
        const timeStr = resetDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        badgeEl.title = `Resets at ${timeStr}`;
      } catch (e) {
        badgeEl.title = `Resets: ${modelInfo.quotaInfo.resetTime}`;
      }
    } else {
      badgeEl.title = `${modelInfo.displayName || selectedModelId}: ${percentLeft}% usage left`;
    }
    
    badgeEl.style.display = 'inline-flex';
  } else if (selectedModelId) {
    textEl.textContent = 'Usage --';
    dotEl.classList.add('muted');
    badgeEl.title = 'Antigravity did not return quota details for this model.';
    badgeEl.style.display = 'inline-flex';
  } else {
    textEl.textContent = 'Usage --';
    dotEl.classList.add('muted');
    badgeEl.title = 'Model data is not loaded yet.';
    badgeEl.style.display = 'inline-flex';
  }
}

function onModelChanged() {
  const selectEl = document.getElementById('model-select');
  if (selectEl && activeCascadeId) {
    selectedModels[activeCascadeId] = selectEl.value;
    console.log(`[Model] Manually switched active conversation ${activeCascadeId} to ${selectEl.value}`);
  }
  updateQuotaDisplay();
}

// ===== Image Attachment System =====
function triggerAttachImage() {
  const fileInput = document.getElementById('image-attachment-input');
  if (fileInput) fileInput.click();
}

function handleImageFileSelected(event) {
  const file = event.target.files[0];
  if (file) {
    processImageFile(file);
  }
  event.target.value = '';
}

function processImageFile(file) {
  if (!file.type.startsWith('image/')) {
    alert('Please select an image file.');
    return;
  }
  
  const attachBtn = document.getElementById('attach-btn');
  let originalHtml = '';
  if (attachBtn) {
    originalHtml = attachBtn.innerHTML;
    attachBtn.disabled = true;
    attachBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size: 1.15rem; animation: spin 1s linear infinite; display: inline-block;">sync</span>';
  }
  
  const reader = new FileReader();
  reader.onload = function(e) {
    const img = new Image();
    img.onload = function() {
      // Bounding box size: max 1200px on the longest side
      const MAX_DIM = 1200;
      let width = img.width;
      let height = img.height;
      
      if (width > MAX_DIM || height > MAX_DIM) {
        if (width > height) {
          height = Math.round((height * MAX_DIM) / width);
          width = MAX_DIM;
        } else {
          width = Math.round((width * MAX_DIM) / height);
          height = MAX_DIM;
        }
      }
      
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      
      // Compress to high-quality JPEG (85% quality)
      const compressedDataUrl = canvas.toDataURL('image/jpeg', 0.85);
      const base64Marker = ';base64,';
      const markerIndex = compressedDataUrl.indexOf(base64Marker);
      if (markerIndex !== -1) {
        const base64Data = compressedDataUrl.substring(markerIndex + base64Marker.length);
        attachedImage = {
          base64Data: base64Data,
          mimeType: 'image/jpeg'
        };
        showImagePreview(compressedDataUrl);
      }
      
      if (attachBtn) {
        attachBtn.disabled = false;
        attachBtn.innerHTML = originalHtml;
      }
    };
    img.onerror = function() {
      alert('Failed to load image for processing.');
      if (attachBtn) {
        attachBtn.disabled = false;
        attachBtn.innerHTML = originalHtml;
      }
    };
    img.src = e.target.result;
  };
  reader.onerror = function() {
    alert('Failed to read file.');
    if (attachBtn) {
      attachBtn.disabled = false;
      attachBtn.innerHTML = originalHtml;
    }
  };
  reader.readAsDataURL(file);
}

function showImagePreview(dataUrl) {
  const container = document.getElementById('image-preview-container');
  if (!container) return;
  
  container.innerHTML = '';
  
  const card = document.createElement('div');
  card.className = 'image-preview-card';
  card.style.backgroundImage = `url(${dataUrl})`;
  
  const removeBtn = document.createElement('button');
  removeBtn.className = 'remove-btn';
  removeBtn.innerHTML = '×';
  removeBtn.title = 'Remove image';
  removeBtn.onclick = removeAttachedImage;
  
  card.appendChild(removeBtn);
  container.appendChild(card);
  container.style.display = 'flex';
}

function removeAttachedImage() {
  attachedImage = null;
  const container = document.getElementById('image-preview-container');
  if (container) {
    container.innerHTML = '';
    container.style.display = 'none';
  }
}

function stripDataUrlPrefix(value) {
  if (typeof value !== 'string') return value;
  const marker = ';base64,';
  const markerIndex = value.indexOf(marker);
  return markerIndex === -1 ? value : value.substring(markerIndex + marker.length);
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.slice(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function normalizeInlineDataValue(value) {
  if (!value) return '';
  if (typeof value === 'string') return stripDataUrlPrefix(value);
  if (value instanceof Uint8Array) return bytesToBase64(value);
  if (Array.isArray(value)) return bytesToBase64(new Uint8Array(value));
  if (value.type === 'Buffer' && Array.isArray(value.data)) {
    return bytesToBase64(new Uint8Array(value.data));
  }
  if (typeof value === 'object') {
    const numericKeys = Object.keys(value).filter(key => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b));
    if (numericKeys.length > 0) {
      return bytesToBase64(new Uint8Array(numericKeys.map(key => value[key])));
    }
  }
  return '';
}

function buildMediaAttachment(image) {
  const mimeType = image.mimeType || image.mime_type || 'image/jpeg';
  const inlineData = normalizeInlineDataValue(image.base64Data || image.base64_data || image.data || '');
  return {
    mimeType,
    inlineData
  };
}

function getUserInputImageAttachments(userInput) {
  const media = Array.isArray(userInput?.media) ? userInput.media : [];
  const legacyImages = Array.isArray(userInput?.images) ? userInput.images : [];
  return [
    ...media.filter(item => (item?.mimeType || item?.mime_type || '').startsWith('image/')),
    ...legacyImages
  ];
}

function hasRenderableImageAttachment(attachments) {
  return attachments.some(attachment => Boolean(getAttachmentImageSrc(attachment)));
}

function getSentImageAttachmentKey(cascadeId, text) {
  return (cascadeId || '') + '\n' + (text || '');
}

function rememberSentImageAttachment(cascadeId, text, image) {
  if (!cascadeId || !image) return;
  sentImageAttachments[getSentImageAttachmentKey(cascadeId, text)] = image;
  const keys = Object.keys(sentImageAttachments);
  if (keys.length > 20) {
    delete sentImageAttachments[keys[0]];
  }
}

function getRememberedImageAttachment(text) {
  if (!activeCascadeId) return null;
  return sentImageAttachments[getSentImageAttachmentKey(activeCascadeId, text)] || null;
}

function resolveUserInputImages(userInput, text) {
  const images = getUserInputImageAttachments(userInput);
  if (images.length === 0 || hasRenderableImageAttachment(images)) {
    return images;
  }
  const remembered = getRememberedImageAttachment(text || '');
  return remembered ? [remembered] : images;
}

function getAttachmentImageSrc(attachment) {
  if (!attachment) return '';
  const mime = attachment.mimeType || attachment.mime_type || 'image/png';
  const inlineData =
    attachment.payload?.case === 'inlineData' ? attachment.payload.value :
    attachment.inlineData || attachment.inline_data || attachment.base64Data || attachment.base64_data || attachment.data || '';
  const base64Str = normalizeInlineDataValue(inlineData);
  if (base64Str) {
    return base64Str.startsWith('data:') ? base64Str : `data:${mime};base64,${base64Str}`;
  }
  return attachment.uri || '';
}

function handlePromptPaste(event) {
  const items = (event.clipboardData || event.originalEvent.clipboardData).items;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      processImageFile(file);
      event.preventDefault();
      break;
    }
  }
}

function handleDragOver(event) {
  event.preventDefault();
}

function handleDrop(event) {
  event.preventDefault();
  const files = event.dataTransfer.files;
  if (files.length > 0) {
    processImageFile(files[0]);
  }
}

function toggleSidebar(open) {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  if (open) {
    sidebar.classList.add('open');
    overlay.classList.add('visible');
  } else {
    sidebar.classList.remove('open');
    overlay.classList.remove('visible');
  }
}

// ---- New Chat / Project Picker ----
function generateUUID() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

async function openProjectPicker() {
  const modal = document.getElementById('project-modal');
  modal.classList.add('visible');
  toggleSidebar(false);
  
  const homeContainer = document.getElementById('home-workspace-list');
  const projectContainer = document.getElementById('project-list');
  if (homeContainer) homeContainer.innerHTML = '<div class="spinner"></div>';
  if (projectContainer) projectContainer.innerHTML = '<div class="spinner"></div>';

  await Promise.all([
    loadHomeWorkspaces(),
    loadRegisteredProjects()
  ]);
}

function renderWorkspaceList(container, workspaces, emptyMessage, iconName) {
  if (!container) return;
  container.innerHTML = '';

  if (!workspaces.length) {
    container.innerHTML = '<div class="project-empty">' + escapeHtml(emptyMessage) + '</div>';
    return;
  }

  workspaces.forEach(workspace => {
    const item = document.createElement('div');
    item.className = 'project-item';
    item.onclick = () => startNewChat(workspace.path);
    item.innerHTML =
      '<span class="material-symbols-outlined">' + escapeHtml(iconName) + '</span>' +
      '<div class="project-item-details">' +
        '<div class="project-item-name">' + escapeHtml(workspace.name) + '</div>' +
        '<div class="project-item-path">' + escapeHtml(workspace.relativePath || workspace.path) + '</div>' +
      '</div>';
    container.appendChild(item);
  });
}

async function loadHomeWorkspaces() {
  const listContainer = document.getElementById('home-workspace-list');
  try {
    const res = await fetch('/api/home-workspaces');
    if (!res.ok) throw new Error('Failed to load home folders');
    const data = await res.json();
    renderWorkspaceList(listContainer, data.workspaces || [], 'No home folders found.', 'folder');
  } catch (err) {
    console.error('Failed to load home folders:', err);
    if (listContainer) {
      listContainer.innerHTML = '<div class="project-empty error">Error loading home folders: ' + escapeHtml(err.message) + '</div>';
    }
  }
}

async function loadRegisteredProjects() {
  const listContainer = document.getElementById('project-list');
  try {
    const res = await fetch('/api/projects');
    if (!res.ok) throw new Error('Failed to load projects');
    const data = await res.json();
    const projects = data.projects || {};
    const workspaces = Object.keys(projects)
      .sort((a, b) => String(projects[a] || a).localeCompare(String(projects[b] || b), undefined, { sensitivity: 'base' }))
      .map(projectPath => ({
        name: projects[projectPath] || projectPath.split('/').pop() || projectPath,
        path: projectPath,
        relativePath: projectPath
      }));

    renderWorkspaceList(listContainer, workspaces, 'No registered projects found.', 'folder_open');
  } catch (err) {
    console.error('Failed to load projects:', err);
    if (listContainer) {
      listContainer.innerHTML = '<div class="project-empty error">Error loading projects: ' + escapeHtml(err.message) + '</div>';
    }
  }
}

function closeProjectPicker() {
  document.getElementById('project-modal').classList.remove('visible');
}

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

async function startNewChat(workspacePath) {
  closeProjectPicker();
  currentWorkspacePath = workspacePath || '';
  
  const chatContainer = document.getElementById('chat-container');
  chatContainer.innerHTML = '<div class="chat-placeholder"><div class="spinner"></div><p style="margin-top: 0.5rem;">Creating new conversation...</p></div>';

  const newId = generateUUID();
  const payload = { 
    cascadeId: newId,
    source: 1,
    trajectoryType: 22
  };
  
  if (workspacePath) {
    const uri = workspacePath.startsWith('file://') ? workspacePath : 'file://' + workspacePath;
    payload.workspaceUris = [uri];
  }

  try {
    const response = await fetch('/exa.language_server_pb.LanguageServerService/StartCascade', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errText = await response.text();
      throw new Error('StartCascade failed (' + response.status + '): ' + errText);
    }

    console.log('[NewChat] Created cascade:', newId);

    // Refresh sidebar and select the new conversation
    await loadConversations();
    const label = workspacePath ? workspacePath.split('/').pop() : 'New Chat';
    selectConversation(newId, label);

  } catch (err) {
    console.error('[NewChat] Error:', err);
    chatContainer.innerHTML = '<div class="chat-placeholder">' +
      '<span class="material-symbols-outlined chat-placeholder-icon" style="color: var(--color-red);">error</span>' +
      '<h3>Failed to create chat</h3>' +
      '<p>' + escapeHtml(err.message) + '</p>' +
      '</div>';
  }
}

// Load active runs on startup
async function loadConversations() {
  const listContainer = document.getElementById('convo-list');
  try {
    const response = await fetch('/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    if (response.status === 503) {
      listContainer.innerHTML = '<div style="font-size: 0.8rem; color: var(--text-muted); padding: 1rem; text-align: center;">Desktop offline</div>';
      return;
    }
    if (!response.ok) throw new Error('Failed to load trajectories');
    const data = await response.json();
    
    listContainer.innerHTML = '';
    const summaries = data.trajectorySummaries || {};
    const keys = Object.keys(summaries);
    
    if (keys.length === 0) {
      listContainer.innerHTML = '<div style="font-size: 0.8rem; color: var(--text-muted); padding: 1rem; text-align: center;">No active runs found</div>';
      return;
    }

    // Render each run item
    keys.forEach(id => {
      const s = summaries[id];
      
      const convoDiv = document.createElement('div');
      convoDiv.className = 'convo-item' + (id === activeCascadeId ? ' selected' : '');
      convoDiv.dataset.cascadeId = id;
      convoDiv.onclick = function() { selectConversation(id, s.summary || 'Untitled'); };

      const icon = document.createElement('span');
      icon.className = 'material-symbols-outlined convo-icon';
      icon.textContent = 'chat';
      const details = document.createElement('div');
      details.className = 'convo-details';
      const name = document.createElement('div');
      name.className = 'convo-name';
      name.textContent = s.summary || 'Untitled';
      const meta = document.createElement('div');
      meta.className = 'convo-meta';
      const steps = document.createElement('span');
      steps.textContent = (s.stepCount || 0) + ' steps';
      const shortId = document.createElement('span');
      shortId.textContent = '[' + id.substring(0, 8) + ']';
      meta.appendChild(steps);
      meta.appendChild(shortId);
      details.appendChild(name);
      details.appendChild(meta);
      convoDiv.appendChild(icon);
      convoDiv.appendChild(details);
      listContainer.appendChild(convoDiv);
    });

    // Keep the Gemini-style home screen until the user chooses a run.
  } catch (err) {
    console.debug('Runs unavailable:', err.message);
    listContainer.innerHTML = '<div style="font-size: 0.8rem; color: var(--color-red); padding: 1rem; text-align: center;">Error loading runs</div>';
  }
}

let isCheckingStatus = false;
async function checkConnectionStatus() {
  if (isCheckingStatus) return;
  isCheckingStatus = true;
  try {
    const res = await fetch('/status');
    if (res.ok) {
      const data = await res.json();
      const running = data?.antigravity?.running;
      
      // Update sidebar status badge
      const statusDot = document.querySelector('.badge-status .status-dot');
      const statusText = document.querySelector('.badge-status span:last-child');
      if (statusText) {
        if (running) {
          if (statusDot) statusDot.classList.add('active');
          statusText.textContent = 'Connected to Mac';
        } else {
          if (statusDot) statusDot.classList.remove('active');
          statusText.textContent = 'Disconnected';
        }
      }

      // Update main connection banner
      const banner = document.getElementById('connection-banner');
      if (banner) {
        if (running) {
          banner.style.display = 'none';
        } else {
          banner.style.display = 'flex';
        }
      }
    } else {
      const statusDot = document.querySelector('.badge-status .status-dot');
      const statusText = document.querySelector('.badge-status span:last-child');
      if (statusText) {
        if (statusDot) statusDot.classList.remove('active');
        statusText.textContent = 'Disconnected';
      }
      const banner = document.getElementById('connection-banner');
      if (banner) {
        banner.style.display = 'flex';
      }
    }
  } catch (err) {
    console.warn('Failed to fetch status:', err);
    const statusDot = document.querySelector('.badge-status .status-dot');
    const statusText = document.querySelector('.badge-status span:last-child');
    if (statusText) {
      if (statusDot) statusDot.classList.remove('active');
      statusText.textContent = 'Disconnected';
    }
    const banner = document.getElementById('connection-banner');
    if (banner) {
      banner.style.display = 'flex';
    }
  } finally {
    isCheckingStatus = false;
  }
}

let isWaking = false;
async function wakeAntigravity() {
  if (isWaking) return;
  isWaking = true;

  const btn = document.querySelector('.connection-banner-btn');
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner" style="width:12px; height:12px; border-width:2px; margin:0; display:inline-block; vertical-align:middle;"></span> <span>Waking...</span>';
  }

  try {
    const res = await fetch('/api/wakeup', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      if (data.success) {
        console.log('[Wakeup] Antigravity successfully woken up!');
        await loadModels();
        await checkConnectionStatus();
        await loadConversations();
      } else {
        alert('Failed to wake Antigravity. Please make sure the app is installed and running on your Mac.');
      }
    }
  } catch (err) {
    console.error('Wakeup error:', err);
    alert('Error sending wakeup request: ' + err.message);
  } finally {
    isWaking = false;
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

function setViewMode(mode) {
  activeViewMode = mode;
  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  updateFullAccessControls();

  const modelSelect = document.getElementById('model-select');
  const quotaBadge = document.getElementById('quota-badge');
  const cliOptions = document.getElementById('cli-options');
  if (modelSelect) modelSelect.style.display = mode === 'desktop' ? '' : 'none';
  if (quotaBadge) quotaBadge.style.display = mode === 'desktop' ? 'inline-flex' : 'none';
  if (cliOptions) cliOptions.style.display = mode === 'cli' ? 'flex' : 'none';
  updateQuotaDisplay();

  if (mode === 'cli') {
    if (pollInterval) {
      clearInterval(pollInterval);
      pollInterval = null;
    }
    const activeTitle = document.getElementById('active-title');
    activeTitle.innerHTML = '';
    const icon = document.createElement('span');
    icon.className = 'material-symbols-outlined';
    icon.style.color = 'var(--color-green)';
    icon.textContent = 'terminal';
    const label = document.createElement('span');
    label.textContent = 'CLI mode';
    activeTitle.appendChild(icon);
    activeTitle.appendChild(label);
    renderCliLanding();
    loadCliStatus();
  } else if (!activeCascadeId) {
    const activeTitle = document.getElementById('active-title');
    activeTitle.innerHTML = '<span>Antigravity Bridge</span>';
    const chatContainer = document.getElementById('chat-container');
    if (chatContainer) {
      chatContainer.innerHTML = '<div class="chat-placeholder" id="chat-placeholder">' +
        '<span class="material-symbols-outlined chat-placeholder-icon">auto_awesome</span>' +
        "<h3>What's the vibe, Amitt?</h3>" +
        '<p>Ask Antigravity from your phone.</p>' +
        '<button class="placeholder-new-chat" onclick="openProjectPicker()">' +
          '<span class="material-symbols-outlined" style="font-size: 1.1rem;">add_circle</span>' +
          '<span>New Chat</span>' +
        '</button>' +
      '</div>';
    }
  }

  updateInputStates([]);
}

function renderCliLanding() {
  const chatContainer = document.getElementById('chat-container');
  if (!chatContainer) return;
  if (cliTranscriptEntries.length > 0) {
    renderCliTranscript();
    return;
  }
  chatContainer.innerHTML = '<div class="chat-placeholder" id="chat-placeholder">' +
    '<span class="material-symbols-outlined chat-placeholder-icon">terminal</span>' +
    '<h3>CLI mode</h3>' +
    '<p>Ask the Antigravity CLI from your phone. Output streams back here.</p>' +
    '</div>';
}

async function loadCliStatus() {
  const badge = document.getElementById('cli-status-badge');
  try {
    const response = await fetch('/api/cli/status');
    if (!response.ok) throw new Error('status ' + response.status);
    const status = await response.json();
    cliAvailable = !!status.available;
    if (badge) {
      badge.textContent = cliAvailable ? 'CLI ready' : 'CLI missing';
      badge.classList.toggle('active', cliAvailable);
      badge.title = status.path || 'Set AG_BRIDGE_AGY_PATH';
    }
  } catch (err) {
    cliAvailable = false;
    if (badge) {
      badge.textContent = 'CLI offline';
      badge.classList.remove('active');
      badge.title = err.message;
    }
  } finally {
    if (activeViewMode === 'cli') {
      updateInputStates([]);
    }
  }
}

function renderCliTranscript() {
  const chatContainer = document.getElementById('chat-container');
  if (!chatContainer) return;
  chatContainer.innerHTML = '';
  const fragment = document.createDocumentFragment();
  cliTranscriptEntries.forEach(entry => {
    appendMessageRow(fragment, 'user', 'You', entry.prompt || '');
    appendCliOutputRow(entry, fragment);
  });
  chatContainer.appendChild(fragment);
  chatContainer.scrollTop = chatContainer.scrollHeight;
}

function appendCliOutputRow(entry, targetFragment) {
  const chatContainer = document.getElementById('chat-container');
  const row = document.createElement('div');
  row.className = 'message-row agent cli-row';
  row.dataset.state = entry.state || 'done';

  const avatarCol = document.createElement('div');
  avatarCol.className = 'message-avatar-col';
  const avatar = document.createElement('div');
  avatar.className = 'avatar agent cli-avatar';
  avatar.innerHTML = '<span class="material-symbols-outlined" style="font-size: 1rem;">terminal</span>';
  avatarCol.appendChild(avatar);
  row.appendChild(avatarCol);

  const contentCol = document.createElement('div');
  contentCol.className = 'message-content-col';
  const senderName = document.createElement('div');
  senderName.className = 'message-sender-name';
  senderName.textContent = 'agy';
  contentCol.appendChild(senderName);
  const toolbar = document.createElement('div');
  toolbar.className = 'cli-transcript-toolbar';
  const state = document.createElement('span');
  state.className = 'cli-state-label';
  state.textContent = (entry.state || 'done').toUpperCase();
  const timestamp = document.createElement('span');
  timestamp.textContent = entry.startedAt ? new Date(entry.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const copyBtn = document.createElement('button');
  copyBtn.className = 'cli-copy-btn';
  copyBtn.textContent = 'Copy';
  copyBtn.onclick = function() { copyCliOutput(entry.id); };
  toolbar.appendChild(state);
  toolbar.appendChild(timestamp);
  toolbar.appendChild(copyBtn);
  contentCol.appendChild(toolbar);
  const pre = document.createElement('pre');
  pre.className = 'cli-output';
  pre.textContent = entry.output || '';
  pre.dataset.entryId = entry.id;
  contentCol.appendChild(pre);
  row.appendChild(contentCol);
  if (targetFragment) {
    targetFragment.appendChild(row);
  } else if (chatContainer) {
    chatContainer.appendChild(row);
    chatContainer.scrollTop = chatContainer.scrollHeight;
  }
  return pre;
}

async function sendCliPrompt() {
  const input = document.getElementById('prompt-input');
  const prompt = input.value.trim();
  if (!prompt || cliRunning || !cliAvailable) return;

  input.value = '';
  cliRunning = true;
  updateInputStates([]);

  const chatContainer = document.getElementById('chat-container');
  const placeholder = document.getElementById('chat-placeholder');
  if (placeholder) placeholder.remove();

  const entry = {
    id: String(Date.now()) + '-' + Math.random().toString(16).slice(2),
    prompt,
    output: '',
    state: 'running',
    startedAt: new Date().toISOString()
  };
  cliTranscriptEntries.push(entry);
  cliTranscriptEntries = cliTranscriptEntries.slice(-MAX_CLI_TRANSCRIPT_ENTRIES);
  saveCliTranscript();

  const userFragment = document.createDocumentFragment();
  appendMessageRow(userFragment, 'user', 'You', prompt);
  chatContainer.appendChild(userFragment);
  const outputEl = appendCliOutputRow(entry);

  cliAbortController = new AbortController();

  try {
    const response = await fetch('/api/cli/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: cliAbortController.signal,
      body: JSON.stringify({
        prompt,
        cwd: currentWorkspacePath || '',
        model: document.getElementById('cli-model-input')?.value || '',
        continueSession: document.getElementById('cli-continue-toggle')?.checked || false
      })
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(text || 'CLI request failed with status ' + response.status);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      entry.output += chunk;
      outputEl.textContent = entry.output;
      chatContainer.scrollTop = chatContainer.scrollHeight;
    }
    entry.output += decoder.decode();
    outputEl.textContent = entry.output;
    entry.state = 'done';
  } catch (err) {
    if (err.name !== 'AbortError') {
      entry.output += '\n[bridge] ' + err.message + '\n';
      entry.state = 'error';
      outputEl.textContent = entry.output;
      showErrorInChat('CLI request failed: ' + err.message);
    } else {
      entry.output += '\n[bridge] request stopped by user\n';
      entry.state = 'stopped';
      outputEl.textContent = entry.output;
    }
  } finally {
    const row = outputEl.closest('.cli-row');
    if (row) {
      row.dataset.state = entry.state;
      const stateLabel = row.querySelector('.cli-state-label');
      if (stateLabel) stateLabel.textContent = entry.state.toUpperCase();
    }
    saveCliTranscript();
    cliRunning = false;
    cliAbortController = null;
    updateInputStates([]);
  }
}

async function copyCliOutput(entryId) {
  const entry = cliTranscriptEntries.find(item => item.id === entryId);
  if (!entry) return;
  const text = entry.output || '';
  try {
    await navigator.clipboard.writeText(text);
    updateNetworkToast('CLI output copied', true);
    setTimeout(() => updateNetworkToast('', false), 1500);
  } catch {
    window.prompt('Copy CLI output', text);
  }
}

function stopCliPrompt() {
  if (cliAbortController) {
    cliAbortController.abort();
  }
}

function setupStatusItem(label, value, className) {
  return '<div class="setup-status-item">' +
    '<div class="setup-status-label">' + escapeHtml(label) + '</div>' +
    '<div class="setup-status-value ' + (className || '') + '">' + escapeHtml(value || 'Unknown') + '</div>' +
  '</div>';
}

async function openSetupPanel() {
  const modal = document.getElementById('setup-modal');
  const content = document.getElementById('setup-content');
  if (!modal || !content) return;
  modal.classList.add('visible');
  content.innerHTML = '<div class="spinner"></div>';

  try {
    const response = await fetch('/api/setup/status', { cache: 'no-store' });
    if (!response.ok) throw new Error('Setup status failed (' + response.status + ')');
    latestSetupStatus = await response.json();
    renderSetupPanel(latestSetupStatus);
  } catch (err) {
    content.innerHTML = '<div class="chat-placeholder" style="padding: 1rem;">' +
      '<span class="material-symbols-outlined chat-placeholder-icon" style="color: var(--color-red);">error</span>' +
      '<h3>Setup unavailable</h3>' +
      '<p>' + escapeHtml(err.message) + '</p>' +
      '</div>';
  }
}

function closeSetupPanel() {
  const modal = document.getElementById('setup-modal');
  if (modal) modal.classList.remove('visible');
}

function renderSetupPanel(status) {
  const content = document.getElementById('setup-content');
  if (!content) return;

  const bridge = status.bridge || {};
  const cli = status.cli || {};
  const antigravity = status.antigravity || {};
  const launchAgent = status.launchAgent || {};
  const installText = window.matchMedia('(display-mode: standalone)').matches
    ? 'Installed'
    : (deferredInstallPrompt ? 'Install available' : 'Use browser install menu');

  content.innerHTML =
    '<div class="setup-hero">' +
      '<div class="setup-qr"><img src="/api/setup/qr.svg?ts=' + Date.now() + '" alt="Bridge login QR code"></div>' +
      '<div>' +
        '<div class="modal-section-label">Phone Login</div>' +
        '<div style="color:var(--text-primary); font-weight:700; font-size:1rem;">Scan from a Tailscale-connected device</div>' +
        '<div class="setup-url" id="setup-login-url">' + escapeHtml(bridge.loginUrl || bridge.publicUrl || '') + '</div>' +
        '<button class="modal-btn modal-btn-secondary" style="margin-top:0.65rem;" onclick="installPwaIfAvailable()">Install App</button>' +
      '</div>' +
    '</div>' +
    '<div class="setup-grid">' +
      setupStatusItem('Tailscale', bridge.tailscaleIp || 'Offline', bridge.tailscaleIp ? 'ok' : 'bad') +
      setupStatusItem('Auth', bridge.authRequired ? 'Token required' : 'Tailnet only', bridge.authRequired ? 'ok' : 'warn') +
      setupStatusItem('CLI', cli.available ? ('Ready: ' + (cli.version || 'agy')) : 'Missing', cli.available ? 'ok' : 'bad') +
      setupStatusItem('Desktop', antigravity.running ? 'Connected' : 'Offline', antigravity.running ? 'ok' : 'warn') +
      setupStatusItem('LaunchAgent', launchAgent.loaded ? 'Loaded' : (launchAgent.exists ? 'Installed, not loaded' : 'Not installed'), launchAgent.loaded ? 'ok' : 'warn') +
      setupStatusItem('PWA', installText, window.matchMedia('(display-mode: standalone)').matches ? 'ok' : 'warn') +
    '</div>';
}

async function copySetupLoginUrl() {
  const url = latestSetupStatus?.bridge?.loginUrl || document.getElementById('setup-login-url')?.textContent || '';
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    updateNetworkToast('Bridge URL copied', true);
    setTimeout(() => updateNetworkToast('', false), 1600);
  } catch {
    window.prompt('Copy bridge URL', url);
  }
}

async function installPwaIfAvailable() {
  if (!deferredInstallPrompt) {
    updateNetworkToast('Use your browser menu to install', true);
    setTimeout(() => updateNetworkToast('', false), 2200);
    return;
  }
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice.catch(() => null);
  deferredInstallPrompt = null;
  if (latestSetupStatus) renderSetupPanel(latestSetupStatus);
}

// Load trajectories once ready
window.addEventListener('DOMContentLoaded', async () => {
  registerServiceWorker();
  updateFullAccessControls();
  updateNetworkToast('', !navigator.onLine);
  lastConnectionCheckTime = Date.now();
  lastModelLoadTime = Date.now();
  await checkConnectionStatus();
  await loadCliStatus();
  await loadModels();
  await loadConversations();
  
  const promptInput = document.getElementById('prompt-input');
  if (promptInput) {
    promptInput.addEventListener('paste', handlePromptPaste);
    promptInput.addEventListener('dragover', handleDragOver);
    promptInput.addEventListener('drop', handleDrop);
  }
});

function selectConversation(id, summary) {
  activeCascadeId = id;
  setViewMode('desktop');
  const activeTitle = document.getElementById('active-title');
  activeTitle.innerHTML = '';
  const icon = document.createElement('span');
  icon.className = 'material-symbols-outlined';
  icon.style.color = 'var(--color-indigo-light)';
  icon.textContent = 'chat';
  const label = document.createElement('span');
  label.textContent = summary || 'Untitled';
  activeTitle.appendChild(icon);
  activeTitle.appendChild(label);
  
  // Update selected state in sidebar
  const items = document.querySelectorAll('.convo-item');
  items.forEach(el => {
    el.classList.remove('selected');
    if (el.dataset.cascadeId === id) {
      el.classList.add('selected');
    }
  });

  // Update model select dropdown to match the selected conversation's model
  const selectEl = document.getElementById('model-select');
  if (selectEl) {
    if (selectedModels[id]) {
      selectEl.value = selectedModels[id];
    } else if (defaultModelId) {
      selectEl.value = defaultModelId;
    }
    updateQuotaDisplay();
  }

  // Enable text inputs
  document.getElementById('prompt-input').disabled = false;
  document.getElementById('prompt-input').placeholder = "Ask Antigravity Bridge";
  document.getElementById('send-btn').disabled = false;
  const attachBtn = document.getElementById('attach-btn');
  if (attachBtn) attachBtn.disabled = false;
  removeAttachedImage();

  // Start dynamic real-time polling
  if (pollInterval) clearInterval(pollInterval);
  lastStepsJson = '';
  lastStepsLength = 0;
  currentPollIntervalMs = 1500;

  fetchActiveTrajectory();
  pollInterval = setInterval(fetchActiveTrajectory, currentPollIntervalMs);

  toggleSidebar(false); // Close sidebar on mobile drawer
}

async function fetchActiveTrajectory() {
  if (!activeCascadeId) return;
  try {
    // Periodically refresh the connection status and models list (updates remaining quota)
    const now = Date.now();
    if (now - lastConnectionCheckTime >= 15000) {
      lastConnectionCheckTime = now;
      checkConnectionStatus();
    }
    if (now - lastModelLoadTime >= 60000) {
      lastModelLoadTime = now;
      loadModels();
    }

    const response = await fetch('/exa.language_server_pb.LanguageServerService/GetCascadeTrajectory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cascadeId: activeCascadeId })
    });
    if (!response.ok) throw new Error('Failed to fetch trajectory');
    const data = await response.json();
    const steps = data?.trajectory?.steps || [];
    
    // Check if any step is currently running or if the agent is still working
    let isAgentRunning = false;
    if (steps.length > 0) {
      const lastStep = steps[steps.length - 1];
      const status = lastStep.status || '';
      if (status === 'CORTEX_STEP_STATUS_RUNNING' || status === 'running') {
        isAgentRunning = true;
      }
    }

    // Adapt polling rate: fast when thinking/running, slow when idle to save battery & network bandwidth
    if (isThinking || isAgentRunning) {
      updatePollingInterval(400); // 400ms fast-poll
    } else {
      updatePollingInterval(2500); // 2.5s slow-poll
    }

    // Extract currently active model and config from trajectory config
    const metadatas = data?.trajectory?.executorMetadatas || [];
    let activeModelName = '';
    let activeConfig = null;
    for (let i = metadatas.length - 1; i >= 0; i--) {
      if (metadatas[i]?.cascadeConfig) {
        activeConfig = metadatas[i].cascadeConfig;
        if (metadatas[i].cascadeConfig.plannerConfig?.modelName) {
          activeModelName = metadatas[i].cascadeConfig.plannerConfig.modelName;
        }
        break;
      }
    }
    
    if (activeConfig) {
      activeCascadeConfigs[activeCascadeId] = activeConfig;
    }
    
    // Update model dropdown only if the user hasn't explicitly selected another model
    if (activeModelName && availableModels[activeModelName]) {
      const selectEl = document.getElementById('model-select');
      if (selectEl && !selectedModels[activeCascadeId]) {
        selectedModels[activeCascadeId] = activeModelName;
        selectEl.value = activeModelName;
        updateQuotaDisplay();
      }
    }

    renderTrajectorySteps(steps, data);
  } catch (err) {
    console.error("Polling error:", err);
    // Reset thinking state on polling failure to unlock UI
    isThinking = false;
    updateInputStates([]);
    checkConnectionStatus();
  }
}

// Step rendering parsing logic
function renderTrajectorySteps(steps, data) {
  const truncationKey = data?.truncated ? `truncated-${data.totalStepsCount}` : 'full';
  const currentJson = JSON.stringify(steps) + '-' + truncationKey;
  if (currentJson === lastStepsJson) return; // Skip DOM updates if identical
  
  lastStepsJson = currentJson;
  lastStepsLength = steps.length;

  const chatContainer = document.getElementById('chat-container');
  const isAtBottom = chatContainer.scrollHeight - chatContainer.clientHeight - chatContainer.scrollTop < 80;

  const fragment = document.createDocumentFragment();

  // Prepend truncation banner if applicable
  if (data && data.truncated) {
    const banner = document.createElement('div');
    banner.className = 'truncation-banner';
    banner.innerHTML = '<span class="material-symbols-outlined" style="font-size: 1.1rem; vertical-align: middle;">info</span>' +
      '<span>Showing last 60 of ' + (data.totalStepsCount || steps.length) + ' steps (older history truncated for mobile performance)</span>';
    fragment.appendChild(banner);
  }

  steps.forEach((step, index) => {
    const type = step.type;
    const status = step.status || '';
    const isWaiting = (status === 'CORTEX_STEP_STATUS_WAITING' || status === 'waiting');
    const stepIndex = getInteractionTarget(step, index).stepIndex;

    // 1. User Inputs
    if (type === 'CORTEX_STEP_TYPE_USER_INPUT' && step.userInput) {
      const items = step.userInput.items || [];
      const renderItems = items.length > 0 ? items : [{ text: '' }];
      renderItems.forEach(item => {
        const images = resolveUserInputImages(step.userInput, item.text || '');
        if (item.text || images.length > 0) {
          appendMessageRow(fragment, 'user', 'You', item.text, null, images);
        }
      });
    }

    // 2. Agent responses / Thinking / Tool calls
    else if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' && step.plannerResponse) {
      const pr = step.plannerResponse;
      const text = pr.response || pr.modifiedResponse;
      
      if (text) {
        appendMessageRow(fragment, 'agent', 'Antigravity', text, pr.thinking);
      } else if (pr.thinking) {
        appendMessageRow(fragment, 'agent', 'Antigravity', '', pr.thinking);
      }

      // If tool calls are queued but not completed yet
      if (pr.toolCalls && pr.toolCalls.length > 0 && status !== 'CORTEX_STEP_STATUS_DONE') {
        pr.toolCalls.forEach(tc => {
          let summary = '';
          try {
            const args = JSON.parse(tc.argumentsJson);
            summary = args.toolSummary || args.toolAction || '';
          } catch(e) {}
          appendToolAccordion(fragment, tc.name, summary, isWaiting ? 'CORTEX_STEP_STATUS_WAITING' : 'CORTEX_STEP_STATUS_RUNNING', tc.argumentsJson, 'settings');
        });
      }

      // Render approval card if this step is WAITING for user interaction
      if (isWaiting) {
        appendApprovalCard(fragment, stepIndex, step);
      }
    }

    // 3. Tool Execution Details
    else if (type === 'CORTEX_STEP_TYPE_RUN_COMMAND' && step.runCommand) {
      const cmd = step.runCommand;
      const cmdLine = cmd.commandLine || '';
      const output = cmd.output || cmd.errorMessage || '';
      const detail = 'Command:\n' + cmdLine + '\n\nCwd:\n' + (cmd.cwd || '') + '\n\nExit Code:\n' + (cmd.exitCode !== undefined ? cmd.exitCode : 'Pending') + '\n\nOutput:\n' + output;
      appendToolAccordion(fragment, 'run_command', cmdLine, status, detail, 'terminal');
      if (isWaiting) appendApprovalCard(fragment, stepIndex, step);
    }

    else if (type === 'CORTEX_STEP_TYPE_LIST_DIRECTORY' && step.listDirectory) {
      const ld = step.listDirectory;
      const path = ld.directoryPathUri || '';
      const detail = 'Directory:\n' + path + '\n\n' + (step.error ? 'Error:\n' + JSON.stringify(step.error, null, 2) : 'Listing completed.');
      appendToolAccordion(fragment, 'list_dir', path, status, detail, 'folder');
      if (isWaiting) appendApprovalCard(fragment, stepIndex, step);
    }

    else if (type === 'CORTEX_STEP_TYPE_VIEW_FILE' && step.viewFile) {
      const vf = step.viewFile;
      const path = vf.absolutePathUri || '';
      const detail = 'File:\n' + path + '\n\nContent:\n' + (vf.content || '');
      appendToolAccordion(fragment, 'view_file', path, status, detail, 'visibility');
      if (isWaiting) appendApprovalCard(fragment, stepIndex, step);
    }

    else if (type === 'CORTEX_STEP_TYPE_GREP_SEARCH' && step.grepSearch) {
      const gs = step.grepSearch;
      const path = gs.searchPathUri || '';
      const query = gs.query || '';
      let detail = 'Search Path:\n' + path + '\n\nQuery:\n' + query + '\n\nResults:\n';
      if (gs.results && gs.results.length > 0) {
        gs.results.forEach(r => {
          detail += 'File: ' + r.relativePath + ' (Line ' + r.lineNumber + '):\n' + r.content + '\n\n';
        });
      } else {
        detail += gs.rawOutput || 'No matches found.';
      }
      appendToolAccordion(fragment, 'grep_search', query, status, detail, 'search');
      if (isWaiting) appendApprovalCard(fragment, stepIndex, step);
    }

    else if (type === 'CORTEX_STEP_TYPE_CODE_ACTION' && step.codeAction) {
      const ca = step.codeAction;
      const spec = ca.actionSpec || {};
      const desc = ca.description || '';
      let toolName = 'code_action';
      let subtitle = desc;
      let detail = '';

      if (spec.createFile) {
        toolName = 'write_to_file';
        subtitle = spec.createFile.file ? (spec.createFile.file.absoluteUri || desc) : desc;
        detail = 'Instruction:\n' + (spec.createFile.instruction || '') + '\n\nContent:\n' + (spec.createFile.content || '');
      } else if (spec.command) {
        const cmd = spec.command;
        toolName = 'replace_file_content';
        subtitle = cmd.file ? (cmd.file.absoluteUri || desc) : desc;
        detail = 'Instruction:\n' + (cmd.instruction || '') + '\n\nChanges:\n';
        if (cmd.replacementChunks) {
          cmd.replacementChunks.forEach((chunk, i) => {
            detail += 'Chunk #' + (i+1) + ':\n';
            if (chunk.startLine) detail += 'Lines ' + chunk.startLine + '-' + chunk.endLine + '\n';
            detail += 'Target Content:\n' + chunk.targetContent + '\n\nReplacement Content:\n' + chunk.replacementContent + '\n\n';
          });
        }
      }
      
      if (ca.actionResult) {
        detail += '\nResult:\n' + JSON.stringify(ca.actionResult, null, 2);
      }
      appendToolAccordion(fragment, toolName, subtitle, status, detail, 'edit');
      if (isWaiting) appendApprovalCard(fragment, stepIndex, step);
    }

    else if (type === 'CORTEX_STEP_TYPE_SEARCH_WEB' && step.searchWeb) {
      const sw = step.searchWeb;
      const detail = 'Query:\n' + sw.query + '\n\nSummary:\n' + (sw.summary || '');
      appendToolAccordion(fragment, 'search_web', sw.query, status, detail, 'language');
      if (isWaiting) appendApprovalCard(fragment, stepIndex, step);
    }

    else if (type === 'CORTEX_STEP_TYPE_ASK_QUESTION' && step.askQuestion) {
      const aq = step.askQuestion;
      let detail = '';
      if (aq.questions) {
        aq.questions.forEach(q => {
          detail += 'Question: ' + q.question + '\n\nOptions:\n';
          if (q.options) {
            q.options.forEach(o => {
              detail += '- [ ] ' + o.text + '\n';
            });
          }
        });
      }
      appendToolAccordion(fragment, 'ask_question', 'Question for User', status, detail, 'help_outline');
      if (isWaiting) appendApprovalCard(fragment, stepIndex, step);
    }

    else if (type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE' && step.errorMessage) {
      appendMessageRow(fragment, 'error', 'Error', step.errorMessage.message || 'An error occurred.');
    }

    else if (type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE' && step.systemMessage) {
      appendMessageRow(fragment, 'system', 'System', step.systemMessage.message || '');
    }

    // Catch-all: if ANY step type is WAITING and we didn't already render an approval card
    else if (isWaiting) {
      appendApprovalCard(fragment, stepIndex, step);
    }
  });

  // Check if server has registered our optimistic message
  if (optimisticMessage) {
    const hasOptimistic = steps.some(step => {
      if (step.type !== 'CORTEX_STEP_TYPE_USER_INPUT' || !step.userInput) return false;
      const targetText = optimisticMessage === '[Attached Image]' ? '' : optimisticMessage;
      const userInputItems = step.userInput.items || [];
      const hasText = targetText === ''
        ? userInputItems.length === 0 || userInputItems.some(item => (item.text || '') === targetText)
        : userInputItems.some(item => (item.text || '') === targetText);
      const hasImg = optimisticImageAttachment ? hasRenderableImageAttachment(resolveUserInputImages(step.userInput, targetText)) : true;
      return hasText && hasImg;
    });
    if (hasOptimistic) {
      optimisticMessage = null; // Server has it, clear optimistic state
      optimisticImageAttachment = null;
    }
  }

  // If the server hasn't returned the optimistic message yet, append it at the end
  if (optimisticMessage) {
    appendMessageRow(fragment, 'user', 'You', optimisticMessage === '[Attached Image]' ? '' : optimisticMessage, null, optimisticImageAttachment ? [optimisticImageAttachment] : null);
  }

  // Render items
  chatContainer.innerHTML = '';
  chatContainer.appendChild(fragment);

  // Auto scroll
  if (isAtBottom || steps.length <= 2 || optimisticMessage) {
    chatContainer.scrollTop = chatContainer.scrollHeight;
  }

  // Update input disabled states based on steps
  updateInputStates(steps);
}

// Helper to append standard message rows
function appendMessageRow(fragment, type, sender, content, thinking, images) {
  const row = document.createElement('div');
  row.className = 'message-row ' + type;
  
  const avatarCol = document.createElement('div');
  avatarCol.className = 'message-avatar-col';
  const avatar = document.createElement('div');
  avatar.className = 'avatar ' + type;
  if (type === 'user') {
    avatar.textContent = 'U';
  } else if (type === 'agent') {
    avatar.innerHTML = '<img class="avatar-logo" src="/assets/antigravity-logo.png" alt="" aria-hidden="true">';
  } else if (type === 'system') {
    avatar.innerHTML = '<span class="material-symbols-outlined" style="font-size: 1rem;">settings</span>';
  } else {
    avatar.innerHTML = '<span class="material-symbols-outlined" style="font-size: 1rem;">error</span>';
  }
  avatarCol.appendChild(avatar);
  row.appendChild(avatarCol);

  const contentCol = document.createElement('div');
  contentCol.className = 'message-content-col';

  const senderName = document.createElement('div');
  senderName.className = 'message-sender-name';
  senderName.textContent = sender;
  contentCol.appendChild(senderName);

  // Render thought process
  if (thinking) {
    const thinkingDetails = document.createElement('details');
    thinkingDetails.className = 'thinking-details';
    thinkingDetails.open = true;
    const thinkingSummary = document.createElement('summary');
    thinkingSummary.innerHTML = '<span class="material-symbols-outlined" style="font-size: 0.95rem;">psychology</span><span>Thought Process</span>';
    thinkingDetails.appendChild(thinkingSummary);
    
    const thinkingContent = document.createElement('div');
    thinkingContent.className = 'thinking-content';
    thinkingContent.textContent = thinking;
    thinkingDetails.appendChild(thinkingContent);
    contentCol.appendChild(thinkingDetails);
  }

  // Render body text and images
  if (content || (images && images.length > 0)) {
    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    if (content) {
      if (type === 'agent') {
        bubble.innerHTML = safeParseMd(content);
        safeHighlight(bubble);
      } else {
        bubble.textContent = content;
      }
    }
    
    if (images && images.length > 0) {
      const imagesContainer = document.createElement('div');
      imagesContainer.className = 'message-images-container';
      images.forEach(img => {
        const src = getAttachmentImageSrc(img);
        
        if (src) {
          const imgEl = document.createElement('img');
          imgEl.src = src;
          imgEl.alt = img.caption || 'Attached Image';
          imgEl.className = 'message-image';
          imgEl.onclick = () => {
            const win = window.open();
            win.document.write(`<img src="${src}" style="max-width:100%; max-height:100vh; display:block; margin:auto;" />`);
          };
          imagesContainer.appendChild(imgEl);
        }
      });
      bubble.appendChild(imagesContainer);
    }
    
    contentCol.appendChild(bubble);
  }

  row.appendChild(contentCol);
  fragment.appendChild(row);
}

// Helper to append Tool Accordions matching Antigravity details
function appendToolAccordion(fragment, name, subtitle, status, detail, iconName) {
  const row = document.createElement('div');
  row.className = 'message-row system-tool';
  
  const avatarCol = document.createElement('div');
  avatarCol.className = 'message-avatar-col';
  const avatar = document.createElement('div');
  avatar.className = 'avatar tool';
  avatar.innerHTML = '<span class="material-symbols-outlined" style="font-size: 0.95rem;">construction</span>';
  avatarCol.appendChild(avatar);
  row.appendChild(avatarCol);

  const contentCol = document.createElement('div');
  contentCol.className = 'message-content-col';

  const details = document.createElement('details');
  details.className = 'tool-accordion';
  
  let statusClass = 'running';
  if (status === 'CORTEX_STEP_STATUS_DONE' || status === 'done') statusClass = 'success';
  if (status === 'CORTEX_STEP_STATUS_ERROR' || status === 'error') statusClass = 'error';

  const summary = document.createElement('summary');
  const icon = iconName || 'settings';
  
  let shortSubtitle = subtitle || '';
  if (shortSubtitle.length > 50) {
    shortSubtitle = shortSubtitle.substring(0, 47) + '...';
  }

  summary.innerHTML = '<span class="material-symbols-outlined tool-accordion-icon">' + icon + '</span>' +
    '<span class="tool-accordion-title">' + name + '</span>' +
    '<span class="tool-accordion-subtitle">' + shortSubtitle + '</span>' +
    '<div class="tool-accordion-status">' +
      '<span class="tool-status-dot ' + statusClass + '"></span>' +
    '</div>';
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'tool-accordion-body';
  
  const pre = document.createElement('pre');
  pre.textContent = detail;
  body.appendChild(pre);
  
  details.appendChild(body);
  contentCol.appendChild(details);
  
  row.appendChild(contentCol);
  fragment.appendChild(row);
}

// Send messages proxy
async function sendPrompt() {
  if (activeViewMode === 'cli') {
    return sendCliPrompt();
  }

  const input = document.getElementById('prompt-input');
  const prompt = input.value.trim();
  if ((!prompt && !attachedImage) || !activeCascadeId || isThinking) return;

  input.value = '';
  isThinking = true;
  
  const imageToSend = attachedImage;
  if (imageToSend) {
    optimisticImageAttachment = imageToSend;
    removeAttachedImage();
  } else {
    optimisticImageAttachment = null;
  }
  
  optimisticMessage = prompt || (imageToSend ? '[Attached Image]' : '');

  // Immediately lock UI inputs
  updateInputStates([]);

  const chatContainer = document.getElementById('chat-container');
  const placeholder = document.getElementById('chat-placeholder');
  if (placeholder) placeholder.remove();

  // Optimistically append the user prompt immediately
  const fragment = document.createDocumentFragment();
  appendMessageRow(fragment, 'user', 'You', prompt, null, imageToSend ? [imageToSend] : null);
  chatContainer.appendChild(fragment);
  chatContainer.scrollTop = chatContainer.scrollHeight;

  try {
    const payload = {
      cascadeId: activeCascadeId,
      items: [
        {
          text: prompt || ""
        }
      ]
    };

    if (imageToSend) {
      payload.media = [buildMediaAttachment(imageToSend)];
      rememberSentImageAttachment(activeCascadeId, prompt || '', imageToSend);
    }

    const selectEl = document.getElementById('model-select');
    if (selectEl && selectEl.value) {
      payload.selectedModel = selectEl.value;
    }

    // Attach cached cascadeConfig to bypass server-side trajectory fetch latency
    if (activeCascadeConfigs[activeCascadeId]) {
      payload.cascadeConfig = JSON.parse(JSON.stringify(activeCascadeConfigs[activeCascadeId]));
    }

    // Force fast polling immediately when a message is sent
    updatePollingInterval(400);

    // Call fetch in the background without blocking the UI thread
    fetch('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(async (response) => {
      if (!response.ok) {
        const text = await response.text();
        showErrorInChat('API Error (' + response.status + '): ' + text);
      }
    }).catch((err) => {
      showErrorInChat('[Command failed] ' + err.message);
    }).finally(() => {
      isThinking = false;
      // Triggers polling to re-evaluate and possibly enable inputs
      fetchActiveTrajectory();
    });

  } catch (err) {
    showErrorInChat('[Setup failed] ' + err.message);
    isThinking = false;
    fetchActiveTrajectory();
  }
}

// ===== Permission Approval System =====

// Track which steps we've already submitted approvals for (to prevent double-click)
let pendingApprovals = new Set();
let resolvedApprovals = {}; // stepIndex -> 'approved' | 'rejected'
let autoApprovedApprovals = new Set();

function getRequestedPermission(step) {
  const requested = step.requestedInteraction;
  if (!requested) return null;
  if (requested.permission) return requested.permission;
  if (requested.interaction?.case === 'permission') return requested.interaction.value;
  return null;
}

function getInteractionTarget(step, fallbackStepIndex) {
  const sourceInfo = step?.metadata?.sourceTrajectoryStepInfo || {};
  return {
    cascadeId: sourceInfo.cascadeId || activeCascadeId,
    trajectoryId: sourceInfo.trajectoryId || activeCascadeId,
    stepIndex: Number.isInteger(sourceInfo.stepIndex)
      ? sourceInfo.stepIndex
      : (Number.isInteger(step?.bridgeOriginalStepIndex) ? step.bridgeOriginalStepIndex : fallbackStepIndex)
  };
}

function buildRunCommandApproval(commandLine, approved) {
  return {
    confirm: approved,
    proposedCommandLine: commandLine,
    submittedCommandLine: commandLine
  };
}

/**
 * Determines the interaction configuration based on the step's type and content.
 * Maps step fields to the correct protobuf interaction payload.
 */
function getInteractionConfig(step) {
  const type = step.type || '';
  const requestedPermission = getRequestedPermission(step);

  // Run-command approvals are command interactions even when the backend also
  // exposes them as a permission request.
  if (type === 'CORTEX_STEP_TYPE_RUN_COMMAND' && step.runCommand) {
    const cmdLine = step.runCommand.proposedCommandLine || step.runCommand.commandLine || '';
    return {
      title: 'Run Command',
      icon: 'terminal',
      description: cmdLine + (step.runCommand.cwd ? '\nWorkdir: ' + step.runCommand.cwd : ''),
      interactionCase: 'runCommand',
      approveValue: buildRunCommandApproval(cmdLine, true),
      rejectValue: buildRunCommandApproval(cmdLine, false)
    };
  }

  if (requestedPermission) {
    const resource = requestedPermission.resource || {};
    const action = resource.action || '';
    const target = resource.target || '';
    const toolSummary = step.metadata?.toolSummary || step.metadata?.toolAction || '';
    let title = 'Permission Request';
    let icon = 'shield';
    let description = toolSummary || 'The agent is requesting permission.';

    if (action === 'mcp') {
      title = 'MCP Tool Call';
      icon = 'extension';
      description = target ? 'Tool: ' + target : description;
    } else if (action || target) {
      description = 'Action: ' + (action || 'unknown') + (target ? '\nTarget: ' + target : '');
    }

    if (action === 'command') {
      return {
        title: 'Run Command',
        icon: 'terminal',
        description: target || description,
        interactionCase: 'runCommand',
        approveValue: buildRunCommandApproval(target, true),
        rejectValue: buildRunCommandApproval(target, false)
      };
    }

    return {
      title: title,
      icon: icon,
      description: description,
      interactionCase: 'permission',
      approveValue: { allow: true, scope: 1 },
      rejectValue: { allow: false }
    };
  }
  
  // Permission requests (file read/write, command execution, MCP)
  if (step.plannerResponse && step.plannerResponse.toolCalls && step.plannerResponse.toolCalls.length > 0) {
    const tc = step.plannerResponse.toolCalls[0];
    const toolName = tc.name || '';
    let description = '';
    let icon = 'shield';
    let title = 'Permission Request';
    
    try {
      const args = JSON.parse(tc.argumentsJson || '{}');
      
      if (toolName === 'ask_permission') {
        title = 'Permission Request';
        icon = 'shield';
        const action = args.Action || 'unknown';
        const target = args.Target || '';
        const reason = args.Reason || '';
        description = 'Action: ' + action + '\nTarget: ' + target;
        if (reason) description += '\nReason: ' + reason;
        
        return {
          title: title,
          icon: icon,
          description: description,
          interactionCase: 'permission',
          approveValue: { allow: true, scope: 1 },
          rejectValue: { allow: false }
        };
      }
      
      if (toolName === 'run_command') {
        title = 'Run Command';
        icon = 'terminal';
        const cmd = args.CommandLine || '';
        const cwd = args.Cwd || '';
        description = cmd;
        if (cwd) description += '\nWorkdir: ' + cwd;
        
        return {
          title: title,
          icon: icon,
          description: description,
          interactionCase: 'runCommand',
          approveValue: buildRunCommandApproval(cmd, true),
          rejectValue: buildRunCommandApproval(cmd, false)
        };
      }
      
      if (toolName.startsWith('call_mcp_tool') || toolName.startsWith('mcp_')) {
        title = 'MCP Tool Call';
        icon = 'extension';
        description = 'Tool: ' + toolName;
        if (args.ServerName) description += '\nServer: ' + args.ServerName;
        if (args.ToolName) description += '\nAction: ' + args.ToolName;
        
        return {
          title: title,
          icon: icon,
          description: description,
          interactionCase: 'permission',
          approveValue: { allow: true, scope: 1 },
          rejectValue: { allow: false }
        };
      }

      if (toolName === 'ask_question' || toolName === 'ask_user') {
        title = 'Question for You';
        icon = 'help_outline';
        description = args.Question || args.question || args.Prompt || args.prompt || 'Agent has a question';

        return {
          title: title,
          icon: icon,
          description: description,
          interactionCase: 'approvalInteraction',
          approveValue: { confirm: true },
          rejectValue: { confirm: false },
          autoApprovable: false
        };
      }
      
      // Generic tool approval (write_to_file, replace_file_content, etc.)
      title = 'Approve Action';
      icon = 'verified';
      const summary = args.toolSummary || args.toolAction || toolName;
      description = summary;
      if (args.TargetFile) description += '\nFile: ' + args.TargetFile;
      if (args.Description) description += '\n' + args.Description;
      
      return {
        title: title,
        icon: icon,
        description: description,
        interactionCase: 'approvalInteraction',
        approveValue: { confirm: true },
        rejectValue: { confirm: false }
      };
      
    } catch (e) {
      console.warn('[Approval] Failed to parse tool call args:', e);
    }
  }
  
  // Ask question step waiting for user response
  if (type === 'CORTEX_STEP_TYPE_ASK_QUESTION' && step.askQuestion) {
    const aq = step.askQuestion;
    let desc = '';
    if (aq.questions && aq.questions.length > 0) {
      desc = aq.questions[0].question || 'Agent has a question';
    }
    return {
      title: 'Question for You',
      icon: 'help_outline',
      description: desc,
      interactionCase: 'approvalInteraction',
      approveValue: { confirm: true },
      rejectValue: { confirm: false },
      autoApprovable: false
    };
  }
  
  // Code action waiting
  if (type === 'CORTEX_STEP_TYPE_CODE_ACTION' && step.codeAction) {
    const ca = step.codeAction;
    const desc = ca.description || 'Code modification';
    return {
      title: 'Approve Code Change',
      icon: 'edit',
      description: desc,
      interactionCase: 'approvalInteraction',
      approveValue: { confirm: true },
      rejectValue: { confirm: false }
    };
  }
  
  // Fallback for unknown waiting steps
  return {
    title: 'Action Pending Approval',
    icon: 'shield',
    description: 'The agent is waiting for your permission to proceed.',
    interactionCase: 'approvalInteraction',
    approveValue: { confirm: true },
    rejectValue: { confirm: false }
  };
}

function getApprovalKey(stepIndex, step) {
  const target = getInteractionTarget(step, stepIndex);
  return target.cascadeId + '-' + target.trajectoryId + '-' + target.stepIndex;
}

function shouldAutoApproveStep(stepIndex, step, config) {
  if (!fullAccessMode || activeViewMode !== 'desktop') return false;
  if (resolvedApprovals[stepIndex]) return false;
  if (config && config.autoApprovable === false) return false;
  return !pendingApprovals.has(getApprovalKey(stepIndex, step));
}

function maybeAutoApproveStep(stepIndex, step, config) {
  if (!shouldAutoApproveStep(stepIndex, step, config)) return false;
  submitUserInteraction(stepIndex, true, step, { auto: true });
  return true;
}

/**
 * Submits an approval or rejection interaction to the Antigravity backend.
 */
async function submitUserInteraction(stepIndex, approved, step, options = {}) {
  const target = getInteractionTarget(step, stepIndex);
  const approvalKey = getApprovalKey(stepIndex, step);
  if (pendingApprovals.has(approvalKey)) return; // prevent double-click
  pendingApprovals.add(approvalKey);
  
  const config = getInteractionConfig(step);
  const interactionValue = approved ? config.approveValue : config.rejectValue;
  
  const payload = {
    cascadeId: target.cascadeId,
    interaction: {
      trajectoryId: target.trajectoryId,
      stepIndex: target.stepIndex,
      interaction: {
        case: config.interactionCase,
        value: interactionValue
      }
    }
  };
  
  console.log('[Approval] Submitting:', JSON.stringify(payload));
  
  // Update UI immediately
  resolvedApprovals[stepIndex] = approved ? 'approved' : 'rejected';
  if (approved && options.auto) {
    autoApprovedApprovals.add(stepIndex);
  } else {
    autoApprovedApprovals.delete(stepIndex);
  }
  
  // Update the card in-place without waiting for poll
  const card = document.querySelector('[data-approval-step="' + stepIndex + '"]');
  if (card) {
    card.classList.add(approved ? 'approval-resolved' : 'approval-rejected');
    const label = card.querySelector('.approval-label');
    if (label) label.textContent = approved ? 'APPROVED' : 'REJECTED';
    const btns = card.querySelector('.approval-buttons');
    if (btns) {
      const grantedText = options.auto ? 'Auto-approved by Full access' : 'Permission granted';
      btns.innerHTML = '<span style="font-size: 0.8rem; color: ' + (approved ? 'var(--color-green)' : 'var(--color-red)') + '; display: flex; align-items: center; gap: 0.4rem;">' +
        '<span class="material-symbols-outlined" style="font-size: 1rem;">' + (approved ? 'check_circle' : 'cancel') + '</span>' +
        '<span>' + (approved ? grantedText : 'Permission denied') + '</span></span>';
    }
  }
  
  try {
    const response = await fetch('/exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    
    if (!response.ok) {
      const errText = await response.text();
      console.error('[Approval] Backend error:', response.status, errText);
      showErrorInChat('Approval failed (' + response.status + '): ' + errText);
    } else {
      console.log('[Approval] Successfully submitted', approved ? 'APPROVE' : 'REJECT', 'for step', stepIndex);
    }
    
    // Force fast polling to pick up the agent's reaction
    updatePollingInterval(400);
    setTimeout(() => fetchActiveTrajectory(), 500);
    
  } catch (err) {
    console.error('[Approval] Network error:', err);
    showErrorInChat('Approval request failed: ' + err.message);
  } finally {
    pendingApprovals.delete(approvalKey);
  }
}

/**
 * Renders an interactive approval card inline in the chat feed.
 */
function appendApprovalCard(fragment, stepIndex, step) {
  const config = getInteractionConfig(step);
  const autoApprovedNow = maybeAutoApproveStep(stepIndex, step, config);
  const resolved = resolvedApprovals[stepIndex];
  const wasAutoApproved = autoApprovedNow || autoApprovedApprovals.has(stepIndex);
  
  const row = document.createElement('div');
  row.className = 'message-row system-tool';
  
  // Avatar column
  const avatarCol = document.createElement('div');
  avatarCol.className = 'message-avatar-col';
  const avatar = document.createElement('div');
  avatar.className = 'avatar tool';
  avatar.style.borderColor = 'rgba(245, 158, 11, 0.3)';
  avatar.style.background = 'rgba(245, 158, 11, 0.08)';
  avatar.innerHTML = '<span class="material-symbols-outlined" style="font-size: 1rem; color: var(--color-amber);">' + config.icon + '</span>';
  avatarCol.appendChild(avatar);
  row.appendChild(avatarCol);
  
  // Content column
  const contentCol = document.createElement('div');
  contentCol.className = 'message-content-col';
  
  const card = document.createElement('div');
  card.className = 'approval-card' + (resolved === 'approved' ? ' approval-resolved' : '') + (resolved === 'rejected' ? ' approval-rejected' : '');
  card.setAttribute('data-approval-step', stepIndex);
  
  // Header with pulse
  const header = document.createElement('div');
  header.className = 'approval-header';
  header.innerHTML = '<span class="approval-pulse"></span>' +
    '<span class="approval-label">' + (resolved === 'approved' ? 'APPROVED' : resolved === 'rejected' ? 'REJECTED' : 'AWAITING APPROVAL') + '</span>';
  card.appendChild(header);
  
  // Title
  const title = document.createElement('div');
  title.className = 'approval-title';
  title.innerHTML = '<span class="material-symbols-outlined">' + config.icon + '</span>' +
    '<span>' + config.title + '</span>';
  card.appendChild(title);
  
  // Description
  if (config.description) {
    const desc = document.createElement('div');
    desc.className = 'approval-desc';
    desc.textContent = config.description;
    card.appendChild(desc);
  }
  
  // Buttons or resolved status
  const btnsDiv = document.createElement('div');
  btnsDiv.className = 'approval-buttons';
  
  if (resolved) {
    const isApproved = resolved === 'approved';
    const grantedText = isApproved && wasAutoApproved ? 'Auto-approved by Full access' : 'Permission granted';
    btnsDiv.innerHTML = '<span style="font-size: 0.8rem; color: ' + (isApproved ? 'var(--color-green)' : 'var(--color-red)') + '; display: flex; align-items: center; gap: 0.4rem;">' +
      '<span class="material-symbols-outlined" style="font-size: 1rem;">' + (isApproved ? 'check_circle' : 'cancel') + '</span>' +
      '<span>' + (isApproved ? grantedText : 'Permission denied') + '</span></span>';
  } else {
    const approveBtn = document.createElement('button');
    approveBtn.className = 'approval-btn approval-btn-approve';
    approveBtn.innerHTML = '<span class="material-symbols-outlined">check_circle</span><span>Approve</span>';
    approveBtn.onclick = function() { submitUserInteraction(stepIndex, true, step); };
    
    const rejectBtn = document.createElement('button');
    rejectBtn.className = 'approval-btn approval-btn-reject';
    rejectBtn.innerHTML = '<span class="material-symbols-outlined">cancel</span><span>Reject</span>';
    rejectBtn.onclick = function() { submitUserInteraction(stepIndex, false, step); };
    
    btnsDiv.appendChild(approveBtn);
    btnsDiv.appendChild(rejectBtn);
  }
  
  card.appendChild(btnsDiv);
  contentCol.appendChild(card);
  row.appendChild(contentCol);
  fragment.appendChild(row);
}
