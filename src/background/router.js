/**
 * Background message router: one handler per BACKGROUND_MESSAGES type.
 *
 * Each handler receives `payload` and returns the success fields; the router
 * wraps them as `{ ok: true, ...fields }` and converts throws to
 * `{ ok: false, error }`. Adding a message: add the type to
 * `src/shared/messages.js`, a handler here, the sender, and a row in
 * docs/CONTRACTS.md. `tests/contract/` enforces coverage.
 */

import { BACKGROUND_MESSAGES as M } from '../shared/messages.js';
import {
  addInstruction,
  clearTranslationHistory,
  getInstructions,
  getProviders,
  getTranslationHistory,
  loadContentSettings,
  loadSettingsWithSession,
  removeInstruction,
  removeProvider,
  saveDefaultSettings,
  saveProvider,
  saveSessionSettings,
  toggleFavoriteModel,
  toggleInstruction,
  updateInstruction
} from '../storage/index.js';
import {
  senderRole,
  contentRequest,
  requireProviderAccess,
  changeInteractiveSite,
  interactiveSafari,
  siteAccess
} from './access.js';
import { getAvailableModels, getProviderModelOptions, invalidateProviderCatalog } from './model-catalog.js';
import { controlLocalMt } from './local-mt.js';
import { storageReady } from './storage-ready.js';
import { refreshInteractiveSite, restorePageInTab, translatePageInTab, translateSelectionInTab } from './tab-jobs.js';
import { translatePage, translateSingleText } from './translation-service.js';

function publicProvider({ apiKey, ...profile }) {
  return { ...profile, hasApiKey: Boolean(apiKey) };
}

export const handlers = Object.freeze({
  [M.CONTROL_LOCAL_MT]: controlLocalMt,
  [M.GET_SETTINGS]: async () => {
    const { providers, ...settings } = await loadSettingsWithSession();
    return { settings: { ...settings, providers: providers.map(publicProvider) } };
  },
  [M.GET_CONTENT_SETTINGS]: async () => ({ settings: await loadContentSettings() }),
  [M.CHANGE_SAFARI_SITE]: async (payload) => {
    const site = await changeInteractiveSite(payload);
    await refreshInteractiveSite(site, payload.remove === true);
  },
  [M.SAVE_SETTINGS]: async (payload) => {
    await saveSessionSettings(payload || {});
  },
  [M.SAVE_DEFAULT_SETTINGS]: async (payload) => {
    await saveDefaultSettings(payload || {});
  },

  [M.GET_PROVIDERS]: async () => ({ providers: (await getProviders()).map(publicProvider) }),
  [M.SAVE_PROVIDER]: async (payload) => {
    const provider = await saveProvider(payload || {});
    await invalidateProviderCatalog(provider.id);
    return { provider: publicProvider(provider) };
  },
  [M.REMOVE_PROVIDER]: async (payload) => {
    await removeProvider(payload?.id);
    await invalidateProviderCatalog(payload?.id);
  },

  [M.GET_AVAILABLE_MODELS]: async (payload) => getAvailableModels({ force: Boolean(payload?.force) }),
  [M.REFRESH_PROVIDER_MODELS]: async (payload) => {
    await invalidateProviderCatalog(payload?.providerId);
    return getAvailableModels({ force: true });
  },
  [M.GET_PROVIDER_MODEL_OPTIONS]: async (payload) =>
    getProviderModelOptions({ providerId: payload?.providerId, force: Boolean(payload?.force) }),
  [M.TOGGLE_FAVORITE_MODEL]: async (payload) => toggleFavoriteModel(payload || {}),

  [M.GET_INSTRUCTIONS]: async () => ({ instructions: await getInstructions() }),
  [M.ADD_INSTRUCTION]: async (payload) => ({ instruction: await addInstruction(payload?.name, payload?.text) }),
  [M.UPDATE_INSTRUCTION]: async (payload) => {
    await updateInstruction(payload?.id, payload);
  },
  [M.REMOVE_INSTRUCTION]: async (payload) => {
    await removeInstruction(payload?.id);
  },
  [M.TOGGLE_INSTRUCTION]: async (payload) => {
    await toggleInstruction(payload?.id);
  },

  [M.TRANSLATE_TEXT]: async (payload) => ({ translation: await translateSingleText(payload || {}) }),
  [M.TRANSLATE_PAGE]: async (payload) => translatePage(payload || {}),
  [M.TRANSLATE_SELECTION_IN_TAB]: async (payload) => translateSelectionInTab(payload || {}),
  [M.TRANSLATE_PAGE_IN_TAB]: async (payload) => translatePageInTab(payload || {}),
  [M.RESTORE_PAGE_IN_TAB]: async (payload) => restorePageInTab(payload || {}),

  [M.GET_HISTORY]: async () => ({ history: await getTranslationHistory() }),
  [M.CLEAR_HISTORY]: async () => {
    await clearTranslationHistory();
  }
});

/** Dispatches one message and always resolves to the response envelope. */
export async function dispatchMessage(message, sender) {
  let role;
  try {
    role = senderRole(sender);
    if (!role) return { ok: false, error: 'Access denied.' };
    const handler = Object.hasOwn(handlers, message?.type) ? handlers[message.type] : null;
    if (!handler) return { ok: false, error: 'Unknown message type.' };
    const payload = role === 'content' ? await contentRequest(message, sender.tab.id, sender.url) : message.payload;
    if (role === 'content' && !payload) return { ok: false, error: 'Access denied.' };
    await storageReady;
    if (message.type === M.SAVE_PROVIDER && payload?.baseUrl)
      await requireProviderAccess({ baseUrl: String(payload.baseUrl).trim().replace(/\/+$/, '') });
    const result = await handler(payload);
    if (role === 'content' && interactiveSafari() && !(await siteAccess(sender.url)))
      return { ok: false, error: 'Access denied.' };
    return { ok: true, ...(result || {}) };
  } catch (error) {
    if (role === 'content' && error?.localMtStopped)
      return { ok: false, localMtStopped: true, error: 'Local model stopped. Start a new translation.' };
    if (role === 'content')
      return { ok: false, error: 'Translation unavailable. Check site access and provider settings.' };
    return { ok: false, error: error?.message || 'Request failed.' };
  }
}
