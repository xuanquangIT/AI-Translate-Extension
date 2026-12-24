/** Contract: manifest, package metadata, locale strings, and documented storage keys. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  readInteractiveSafariManifest,
  readLocalSafariManifest,
  readSafariManifest
} from '../../scripts/lib/source-files.mjs';
import { DEFAULTS } from '../../src/shared/config.js';

const readJson = (file) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
const manifest = readJson('src/manifest.json');
const pkg = readJson('package.json');
const lock = readJson('package-lock.json');
const messages = readJson('src/_locales/en/messages.json');
const contractsDoc = readFileSync(new URL('../../docs/CONTRACTS.md', import.meta.url), 'utf8');

test('MV3 manifest with matching version', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, pkg.version, 'manifest and package versions must match');
  assert.equal(lock.version, pkg.version, 'lockfile version must match');
  assert.equal(lock.packages[''].version, pkg.version, 'lockfile root package version must match');
});

test('English locale is the default and store strings fit limits', () => {
  assert.equal(manifest.default_locale, 'en');
  assert.ok(messages.extensionName?.message);
  assert.ok(messages.extensionDescription?.message);
  assert.ok(messages.extensionDescription.message.length <= 132, 'description exceeds 132 characters');
});

test('permissions change only deliberately', () => {
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['activeTab', 'contextMenus', 'scripting', 'storage'],
    'Permission change: update PRIVACY.md, README, and this test in the same PR.'
  );
});

test('every persistent default is documented', () => {
  for (const key of Object.keys(DEFAULTS)) {
    assert.ok(contractsDoc.includes(`\`${key}\``), `docs/CONTRACTS.md is missing storage key \`${key}\``);
  }
});

test('Safari preview keeps MV3 entry points and restricts declared hosts to the fixture', () => {
  const safari = readSafariManifest();
  assert.equal(manifest.minimum_chrome_version, '110');
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.deepEqual(manifest.content_scripts[0].matches, ['<all_urls>']);
  assert.deepEqual(manifest.background, { service_worker: 'background/index.js', type: 'module' });
  const expected = structuredClone(manifest);
  delete expected.minimum_chrome_version;
  delete expected.web_accessible_resources;
  expected.host_permissions = ['http://127.0.0.1/*'];
  expected.content_scripts[0].matches = ['http://127.0.0.1/*'];
  assert.deepEqual(safari, expected);
});

test('Safari local requests only selected hosts and excludes provider-only origins from content scripts', () => {
  const local = readLocalSafariManifest(['https://site.example'], ['https://api.example']);
  assert.deepEqual(local.host_permissions, ['https://api.example/*']);
  assert.deepEqual(local.content_scripts[0].matches, ['https://site.example/*']);
  assert.deepEqual(local.permissions, ['storage', 'scripting', 'contextMenus']);
  assert.deepEqual(local.background, manifest.background);
  for (const host of [
    'https://*.example',
    '<all_urls>',
    'https://site.example/path',
    'http://site.example',
    'https://site.example:8080'
  ]) {
    assert.throws(() => readLocalSafariManifest([host], ['https://api.example']));
  }
});

test('interactive Safari starts with no website access or static scripts', () => {
  const interactive = readInteractiveSafariManifest();
  assert.deepEqual(interactive.permissions, ['storage', 'scripting', 'contextMenus']);
  assert.deepEqual(interactive.optional_host_permissions, ['https://*/*', 'http://127.0.0.1/*']);
  for (const key of ['host_permissions', 'content_scripts', 'externally_connectable', 'web_accessible_resources'])
    assert.equal(interactive[key], undefined);
});

test('Safari builds add popup sizing before first paint without changing the Chromium page', () => {
  const popup = readFileSync(new URL('../../src/pages/popup/popup.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../src/pages/popup/popup-safari.css', import.meta.url), 'utf8');
  const build = readFileSync(new URL('../../scripts/build.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(popup, /popup-safari\.css/);
  assert.match(build, /if \(safari\) \{[\s\S]*popup-safari\.css/);
  assert.match(css, /min-width:\s*410px/);
  assert.match(css, /min-height:\s*600px/);
  assert.match(css, /overflow-y:\s*auto/);
});
