/** Session-scoped single-translation cache plus in-flight request deduplication. */

import { LIMITS, TRANSLATION_CACHE_PREFIX } from '../shared/config.js';
import { stableHash } from '../shared/text.js';

const FIELD_SEPARATOR = '\u241f';
const inFlight = new Map();
// Ignore responses saved before decoded credential checks. Preserve submission keys across the update.
const cacheStorageKey = (key) => key + '_checked';

/** Cache key covers every input that changes the output. Never include API keys. */
export function translationCacheKey({ text, fromLang, toLang, model, modelProvider, systemPrompt, styleInstruction }) {
  const fields = [text, fromLang, toLang, model, modelProvider, systemPrompt, styleInstruction];
  return `${TRANSLATION_CACHE_PREFIX}${stableHash(fields.join(FIELD_SEPARATOR))}`;
}

export async function getCachedTranslation(key) {
  const stored = cacheStorageKey(key);
  const entry = (await chrome.storage.session.get([stored]))[stored];
  return entry && Date.now() - entry.at < LIMITS.TRANSLATION_CACHE_TTL_MS ? entry.text : null;
}

export async function setCachedTranslation(key, text) {
  await chrome.storage.session.set({ [cacheStorageKey(key)]: { text, at: Date.now() } }).catch(() => {});
}

/** Batch lookup. @returns {Map<string, string>} key → cached translation (fresh entries only). */
export async function getCachedTranslations(keys) {
  if (!keys.length) return new Map();
  const distinct = [...new Set(keys)];
  const entries = await chrome.storage.session.get(distinct.map(cacheStorageKey));
  const now = Date.now();
  const hits = new Map();
  for (const key of distinct) {
    const entry = entries[cacheStorageKey(key)];
    if (entry && now - entry.at < LIMITS.TRANSLATION_CACHE_TTL_MS) hits.set(key, entry.text);
  }
  return hits;
}

/** Batch write. Best effort: a full session quota must not fail the translation. */
export async function setCachedTranslations(map) {
  if (!map.size) return;
  const at = Date.now();
  const values = Object.fromEntries([...map].map(([key, text]) => [cacheStorageKey(key), { text, at }]));
  await chrome.storage.session.set(values).catch(() => {});
}

/** Runs `job` once per key; concurrent callers with the same key share the promise. */
export async function dedupe(key, job) {
  if (inFlight.has(key)) return inFlight.get(key);
  const promise = job();
  inFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(key);
  }
}

// A worker can disappear after submitting a request but before caching its
// result. Persist only short-lived markers. Never replay a pending body.
const active = new Set();
const HOLD_MS = 120000;
export async function guardSubmission(keys, job) {
  const markers = [...new Set(keys.map((key) => 'pending_' + key))];
  const interrupted = () =>
    new Error('A translation may already be in progress. Check the result before retrying in two minutes.');
  if (markers.some((key) => active.has(key))) throw interrupted();
  markers.forEach((key) => active.add(key));
  try {
    const session = chrome.storage.session;
    const previous = await session.get(markers);
    if (markers.some((key) => previous[key] > Date.now())) throw interrupted();
    const patch = Object.fromEntries(markers.map((key) => [key, Date.now() + HOLD_MS]));
    try {
      await session.set(patch);
    } catch {
      // Make room once before submission. Keep choices and other pending jobs.
      const entries = await session.get(null);
      const evict = Object.keys(entries).filter(
        (key) => key.startsWith(TRANSLATION_CACHE_PREFIX) || (key.startsWith('pending_') && entries[key] <= Date.now())
      );
      if (!evict.length) throw new Error('Session storage unavailable. No translation was submitted.');
      await session.remove(evict);
      await session.set(patch);
    }
    let uncertain = false;
    try {
      return await job();
    } catch (error) {
      uncertain = Boolean(error?.uncertain);
      throw error;
    } finally {
      if (!uncertain) await session.remove(markers).catch(() => {});
    }
  } finally {
    markers.forEach((key) => active.delete(key));
  }
}
