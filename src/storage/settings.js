import { durable } from './durable.js';
/**
 * Settings read/write. Durable defaults use the protected profile; popup
 * overrides live in `chrome.storage.session` and reset with the browser session.
 */

import { DEFAULTS, LIMITS } from '../shared/config.js';
import { isProviderReady, normalizeFavoriteModels, normalizeProviders, pickAutoSelectedModel } from './normalize.js';

/** Local key -> session override key. */
const SESSION_KEY_MAP = Object.freeze({
  model: 'sessionModel',
  modelProvider: 'sessionModelProvider',
  fromLang: 'sessionFromLang',
  toLang: 'sessionToLang'
});

/** Keys that `SAVE_DEFAULT_SETTINGS` may write. Extend deliberately. */
const DEFAULT_SETTINGS_WRITABLE_KEYS = Object.freeze([
  'model',
  'modelProvider',
  'fromLang',
  'toLang',
  'rememberKey',
  'translationDisplayMode',
  'systemPrompt',
  'enableSelection',
  'ttsVoice',
  'ttsRate'
]);

/** Read-aloud speed clamped to LIMITS; anything unparsable falls back to the default. */
function normalizeTtsRate(value) {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0) return DEFAULTS.ttsRate;
  return Math.min(LIMITS.TTS_MAX_RATE, Math.max(LIMITS.TTS_MIN_RATE, Math.round(rate * 100) / 100));
}

export async function loadSettings() {
  const stored = await durable().get(Object.keys(DEFAULTS));
  return {
    ...DEFAULTS,
    ...stored,
    providers: normalizeProviders(stored.providers),
    favoriteModels: normalizeFavoriteModels(stored.favoriteModels),
    instructions: Array.isArray(stored.instructions) ? stored.instructions : []
  };
}

/** Local defaults merged with session overrides. Falls back to an auto-selected provider when the chosen one is not ready. */
/** Non-secret settings the content script needs; request no other profile fields. */
export async function loadContentSettings() {
  const stored = await durable().get(['enableSelection', 'translationDisplayMode', 'ttsVoice', 'ttsRate']);
  return {
    enableSelection: stored.enableSelection !== false,
    translationDisplayMode: stored.translationDisplayMode === 'replace' ? 'replace' : DEFAULTS.translationDisplayMode,
    ttsVoice: String(stored.ttsVoice || ''),
    ttsRate: normalizeTtsRate(stored.ttsRate ?? DEFAULTS.ttsRate)
  };
}

export async function loadSettingsWithSession() {
  const defaults = await loadSettings();
  const session = await chrome.storage.session.get(Object.values(SESSION_KEY_MAP));
  const modelProvider = session.sessionModelProvider || defaults.modelProvider;
  const selectedProvider = defaults.providers.find((provider) => provider.id === modelProvider);

  const useSession = !modelProvider || isProviderReady(selectedProvider);
  const autoSelection = useSession ? null : pickAutoSelectedModel(defaults.providers);

  return {
    ...defaults,
    model: autoSelection?.model ?? session.sessionModel ?? defaults.model,
    modelProvider: autoSelection?.modelProvider ?? modelProvider,
    fromLang: session.sessionFromLang || defaults.fromLang,
    toLang: session.sessionToLang || defaults.toLang
  };
}

export async function saveSessionSettings(patch) {
  const input = patch || {};
  const sessionPatch = {};
  for (const [key, sessionKey] of Object.entries(SESSION_KEY_MAP)) {
    if (key in input) sessionPatch[sessionKey] = input[key];
  }
  if (Object.keys(sessionPatch).length) await chrome.storage.session.set(sessionPatch);
  if ('rememberKey' in input) await durable().set({ rememberKey: Boolean(input.rememberKey) });
}

export async function saveDefaultSettings(patch) {
  const input = patch || {};
  const clean = {};
  for (const key of DEFAULT_SETTINGS_WRITABLE_KEYS) {
    if (key in input) clean[key] = input[key];
  }
  if ('ttsRate' in clean) clean.ttsRate = normalizeTtsRate(clean.ttsRate);
  if ('ttsVoice' in clean) clean.ttsVoice = String(clean.ttsVoice || '').slice(0, LIMITS.TTS_VOICE_MAX_CHARS);
  await durable().set(clean);
}

export async function clearSessionModelSelection() {
  await chrome.storage.session.remove([SESSION_KEY_MAP.model, SESSION_KEY_MAP.modelProvider]);
}
