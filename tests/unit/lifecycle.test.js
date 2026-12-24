import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { installChromeMock, resetChromeStorage } from '../helpers/chrome-mock.js';
import { mockFetch, openAiChat, testProvider } from '../helpers/fetch-mock.js';
import { request } from '../../src/pages/shared/runtime.js';
import {
  getCachedTranslation,
  getCachedTranslations,
  guardSubmission,
  setCachedTranslation
} from '../../src/background/translation-cache.js';
import { resetRateLimiter, withRateLimit } from '../../src/background/rate-limiter.js';

const chrome = installChromeMock();
await import('../../src/background/index.js');
const { storageReady } = await import('../../src/background/storage-ready.js');
await storageReady;
const { setupContextMenu } = await import('../../src/background/context-menu.js');
const { ensureContentScript, translateSelectionInTab, translatePageInTab } =
  await import('../../src/background/tab-jobs.js');
const { contentRequest, requireProviderAccess } = await import('../../src/background/access.js');
const { translateSingleText } = await import('../../src/background/translation-service.js');

beforeEach(() => {
  resetRateLimiter();
  resetChromeStorage(chrome, {
    local: { providers: [testProvider({ manualModels: ['sample'] })], modelProvider: 'test-openai', model: 'sample' }
  });
});

test('page request uses callback or Promise once, and handles lastError without resending', async (t) => {
  let count = 0;
  t.mock.method(chrome.runtime, 'sendMessage', (_, done) => {
    count++;
    if (count === 1) return Promise.resolve({ ok: true });
    if (count === 3) chrome.runtime.lastError = { message: 'closed' };
    done({ ok: true });
    delete chrome.runtime.lastError;
  });
  await request('GET_SETTINGS');
  await request('GET_SETTINGS');
  await assert.rejects(request('TRANSLATE_TEXT'), /Extension request failed/);
  assert.equal(count, 3);
});
test('menu refresh waits for callback or Promise cleanup', async (t) => {
  const calls = [];
  t.mock.method(chrome.contextMenus, 'removeAll', (cb) => {
    calls.push('remove');
    cb();
  });
  t.mock.method(chrome.contextMenus, 'create', async (item) => calls.push(item.contexts[0]));
  await setupContextMenu();
  assert.deepEqual(calls, ['remove', 'selection']);
});
test('a restricted tab cannot trigger a provider via context text or popup', async (t) => {
  const calls = mockFetch(t, () => openAiChat('unused'));
  t.mock.method(chrome.scripting, 'executeScript', async () => {
    throw new Error('restricted');
  });
  await assert.rejects(translateSelectionInTab({ tabId: 4, text: 'Sample' }), /cannot access/);
  assert.equal(calls.length, 0);
});
test('WebKit checks site grants, tab origin and exact mock endpoint again after revoke', async (t) => {
  t.mock.method(chrome.runtime, 'getURL', () => 'safari-web-extension://test/');
  let allowed = true;
  t.mock.method(chrome.permissions, 'contains', ({ origins }, done) =>
    done(allowed && origins[0] === 'http://127.0.0.1/*')
  );
  chrome.tabs.get = (_, done) => done({ url: 'http://127.0.0.1:8765/' });
  t.after(() => delete chrome.tabs.get);
  const mock = { baseUrl: 'http://127.0.0.1:8766/v1' };
  await requireProviderAccess(mock);
  await assert.rejects(requireProviderAccess({ baseUrl: 'https://other.example/v1' }));
  assert.equal(await ensureContentScript(4), true);
  chrome.tabs.get = async () => ({ url: 'http://127.0.0.1:9000/' });
  assert.equal(await ensureContentScript(4), false);
  allowed = false;
  await assert.rejects(requireProviderAccess(mock));
  assert.equal(await contentRequest({ type: 'GET_CONTENT_SETTINGS' }, 4, 'http://127.0.0.1:8765/'), null);
});
test('page options survive worker module reload, ignore forged model and clear on revoke or navigation', async () => {
  await translatePageInTab({ tabId: 4, model: 'sample' });
  const reloaded = await import('../../src/background/access.js?reload');
  const message = { type: 'TRANSLATE_PAGE', payload: { model: 'other', segments: [{ id: 's0', text: 'Hello' }] } };
  assert.equal((await reloaded.contentRequest(message, 4)).model, 'sample');
  await chrome.permissions.onRemoved.listeners[0]({});
  assert.equal(await contentRequest(message, 4), null);
  await translatePageInTab({ tabId: 4, model: 'sample' });
  chrome.tabs.onUpdated.listeners[0](4, { status: 'loading' });
  assert.equal(await contentRequest(message, 4), null);
});
test('uncertain payment blocks identical resubmission across restart until expiry', async () => {
  const key = 'translation_v3_sample';
  const job = async () => {
    throw Object.assign(new Error('offline'), { uncertain: true });
  };
  await assert.rejects(guardSubmission([key], job), /offline/);
  const restarted = await import('../../src/background/translation-cache.js?reload');
  let calls = 0;
  await assert.rejects(
    restarted.guardSubmission([key], () => calls++),
    /already/
  );
  assert.equal(calls, 0);
  chrome.storage.session.data['pending_' + key] = Date.now() - 1;
  await restarted.guardSubmission([key], () => calls++);
  assert.equal(calls, 1);
  assert.deepEqual(chrome.storage.session.data, {});
});
test('old response entries are ignored without dropping pending submissions', async () => {
  const key = 'translation_v3_sample';
  await chrome.storage.session.set({
    [key]: { text: 'Old sample', at: Date.now() },
    ['pending_' + key]: Date.now() + 10000
  });
  assert.equal(await getCachedTranslation(key), null);
  assert.equal((await getCachedTranslations([key])).size, 0);
  await assert.rejects(
    guardSubmission([key], () => assert.fail('Unexpected provider request')),
    /already/
  );
  await setCachedTranslation(key, 'New sample');
  assert.equal(await getCachedTranslation(key), 'New sample');
  assert.equal((await getCachedTranslations([key])).get(key), 'New sample');
});
test('provider cooldown survives restart without replaying a request', async () => {
  await assert.rejects(
    withRateLimit('provider', async () => {
      throw Object.assign(new Error('wait'), { status: 429, retryAfterMs: 60000 });
    }),
    /exhausted/
  );
  resetRateLimiter();
  let calls = 0;
  await assert.rejects(
    withRateLimit('provider', () => calls++),
    /rate limited/
  );
  assert.equal(calls, 0);
});
test('cache or history quota after a paid result does not turn it into a failed request', async (t) => {
  const calls = mockFetch(t, () => openAiChat('{"translation":"Bonjour"}'));
  const session = chrome.storage.session;
  const write = session.set.bind(session);
  t.mock.method(session, 'set', async (patch) => {
    if (Object.keys(patch)[0].startsWith('translation_v3_')) throw new Error('quota');
    await write(patch);
  });
  t.mock.method(chrome.storage.local, 'set', async () => {
    throw new Error('quota');
  });
  assert.equal(await translateSingleText({ text: 'Hello' }), 'Bonjour');
  assert.equal(calls.length, 1);
});

