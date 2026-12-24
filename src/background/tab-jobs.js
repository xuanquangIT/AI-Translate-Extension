/**
 * Tab-scoped jobs owned by the service worker so they survive popup closure.
 * Talks to the content script through CONTENT_MESSAGES only.
 */

import { CONTENT_MESSAGES, CONTENT_SCRIPT_FILE } from '../shared/messages.js';
import { sanitizeIncomingText } from '../shared/text.js';
import { extensionCall } from '../shared/extension-call.js';
import { isWebKit } from '../storage/index.js';
import { interactiveSafari, siteAccess, siteInjectionPatterns } from './access.js';
import { translateSingleText } from './translation-service.js';

/**
 * After install or update, Chrome leaves the old (orphaned) content script in open tabs and injects
 * nothing new until each tab reloads. Inject the current script into every open web tab instead.
 */
export async function injectIntoOpenTabs() {
  const matches = isWebKit()
    ? await siteInjectionPatterns().catch(() => [])
    : ['http://*/*', 'https://*/*', 'file:///*'];
  if (!matches.length) return 0;
  const tabs = await extensionCall(chrome.runtime, chrome.tabs, 'query', {
    url: matches
  }).catch(() => []);
  await Promise.all(tabs.filter((tab) => Number.isInteger(tab.id)).map((tab) => ensureContentScript(tab.id)));
  return tabs.length;
}

/** Injects the content script; safe because the script guards against double load. Fails silently on restricted tabs. */
export async function ensureContentScript(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return false;
  try {
    if (isWebKit()) {
      const tab = await extensionCall(chrome.runtime, chrome.tabs, 'get', tabId);
      if (!(await siteAccess(tab.url))) return false;
    }
    await extensionCall(chrome.runtime, chrome.scripting, 'executeScript', {
      target: { tabId },
      files: [CONTENT_SCRIPT_FILE]
    });
    return true;
  } catch {
    return false;
  }
}

export function sendTab(tabId, message) {
  return extensionCall(chrome.runtime, chrome.tabs, 'sendMessage', tabId, message);
}

export async function refreshInteractiveSite({ origin, pattern }, remove) {
  const tabs = await extensionCall(chrome.runtime, chrome.tabs, 'query', { url: [pattern] }).catch(() => []);
  await Promise.all(
    tabs.map(async (tab) => {
      if (!Number.isInteger(tab.id) || !tab.url || new URL(tab.url).origin !== origin) return;
      if (!remove && !(await ensureContentScript(tab.id))) return;
      await sendTab(tab.id, { type: CONTENT_MESSAGES.SET_SELECTION_ENABLED, enabled: !remove }).catch(() => {});
    })
  );
}

export async function getSelectionFromTab(tabId, expectedText) {
  let response;
  try {
    response = await sendTab(tabId, { type: CONTENT_MESSAGES.GET_SELECTION });
  } catch {
    throw new Error(PAGE_UNAVAILABLE);
  }
  if (!response?.ok) throw new Error(PAGE_UNAVAILABLE);
  const text = sanitizeIncomingText(response.text);
  if (!text || !response.selectionId || (expectedText && sanitizeIncomingText(expectedText) !== text)) {
    throw new Error('The original selection is no longer available. Select the text again.');
  }
  return { text, selectionId: response.selectionId };
}

export async function showToastInTab(tabId, message, toastType = 'info') {
  await sendTab(tabId, { type: CONTENT_MESSAGES.SHOW_TOAST, message, toastType }).catch(() => {});
}

export async function translateSelectionInTab({ tabId, ...request } = {}) {
  if (!tabId) throw new Error('No target tab is available.');
  if (!(await ensureContentScript(tabId))) throw new Error(PAGE_UNAVAILABLE);
  const selection = await getSelectionFromTab(tabId);
  const translation = await translateSingleText({ ...request, text: selection.text });
  const inserted = await sendTab(tabId, {
    type: CONTENT_MESSAGES.INSERT_TRANSLATION,
    translation,
    selectionId: selection.selectionId
  });
  if (!inserted?.ok)
    throw new Error(inserted?.error || 'The translation completed but could not be inserted into the page.');
  return { translation };
}

const PAGE_UNAVAILABLE =
  'LingoFlux cannot access this page. Check site access. Browser and store pages cannot be translated.';

/**
 * Starts (or restarts with new options) a live page-translation session in the tab and returns at once.
 * The content script then translates what is on screen first, more as the user scrolls, and re-applies
 * cached translations when the page re-renders. Each batch comes back through `TRANSLATE_PAGE`.
 */
export async function translatePageInTab({ tabId, fromLang, toLang, model, modelProvider } = {}) {
  if (!tabId) throw new Error('No target tab is available.');
  if (!(await ensureContentScript(tabId))) throw new Error(PAGE_UNAVAILABLE);
  const options = { fromLang, toLang, model, modelProvider };
  const stored = { ...options };
  if (interactiveSafari()) {
    const tab = await extensionCall(chrome.runtime, chrome.tabs, 'get', tabId);
    if (!(await siteAccess(tab.url))) throw new Error(PAGE_UNAVAILABLE);
    stored.pageOrigin = new URL(tab.url).origin;
  }
  await chrome.storage.session.set({ ['pageOptions_' + tabId]: stored });
  const response = await sendTab(tabId, { type: CONTENT_MESSAGES.TRANSLATE_PAGE_START, options }).catch(() => null);
  if (!response?.ok) await chrome.storage.session.remove(['pageOptions_' + tabId]);
  if (!response) throw new Error(PAGE_UNAVAILABLE);
  if (!response.ok) throw new Error(response.error || 'Page translation could not start.');
  return { started: true, pending: response.pending || 0 };
}

/** Stops the tab's page-translation session and restores the original text. */
export async function restorePageInTab({ tabId } = {}) {
  if (!tabId) throw new Error('No target tab is available.');
  await chrome.storage.session.remove(['pageOptions_' + tabId]);
  const response = await sendTab(tabId, { type: CONTENT_MESSAGES.TRANSLATE_PAGE_RESTORE }).catch(() => null);
  if (!response) return { restored: 0 };
  if (!response.ok) throw new Error(response.error || 'The original page text could not be restored.');
  return { restored: response.restored || 0 };
}
