/** Trust only browser-supplied MessageSender fields, never roles in payloads. */
import { BACKGROUND_MESSAGES as M, CONTENT_SCRIPT_FILE } from '../shared/messages.js';
import { extensionCall } from '../shared/extension-call.js';
import { LIMITS, LOCAL_MT_BASE_URL } from '../shared/config.js';
import { isWebKit } from '../storage/index.js';
import { SAFARI_INTERACTIVE_NAME, safariHost } from '../shared/safari-access.js';

export const FIXTURE_PATTERN = 'http://127.0.0.1/*';
const contentTypes = new Set([M.GET_CONTENT_SETTINGS, M.TRANSLATE_TEXT, M.TRANSLATE_PAGE]);

export function localManifest() {
  if (!isWebKit()) return null;
  const manifest = chrome.runtime.getManifest?.();
  return manifest?.short_name === 'LingoFlux Local' ? manifest : null;
}

export function interactiveSafari() {
  return isWebKit() && chrome.runtime.getManifest?.().short_name === SAFARI_INTERACTIVE_NAME;
}

function originPattern(url) {
  const parsed = new URL(url);
  return parsed.protocol + '//' + parsed.hostname + '/*';
}

async function hasHostPermission(pattern) {
  try {
    return (await extensionCall(chrome.runtime, chrome.permissions, 'contains', { origins: [pattern] })) === true;
  } catch {
    return false;
  }
}

const scriptPrefix = 'lingoflux-site-';
const siteScriptId = (origin) =>
  scriptPrefix + btoa(origin).replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');
const scriptCall = (method, ...args) => extensionCall(chrome.runtime, chrome.scripting, method, ...args);
async function registeredSites() {
  return (await scriptCall('getRegisteredContentScripts')).filter(({ id }) => id.startsWith(scriptPrefix));
}

export async function siteInjectionPatterns() {
  if (interactiveSafari()) return [...new Set((await registeredSites()).flatMap(({ matches }) => matches))];
  return localManifest()?.content_scripts.flatMap(({ matches }) => matches) ?? [FIXTURE_PATTERN];
}

export async function invalidatePageJobs(origin) {
  const entries = await chrome.storage.session.get(null).catch(() => ({}));
  const jobs = Object.keys(entries).filter(
    (key) =>
      key.startsWith('pageOptions_') && (!origin || !entries[key]?.pageOrigin || entries[key].pageOrigin === origin)
  );
  if (jobs.length) await chrome.storage.session.remove(jobs).catch(() => {});
}

/** Native Safari permission removal must not stop translations on other enrolled sites. */
export async function invalidateRevokedPageJobs() {
  if (!interactiveSafari()) return invalidatePageJobs();
  const entries = await chrome.storage.session.get(null).catch(() => ({}));
  const keys = await Promise.all(
    Object.keys(entries)
      .filter((key) => key.startsWith('pageOptions_'))
      .map(async (key) => {
        const origin = entries[key]?.pageOrigin;
        const allowed = origin && (await siteAccess(origin).catch(() => false));
        return allowed ? null : key;
      })
  );
  const jobs = keys.filter(Boolean);
  if (jobs.length) await chrome.storage.session.remove(jobs).catch(() => {});
}

export async function removeRevokedSites() {
  if (!interactiveSafari()) return;
  const revoked = await Promise.all(
    (await registeredSites()).map(async ({ id, matches }) => ((await hasHostPermission(matches[0])) ? null : id))
  );
  const ids = revoked.filter(Boolean);
  if (ids.length) await scriptCall('unregisterContentScripts', { ids });
}

export async function changeInteractiveSite({ url, remove } = {}) {
  if (!interactiveSafari()) throw new Error('This build uses fixed website permissions.');
  const { origin, pattern } = safariHost(url);
  const id = siteScriptId(origin);
  const exists = (await registeredSites()).some((script) => script.id === id);
  if (remove === true) {
    if (exists) await scriptCall('unregisterContentScripts', { ids: [id] });
    await invalidatePageJobs(origin);
    return { origin, pattern };
  }
  if (!(await hasHostPermission(pattern))) throw new Error('Allow this website in Safari before enabling translation.');
  if (!exists)
    await scriptCall('registerContentScripts', [
      { id, matches: [pattern], js: [CONTENT_SCRIPT_FILE], runAt: 'document_idle' }
    ]);
  return { origin, pattern };
}

