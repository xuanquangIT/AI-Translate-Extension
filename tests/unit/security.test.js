import assert from 'node:assert/strict';
import { test, beforeEach } from 'node:test';
import { installChromeMock, resetChromeStorage } from '../helpers/chrome-mock.js';
import { mockFetch, openAiChat, testProvider } from '../helpers/fetch-mock.js';
import { importProfile } from '../../src/storage/durable.js';
import { initializeStorage } from '../../src/storage/index.js';
import { contentRequest, senderRole, siteAccess, requireProviderAccess } from '../../src/background/access.js';
import { safariHost } from '../../src/shared/safari-access.js';

const chrome = installChromeMock();
await import('../../src/background/index.js');
await (
  await import('../../src/background/storage-ready.js')
).storageReady;
const page = { id: chrome.runtime.id, url: chrome.runtime.getURL('pages/options/options.html') };
const content = {
  id: page.id,
  url: 'https://example.test/',
  origin: 'https://example.test',
  tab: { id: 4 },
  frameId: 0
};
const provider = testProvider({ manualModels: ['sample'] });
const send = (sender, type, payload) =>
  new Promise((resolve) => {
    assert.equal(chrome.runtime.onMessage.listeners[0]({ type, payload, sender: page }, sender, resolve), true);
  });
beforeEach(() =>
  resetChromeStorage(chrome, { local: { providers: [provider], modelProvider: provider.id, model: 'sample' } })
);

