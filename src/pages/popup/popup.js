/**
 * Popup: quick translation, session-scoped language/model choice, read-aloud voice, history.
 * Long-running tab jobs run in the service worker so the popup may close.
 */

import { isLocalMt } from '../../shared/local-mt.js';
import { localMtControls } from '../shared/local-mt-controls.js';
import { BACKGROUND_MESSAGES as M } from '../../shared/messages.js';
import { $, addOption, fillLanguageSelects, setBusy, setStatus as renderStatus, textElement } from '../shared/dom.js';
import { isFavoriteSelection, renderModelOptions, selectedModel } from '../shared/model-picker.js';
import {
  broadcastReadAloud,
  broadcastDisplayMode,
  broadcastSelectionEnabled,
  request,
  send,
  queryTabs
} from '../shared/runtime.js';
import { copyOutput } from '../shared/clipboard.js';
import { onVoicesChanged, renderVoiceSelect, speakSample } from '../shared/voices.js';

const PROMPT_SAVE_DEBOUNCE_MS = 500;
const state = { settings: {}, profiles: [], providers: [], models: [], favorites: [], errors: {} };
let promptSaveTimer;

const setStatus = (text, isError = false) => renderStatus($('status'), text, isError);
const currentModel = () => selectedModel($('model'));

// ---------------------------------------------------------------- rendering

function renderProviderSummary() {
  const selected = currentModel();
  const provider = state.providers.find((item) => item.id === selected.modelProvider);
  $('providerSummary').textContent = provider
    ? `${provider.name} · ${selected.model || 'choose a model'}`
    : 'Set up a provider to begin';
  refreshLocalMt();
}

function renderFavoriteButton() {
  const button = $('btnFavorite');
  const favorite = isFavoriteSelection($('model'), state.favorites);
  button.disabled = !currentModel().model;
  button.textContent = favorite ? '★' : '☆';
  button.title = favorite ? 'Remove favorite' : 'Add favorite';
}

/** `state.providers` holds only ready providers (see getAvailableModels), so non-empty means "some provider is ready". */
function emptyModelLabel() {
  return state.providers.length ? 'Select models in Settings' : 'Configure a provider in Settings';
}

function renderModels(preferredModel = state.settings.model, preferredProvider = state.settings.modelProvider) {
  renderModelOptions($('model'), {
    models: state.models,
    providers: state.providers,
    favorites: state.favorites,
    preferredModel,
    preferredProvider,
    emptyLabel: emptyModelLabel()
  });
  renderFavoriteButton();
  renderProviderSummary();
}

function renderPlacement(mode) {
  document.querySelectorAll('.mode-button').forEach((button) => {
    button.classList.toggle('active', button.dataset.mode === mode);
  });
}

async function renderHistory() {
  const response = await send({ type: M.GET_HISTORY });
  const list = $('historyList');
  list.replaceChildren();
  for (const item of response?.history || []) {
    const row = document.createElement('div');
    row.className = 'history-item';
    row.append(
      textElement('div', 'history-source', item.sourceText),
      textElement('div', 'history-result', item.translation)
    );
    list.appendChild(row);
  }
  if (!list.children.length) list.appendChild(textElement('p', 'status', 'No recent translations.'));
}

// ---------------------------------------------------------------- state sync

async function loadModels(force = false, preferred = {}) {
  const response = await request(
    force ? M.REFRESH_PROVIDER_MODELS : M.GET_AVAILABLE_MODELS,
    force ? {} : undefined,
    'Unable to load model catalog.'
  );
  state.models = response.models || [];
  state.favorites = response.favoriteModels || [];
  state.errors = response.errors || {};
  state.providers = response.providers || state.providers;
  renderModels(preferred.model, preferred.modelProvider);
  const error = Object.values(state.errors).find(Boolean);
  if (error) setStatus(error, true);
}

async function saveSession() {
  await send({
    type: M.SAVE_SETTINGS,
    payload: { ...currentModel(), fromLang: $('fromLang').value, toLang: $('toLang').value }
  });
}

async function saveSystemPrompt({ announce = false } = {}) {
  clearTimeout(promptSaveTimer);
  promptSaveTimer = undefined;
  const systemPrompt = $('systemPrompt').value.trim();
  await request(M.SAVE_DEFAULT_SETTINGS, { systemPrompt }, 'Unable to save the system prompt.');
  state.settings.systemPrompt = systemPrompt;
  if (announce) setStatus('Custom system prompt saved.');
}