test('session quota recovery evicts cached text before sending once', async (t) => {
  const session = chrome.storage.session;
  session.data.translation_v3_old = { text: 'sample' };
  session.data.sessionModel = 'selected';
  const write = session.set.bind(session);
  t.mock.method(session, 'set', async (patch) => {
    if (session.data.translation_v3_old) throw new Error('quota');
    await write(patch);
  });
  let calls = 0;
  await guardSubmission(['translation_v3_x'], () => calls++);
  assert.equal(calls, 1);
  assert.deepEqual(session.data, { sessionModel: 'selected' });
});

test('fallback bounds model attempts even for a large catalog', async (t) => {
  chrome.storage.local.data.providers[0].manualModels = ['sample', 'a', 'b', 'c', 'd', 'e'];
  const calls = mockFetch(t, () => ({ ok: false, status: 500 }));
  await assert.rejects(translateSingleText({ text: 'Hello' }), /No model/);
  assert.equal(calls.filter((c) => c.options.method === 'POST').length, 4);
});

test('Safari local requires current grants separately for declared websites and providers', async (t) => {
  t.mock.method(chrome.runtime, 'getURL', () => 'webkit-extension://test/');
  chrome.runtime.getManifest = () => ({
    short_name: 'LingoFlux Local',
    host_permissions: ['https://api.example/*'],
    content_scripts: [{ matches: ['https://site.example/*'] }]
  });
  t.after(() => delete chrome.runtime.getManifest);
  const allowed = new Set(['https://site.example/*']);
  t.mock.method(chrome.permissions, 'contains', async ({ origins }) => origins.every((origin) => allowed.has(origin)));
  const { siteAccess } = await import('../../src/background/access.js');
  assert.equal(await siteAccess('https://site.example/story'), true);
  const provider = { baseUrl: 'https://api.example/v1' };
  await assert.rejects(requireProviderAccess(provider));
  allowed.add('https://api.example/*');
  await requireProviderAccess(provider);
  assert.equal(await siteAccess(provider.baseUrl), false);
  assert.equal(await siteAccess('https://site.example.other/'), false);
  await assert.rejects(requireProviderAccess({ baseUrl: 'https://api.example:888/api' }));
  allowed.delete('https://site.example/*');
  assert.equal(await siteAccess('https://site.example/story'), false);
});

test('context-menu translation uses the matching snapshot and skips a stale selection', async (t) => {
  const { handleContextMenuClick } = await import('../../src/background/context-menu.js');
  const { CONTEXT_MENU_ID, CONTENT_MESSAGES } = await import('../../src/shared/messages.js');
  const fetches = mockFetch(t, () => openAiChat('{"translation":"Bonjour"}'));
  const sent = [];
  t.mock.method(chrome.tabs, 'sendMessage', async (_, message) => {
    sent.push(message);
    return { ok: true, text: 'Sample', selectionId: 'snapshot' };
  });
  await handleContextMenuClick({ menuItemId: CONTEXT_MENU_ID, selectionText: 'Prior page' }, { id: 4 });
  assert.equal(fetches.length, 0);
  await handleContextMenuClick({ menuItemId: CONTEXT_MENU_ID, selectionText: 'Sample' }, { id: 4 });
  assert.equal(fetches.length, 1);
  assert.deepEqual(sent.at(-1), {
    type: CONTENT_MESSAGES.INSERT_TRANSLATION,
    translation: 'Bonjour',
    selectionId: 'snapshot'
  });
});