test('runtime rejects spoofed roles, unexpected pages, frames and foreign senders', async () => {
  for (const sender of [
    undefined,
    {},
    content,
    { ...page, id: 'other' },
    { ...page, frameId: 2 },
    { ...page, origin: 'null' },
    { ...page, url: page.url + '.other' },
    { ...content, url: 'about:blank' }
  ]) {
    for (const type of [
      'GET_SETTINGS',
      'GET_PROVIDERS',
      'SAVE_PROVIDER',
      'GET_HISTORY',
      'CLEAR_HISTORY',
      'SAVE_DEFAULT_SETTINGS',
      'TRANSLATE_PAGE_IN_TAB'
    ]) {
      assert.deepEqual(await send(sender, type, { sender: page }), { ok: false, error: 'Access denied.' });
    }
  }
});
test('Safari accepts the same extension origin with a case-normalized hostname', (t) => {
  const root = 'safari-web-extension://01234567-89AB-CDEF-0123-456789ABCDEF/';
  t.mock.method(chrome.runtime, 'getURL', (path) => root + path.replace(/^\//, ''));
  for (const path of ['pages/options/options.html', 'pages/popup/popup.html']) {
    const sender = { ...page, url: chrome.runtime.getURL(path), origin: root.slice(0, -1).toLowerCase(), frameId: 0 };
    assert.equal(senderRole(sender), 'page');
    for (const rejected of [
      { ...sender, id: 'other' },
      { ...sender, origin: 'null' },
      { ...sender, origin: 'safari-web-extension://other' },
      { ...sender, origin: sender.origin + '/path' },
      { ...sender, origin: sender.origin + '?x' },
      { ...sender, origin: sender.origin + '#x' },
      { ...sender, url: sender.url + '?x' },
      { ...sender, frameId: 1 }
    ]) {
      assert.equal(senderRole(rejected), null);
    }
    assert.equal(senderRole({ ...content, origin: sender.origin }), null);
    assert.equal(senderRole(content), 'content');
  }
});

test('interactive Safari requires both site enrollment and live permission and checks provider URLs separately', async (t) => {
  const root = 'safari-web-extension://abc/';
  t.mock.method(chrome.runtime, 'getURL', (path) => root + path.replace(/^\//, ''));
  chrome.runtime.getManifest = () => ({ short_name: 'LingoFlux Interactive' });
  t.after(() => delete chrome.runtime.getManifest);
  const grants = new Set();
  t.mock.method(chrome.permissions, 'contains', async ({ origins }) => origins.length === 1 && grants.has(origins[0]));
  const scripts = new Map();
  const scripting = chrome.scripting;
  chrome.scripting = {
    ...scripting,
    getRegisteredContentScripts: async () => [...scripts.values()],
    registerContentScripts: async (entries) => entries.forEach((script) => scripts.set(script.id, script)),
    unregisterContentScripts: async ({ ids }) => ids.forEach((id) => scripts.delete(id))
  };
  t.after(() => (chrome.scripting = scripting));
  const options = { ...page, url: root + 'pages/options/options.html' };
  const url = 'http://127.0.0.1:8765';
  const site = { url };
  assert.equal((await send(options, 'CHANGE_SAFARI_SITE', site)).ok, false);
  grants.add('http://127.0.0.1/*');
  grants.add('https://provider.example/*');
  assert.equal(await siteAccess(url), false);
  assert.equal(await siteAccess('https://provider.example'), false);
  assert.equal((await send(content, 'CHANGE_SAFARI_SITE', site)).ok, false);
  assert.equal((await send(options, 'CHANGE_SAFARI_SITE', site)).ok, true);
  assert.equal((await send(options, 'CHANGE_SAFARI_SITE', site)).ok, true);
  assert.equal(scripts.size, 1);
  assert.equal(await siteAccess(url + '/page'), true);
  assert.equal(await siteAccess('http://127.0.0.1:8766'), false);
  await requireProviderAccess({ baseUrl: 'http://127.0.0.1:8766/v1' });
  await requireProviderAccess({ baseUrl: 'https://provider.example/v1' });
  await assert.rejects(requireProviderAccess({ baseUrl: 'https://other.example/v1' }), /Allow/);
  for (const input of [
    'http://example.com',
    'https://*.example.com',
    'https://example.com:1234',
    'https://user@example.com',
    'https://example.com/?'
  ]) {
    assert.throws(() => safariHost(input));
  }
  const other = 'https://other.example';
  grants.add(other + '/*');
  assert.equal((await send(options, 'CHANGE_SAFARI_SITE', { url: other })).ok, true);
  chrome.tabs.get = async (id) => ({ url: id === 4 ? url : other });
  t.after(() => delete chrome.tabs.get);
  assert.equal((await send(options, 'TRANSLATE_PAGE_IN_TAB', { tabId: 4, model: 'stub' })).ok, true);
  assert.equal((await send(options, 'TRANSLATE_PAGE_IN_TAB', { tabId: 5, model: 'other' })).ok, true);
  const batch = { type: 'TRANSLATE_PAGE', payload: { segments: [{ id: 's0', text: 'sample' }] } };
  assert.equal((await contentRequest(batch, 5, other)).model, 'other');
  assert.equal(await contentRequest(batch, 5, url), null);
  await chrome.storage.session.set({ pageOptions_6: { model: 'legacy' } });
  assert.equal((await send(options, 'CHANGE_SAFARI_SITE', { ...site, remove: true })).ok, true);
  assert.equal(await siteAccess(url), false);
  assert.equal((await chrome.storage.session.get('pageOptions_4')).pageOptions_4, undefined);
  assert.equal((await chrome.storage.session.get('pageOptions_6')).pageOptions_6, undefined);
  assert.equal((await contentRequest(batch, 5, other)).model, 'other');
  assert.equal((await send(options, 'CHANGE_SAFARI_SITE', site)).ok, true);
  assert.equal((await send(options, 'TRANSLATE_PAGE_IN_TAB', { tabId: 4, model: 'stub' })).ok, true);
  grants.delete('http://127.0.0.1/*');
  assert.equal(await siteAccess(url), false);
  await assert.rejects(requireProviderAccess({ baseUrl: 'http://127.0.0.1:8766/v1' }), /Allow/);
  await chrome.permissions.onRemoved.listeners[0]({ origins: ['http://127.0.0.1/*'] });
  assert.equal((await chrome.storage.session.get('pageOptions_4')).pageOptions_4, undefined);
  assert.equal((await contentRequest(batch, 5, other)).model, 'other');
  assert.equal(scripts.size, 1);
  assert.equal(await siteAccess(other), true);
});

test('settings, profile edit and checklist never round trip credentials', async () => {
  for (const type of ['GET_SETTINGS', 'GET_PROVIDERS', 'SAVE_PROVIDER']) {
    const response = await send(page, type, { id: provider.id, enabledModels: ['x'] });
    assert.equal(response.ok, true);
    assert.doesNotMatch(JSON.stringify(response), /apiKey|test-only/);
    assert.match(JSON.stringify(response), /"hasApiKey":true/);
  }
  assert.equal(chrome.storage.local.data.providers[0].apiKey, provider.apiKey);
  assert.equal((await send(page, 'SAVE_PROVIDER', { id: provider.id, baseUrl: 'https://other.example' })).ok, false);
});
test('content allowlist strips model, provider and cache overrides and requires page start', async (t) => {
  const calls = mockFetch(t, () => openAiChat('{"translation":"Bonjour"}'));
  const payload = { text: 'Hello', model: 'unselected', modelProvider: 'other', skipCache: true };
  assert.equal((await send(content, 'GET_CONTENT_SETTINGS')).ok, true);
  for (let i = 0; i < 2; i++) assert.equal((await send(content, 'TRANSLATE_TEXT', payload)).translation, 'Bonjour');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, 'sample');
  assert.equal((await send(content, 'TRANSLATE_PAGE', { segments: [{ id: 's0', text: 'test' }] })).ok, false);
});
test('lost transport cannot trigger fallback or reflect private diagnostics', async (t) => {
  const calls = mockFetch(t, () => {
    throw new Error(provider.apiKey);
  });
  const result = await send(page, 'TRANSLATE_TEXT', { text: 'Sample' });
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.error, /test-only/);
  assert.equal(calls.length, 1);
});
test('provider echo never reaches history or cache', async (t) => {
  mockFetch(t, () => openAiChat(JSON.stringify({ translation: provider.apiKey })));
  assert.equal((await send(page, 'TRANSLATE_TEXT', { text: 'Example' })).ok, false);
  assert.equal(chrome.storage.local.data.translationHistory, undefined);
  assert.doesNotMatch(JSON.stringify(chrome.storage.session.data), /test-only/);
});

test('credential checks cover decoded single and batch translation results', async (t) => {
  const encoded = JSON.stringify(provider.apiKey).replace('t', '\\u0074');
  mockFetch(t, (_url, options) => {
    const { segments } = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
    return openAiChat(segments ? `{"translations":[{"id":"s0","text":${encoded}}]}` : `{"translation":${encoded}}`);
  });
  assert.equal((await send(page, 'TRANSLATE_TEXT', { text: 'Example' })).ok, false);
  assert.equal((await send(page, 'TRANSLATE_PAGE', { segments: [{ id: 's0', text: 'Example' }] })).ok, false);
  assert.equal(chrome.storage.local.data.translationHistory, undefined);
  assert.doesNotMatch(JSON.stringify(chrome.storage.session.data), /test-only/);
});
test('missing isolation primitive fails closed without rewriting legacy data', async (t) => {
  const local = chrome.storage.local;
  const original = local.setAccessLevel;
  t.after(() => (local.setAccessLevel = original));
  delete local.setAccessLevel;
  await assert.rejects(initializeStorage());
  assert.equal(local.data.genericProviderMigrationVersion, undefined);
  t.mock.method(chrome.runtime, 'getURL', () => 'safari-web-extension://sample/');
  await assert.rejects(initializeStorage());
  assert.deepEqual(local.data.providers, [provider]);
});
test('copy, verify, retry cleanup and reload without overwriting the destination', async () => {
  const { local, session } = chrome.storage;
  const keys = Object.keys(local.data);
  const original = local.remove;
  local.remove = async () => {
    throw new Error('interrupted');
  };
  try {
    await assert.rejects(importProfile(local, session, keys));
  } finally {
    local.remove = original;
  }
  assert.deepEqual(session.data.providers, local.data.providers);
  await importProfile(local, session, keys);
  assert.deepEqual(local.data, {});
  session.data.model = 'changed';
  await importProfile(local, session, keys);
  assert.equal(session.data.model, 'changed');
});
test('partial or conflicting import never deletes the source', async () => {
  const { local, session } = chrome.storage;
  session.data.providers = [];
  for (const version of [undefined, 1, 2]) {
    if (version) session.data.vaultVersion = version;
    await assert.rejects(importProfile(local, session, Object.keys(local.data)));
    assert.deepEqual(local.data.providers, [provider]);
  }
});
test('corrupt and duplicate records are not silently normalized away', async () => {
  for (const providers of [[null], [provider, provider], [{ ...provider, apiKey: {} }]]) {
    resetChromeStorage(chrome, { local: { providers } });
    await assert.rejects(initializeStorage());
    assert.deepEqual(chrome.storage.local.data.providers, providers);
  }
});
