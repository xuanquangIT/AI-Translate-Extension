/** Extension-page helpers for talking to the background service worker and tabs. */

import { extensionCall } from '../../shared/extension-call.js';
import { CONTENT_MESSAGES } from '../../shared/messages.js';

export const send = (message) => extensionCall(chrome.runtime, chrome.runtime, 'sendMessage', message);
export const queryTabs = (filter) => extensionCall(chrome.runtime, chrome.tabs, 'query', filter);

/**
 * Sends a background message and returns the response, throwing on `{ ok: false }`.
 * @param {string} type One of BACKGROUND_MESSAGES.
 */
export async function request(type, payload, fallbackError = 'Request failed.') {
  const response = await send(payload === undefined ? { type } : { type, payload });
  if (!response?.ok) throw new Error(response?.error || fallbackError);
  return response;
}

/** Sends a content message to every tab; tabs without the content script are ignored. */
export async function broadcastToTabs(message) {
  const tabs = await queryTabs({}).catch(() => []);
  await Promise.all(
    tabs.map((tab) => extensionCall(chrome.runtime, chrome.tabs, 'sendMessage', tab.id, message).catch(() => {}))
  );
}

export function broadcastSelectionEnabled(enabled) {
  return broadcastToTabs({ type: CONTENT_MESSAGES.SET_SELECTION_ENABLED, enabled });
}

export function broadcastDisplayMode(mode) {
  return broadcastToTabs({ type: CONTENT_MESSAGES.SET_DISPLAY_MODE, mode });
}

/** Updates the settings already cached by a tab before its next key gesture. */
export function broadcastReadAloud({ ttsVoice, ttsRate }) {
  return broadcastToTabs({ type: CONTENT_MESSAGES.SET_READ_ALOUD, ttsVoice, ttsRate });
}