export async function siteAccess(url) {
  if (!isWebKit()) return true;
  if (interactiveSafari()) {
    const { origin, pattern } = safariHost(new URL(url).origin);
    return (
      (await hasHostPermission(pattern)) && (await registeredSites()).some(({ id }) => id === siteScriptId(origin))
    );
  }
  const manifest = localManifest();
  if (!manifest) return new URL(url).origin === 'http://127.0.0.1:8765' && hasHostPermission(FIXTURE_PATTERN);
  const pattern = originPattern(url);
  return manifest.content_scripts.some((script) => script.matches.includes(pattern)) && hasHostPermission(pattern);
}

export async function requireProviderAccess(provider) {
  if (!isWebKit()) return;
  if (interactiveSafari()) {
    const { pattern } = safariHost(provider.baseUrl, { provider: true });
    if (!(await hasHostPermission(pattern)))
      throw new Error('Allow the configured provider website in Safari before making requests.');
    return;
  }
  const manifest = localManifest();
  const url = new URL(provider.baseUrl);
  const pattern = originPattern(url);
  const allowed = manifest
    ? !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (!url.port || url.hostname === '127.0.0.1') &&
      manifest.host_permissions.includes(pattern)
    : ['http://127.0.0.1:8766/v1', LOCAL_MT_BASE_URL].includes(provider.baseUrl);
  if (!allowed || !(await hasHostPermission(pattern))) {
    throw new Error('Allow the configured provider website in Safari Settings before making requests.');
  }
}

export function senderRole(sender) {
  if (!chrome.runtime.id || sender?.id !== chrome.runtime.id || (sender.frameId != null && sender.frameId !== 0))
    return null;
  const root = chrome.runtime.getURL('/');
  if (['pages/popup/popup.html', 'pages/options/options.html'].some((path) => sender.url === root + path)) {
    const expectedOrigin = root.slice(0, -1);
    if (sender.origin === undefined || sender.origin === expectedOrigin) return 'page';
    // Safari can normalize the UUID hostname to a different case in sender.origin.
    if (
      expectedOrigin.startsWith('safari-web-extension://') &&
      typeof sender.origin === 'string' &&
      /^safari-web-extension:\/\/[a-zA-Z0-9-]+$/.test(sender.origin) &&
      sender.origin.toLowerCase() === expectedOrigin.toLowerCase()
    )
      return 'page';
    return null;
  }
  if (!Number.isInteger(sender.tab?.id) || sender.tab.id < 0 || sender.frameId !== 0) return null;
  try {
    const url = new URL(sender.url);
    if (!['http:', 'https:', 'file:'].includes(url.protocol)) return null;
    if (
      sender.origin !== undefined &&
      sender.origin !== url.origin &&
      !(url.protocol === 'file:' && sender.origin === 'file://')
    )
      return null;
    if (isWebKit() && !['http:', 'https:'].includes(url.protocol)) return null;
    return 'content';
  } catch {
    return null;
  }
}

export async function contentRequest({ type, payload }, tabId, url) {
  if (!contentTypes.has(type) || !(await siteAccess(url))) return null;
  if (type === M.GET_CONTENT_SETTINGS) return {};
  if (type === M.TRANSLATE_TEXT) {
    return typeof payload?.text === 'string' && payload.text.length <= 100000 ? { text: payload.text } : null;
  }
  const segments = payload?.segments;
  if (
    !Array.isArray(segments) ||
    segments.length > LIMITS.PAGE_SEGMENTS_PER_REQUEST ||
    !segments.every(
      (s) =>
        typeof s?.id === 'string' &&
        /^s\d{1,6}$/.test(s.id) &&
        typeof s.text === 'string' &&
        s.text.length <= LIMITS.PAGE_SEGMENT_MAX_CHARS
    )
  )
    return null;
  // The popup chose these options. Page code cannot override provider or model.
  const key = 'pageOptions_' + tabId;
  const options = (await chrome.storage.session.get([key]))[key];
  if (!options) return null;
  const { pageOrigin, ...translationOptions } = options;
  if (interactiveSafari() && (!pageOrigin || pageOrigin !== new URL(url).origin)) return null;
  return { ...translationOptions, segments: segments.map(({ id, text }) => ({ id, text })) };
}