function scheduleSystemPromptSave() {
  clearTimeout(promptSaveTimer);
  promptSaveTimer = setTimeout(
    () => saveSystemPrompt().catch((error) => setStatus(error.message, true)),
    PROMPT_SAVE_DEBOUNCE_MS
  );
}

function translationPayload() {
  return { ...currentModel(), fromLang: $('fromLang').value, toLang: $('toLang').value };
}

async function activeTabId() {
  const [tab] = await queryTabs({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab is available.');
  return tab.id;
}

// ---------------------------------------------------------------- actions

/** Runs a translation action with busy state; always saves a pending prompt edit first. */
async function runAction(button, busyLabel, startMessage, action) {
  setBusy(button, true, busyLabel);
  setStatus(startMessage);
  try {
    await saveSystemPrompt();
    setStatus(await action());
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    setBusy(button, false);
  }
}

async function translateDirect() {
  const text = $('directInput').value.trim();
  if (!text) return setStatus('Enter text to translate.', true);
  $('directOutput').hidden = true;
  return runAction($('btnDirectTranslate'), 'Translating…', '', async () => {
    const result = await request(M.TRANSLATE_TEXT, { ...translationPayload(), text }, 'Translation failed.');
    $('directOutputText').textContent = result.translation;
    $('directOutput').hidden = false;
    return 'Translation complete.';
  });
}

function translateSelection() {
  return runAction($('btnSelection'), 'Working…', 'Translation will continue even if this popup closes.', async () => {
    await request(
      M.TRANSLATE_SELECTION_IN_TAB,
      { ...translationPayload(), tabId: await activeTabId() },
      'Translation failed.'
    );
    return 'Translation inserted into the page.';
  });
}

function translatePage() {
  return runAction(
    $('btnTranslatePage'),
    'Translating…',
    'Page translation will continue even if this popup closes.',
    async () => {
      await request(
        M.TRANSLATE_PAGE_IN_TAB,
        { ...translationPayload(), tabId: await activeTabId() },
        'Page translation failed.'
      );
      return 'Translating visible text first; the rest is translated as you scroll.';
    }
  );
}

async function restorePage() {
  const button = $('btnRestorePage');
  setBusy(button, true, 'Restoring…');
  try {
    const result = await request(M.RESTORE_PAGE_IN_TAB, { tabId: await activeTabId() }, 'Unable to restore the page.');
    setStatus(result.restored ? 'Original page text restored.' : 'Nothing to restore on this page.');
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    setBusy(button, false);
  }
}

async function refreshModels() {
  const button = $('btnRefreshModels');
  setBusy(button, true, '…');
  try {
    await loadModels(true, currentModel());
    setStatus('Model catalog refreshed.');
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    setBusy(button, false);
  }
}

async function toggleFavorite() {
  const selected = currentModel();
  const result = await send({ type: M.TOGGLE_FAVORITE_MODEL, payload: selected });
  if (!result?.ok) return setStatus(result?.error || 'Unable to change favorite.', true);
  state.favorites = result.favoriteModels || [];
  return renderModels(selected.model, selected.modelProvider);
}

async function setSelectionEnabled(enabled) {
  await request(M.SAVE_DEFAULT_SETTINGS, { enableSelection: enabled });
  await broadcastSelectionEnabled(enabled);
  setStatus(enabled ? 'Selection tools enabled.' : 'Selection tools disabled.');
}

async function setDisplayMode(mode) {
  renderPlacement(mode);
  await request(M.SAVE_DEFAULT_SETTINGS, { translationDisplayMode: mode });
  await broadcastDisplayMode(mode);
  setStatus(`${mode === 'replace' ? 'Replace' : 'Badge'} placement selected.`);
}

function renderVoices() {
  const preferredLangs = [$('toLang').value, $('fromLang').value, navigator.language];
  renderVoiceSelect($('ttsVoice'), { saved: state.settings.ttsVoice || '', preferredLangs });
}

async function saveReadAloud() {
  const payload = { ttsVoice: $('ttsVoice').value, ttsRate: Number($('ttsRate').value) };
  await request(M.SAVE_DEFAULT_SETTINGS, payload);
  Object.assign(state.settings, payload);
  await broadcastReadAloud(payload);
  setStatus(payload.ttsVoice ? `Voice: ${$('ttsVoice').selectedOptions[0]?.textContent}.` : 'Voice: Auto.');
}

// ---------------------------------------------------------------- wiring

function bindEvents() {
  $('openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('fromLang').addEventListener('change', () => {
    saveSession();
    renderVoices();
  });
  $('toLang').addEventListener('change', () => {
    saveSession();
    renderVoices();
  });
  $('model').addEventListener('change', () => {
    renderFavoriteButton();
    renderProviderSummary();
    saveSession();
  });
  $('btnRefreshModels').addEventListener('click', refreshModels);
  $('btnFavorite').addEventListener('click', toggleFavorite);

  $('systemPrompt').addEventListener('input', scheduleSystemPromptSave);
  $('btnSaveSystemPrompt').addEventListener('click', async () => {
    const button = $('btnSaveSystemPrompt');
    setBusy(button, true, 'Saving…');
    try {
      await saveSystemPrompt({ announce: true });
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      setBusy(button, false);
    }
  });
  window.addEventListener('blur', () => {
    if (promptSaveTimer) saveSystemPrompt().catch(() => {});
  });

  $('btnDirectTranslate').addEventListener('click', translateDirect);
  $('directInput').addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      translateDirect();
    }
  });
  $('btnSelection').addEventListener('click', translateSelection);
  $('btnTranslatePage').addEventListener('click', translatePage);
  $('btnRestorePage').addEventListener('click', restorePage);
  $('btnCopyDirect').addEventListener('click', async () => {
    const copied = await copyOutput($('directOutputText'));
    setStatus(copied ? 'Copied.' : 'Press Command+C or Ctrl+C to copy the selected translation.', !copied);
  });

  $('enableSelection').addEventListener('change', (event) =>
    setSelectionEnabled(event.target.checked).catch((error) => setStatus(error.message, true))
  );
  document
    .querySelectorAll('.mode-button')
    .forEach((button) =>
      button.addEventListener('click', () =>
        setDisplayMode(button.dataset.mode).catch((error) => setStatus(error.message, true))
      )
    );

  const reportVoiceError = (error) => setStatus(error?.message || error, true);
  $('ttsVoice').addEventListener('change', () => saveReadAloud().catch(reportVoiceError));
  $('ttsRate').addEventListener('change', () => saveReadAloud().catch(reportVoiceError));
  $('btnTestVoice').addEventListener('click', () => {
    if (!speakSample($('ttsVoice').value, $('ttsRate').value, $('toLang').value, reportVoiceError))
      setStatus('Read aloud is not supported here.', true);
  });
  onVoicesChanged(renderVoices);

  $('btnHistory').addEventListener('click', async () => {
    const panel = $('historyPanel');
    panel.hidden = !panel.hidden;
    if (!panel.hidden) await renderHistory();
  });
  $('btnClearHistory').addEventListener('click', async () => {
    await send({ type: M.CLEAR_HISTORY });
    renderHistory();
  });
}

async function init() {
  fillLanguageSelects($('fromLang'), $('toLang'));
  const response = await request(M.GET_SETTINGS, undefined, 'Unable to load settings.');
  state.settings = response.settings || {};
  $('fromLang').value = state.settings.fromLang || 'auto';
  $('toLang').value = state.settings.toLang || 'vi';
  $('systemPrompt').value = state.settings.systemPrompt || '';
  $('enableSelection').checked = state.settings.enableSelection !== false;
  renderPlacement(state.settings.translationDisplayMode || 'badge');
  const rate = String(Number(state.settings.ttsRate) || 1);
  if (![...$('ttsRate').options].some((option) => option.value === rate)) addOption($('ttsRate'), rate, `${rate}×`);
  $('ttsRate').value = rate;
  renderVoices();

  const providers = await send({ type: M.GET_PROVIDERS });
  state.profiles = providers?.providers || [];
  state.providers = state.profiles;
  await loadModels(false);
}

const refreshLocalMt = chrome.runtime.getURL('/').startsWith('chrome-extension://')
  ? () => {}
  : localMtControls(() =>
      state.profiles.some((provider) => provider.id === currentModel().modelProvider && isLocalMt(provider))
    );
bindEvents();
init()
  .then(() => refreshLocalMt())
  .catch((error) => setStatus(error.message, true));
