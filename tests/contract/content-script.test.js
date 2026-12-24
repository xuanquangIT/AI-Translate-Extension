/** Contract: the classic content script's duplicated helpers stay equivalent to src/shared. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { LIMITS } from '../../src/shared/config.js';
import { sanitizeIncomingText } from '../../src/shared/text.js';

const contentScript = readFileSync(new URL('../../src/content/content.js', import.meta.url), 'utf8');

function extractFunction(name, scope = {}) {
  const match = contentScript.match(new RegExp(`function ${name}\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\n  \\}`));
  assert.ok(match, `function ${name} not found in content.js`);
  return new Function(...Object.keys(scope), `return function (${match[1]}) {${match[2]}}`)(...Object.values(scope));
}

test('content messaging settles once for callbacks, promises and missing replies', async () => {
  for (const transport of ['callback', 'promise', 'both', 'missing', 'throw']) {
    const response = { ok: true };
    let fireTimer;
    let lateReply;
    let calls = 0;
    let cleared = 0;
    const send = extractFunction('send', {
      chrome: {
        runtime: {
          sendMessage(_message, callback) {
            calls += 1;
            lateReply = callback;
            if (transport === 'throw') throw new Error('Disconnected');
            if (transport === 'callback' || transport === 'both') callback(response);
            if (transport === 'promise') return Promise.resolve(response);
            if (transport === 'both') return Promise.reject(new Error('Late rejection'));
          }
        }
      },
      setTimeout(callback, delay) {
        assert.equal(delay, 60_000);
        fireTimer = callback;
        return 1;
      },
      clearTimeout(timer) {
        assert.equal(timer, 1);
        cleared += 1;
      }
    });
    const result = send({ type: 'TRANSLATE_TEXT' });
    if (transport === 'missing') {
      fireTimer();
      await assert.rejects(result, /did not respond in time/);
      lateReply(response);
    } else if (transport === 'throw') {
      await assert.rejects(result, /Disconnected/);
    } else {
      assert.equal(await result, response);
    }
    assert.equal(calls, 1);
    assert.equal(cleared, 1);
  }
});

test('cleanText matches sanitizeIncomingText', () => {
  const cleanText = extractFunction('cleanText');
  const samples = ['', '  plain  ', 'A\u00a0B', 'a  \r\nb', 'x\n\n\n\n\ny', '\t tab \t\nnext', null, undefined, 42];
  for (const sample of samples) assert.equal(cleanText(sample), sanitizeIncomingText(sample), JSON.stringify(sample));
});

test('reinjection keeps one live listener and retires the old instance and its busy toast', () => {
  const window = new EventTarget();
  const document = new EventTarget();
  let removed = 0;
  document.getElementById = (id) => (id === 'lingoflux-toast' ? { dataset: {}, remove: () => (removed += 1) } : null);
  const listeners = new Set();
  let root = 'safari-web-extension://first/';
  const runtime = {
    id: 'still-present',
    getURL: () => root,
    onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
    sendMessage: (_, reply) => reply({ ok: false })
  };
  const ctx = createContext({
    window,
    document,
    chrome: { runtime },
    location: { origin: 'http://127.0.0.1:8765' },
    AbortController,
    setTimeout,
    clearTimeout
  });
  runInContext(contentScript, ctx);
  const first = window.__lingoFluxInstance;
  const [oldListener] = listeners;
  runInContext(contentScript, ctx);
  assert.equal(window.__lingoFluxInstance, first);
  assert.equal(listeners.size, 1);

  root = 'safari-web-extension://second/';
  assert.equal(first.isAlive(), false);
  runInContext(contentScript, ctx);
  assert.notEqual(window.__lingoFluxInstance, first);
  assert.equal(listeners.size, 1);
  assert.equal(listeners.has(oldListener), false);
  assert.equal(oldListener({ type: 'GET_SELECTION' }), false);
  assert.equal(removed, 1);
});

test('shortcut keys are handled on window in the capture phase', () => {
  assert.match(contentScript, /window\.addEventListener\('keydown', onShortcutKey, \{ capture: true, signal \}\)/);
  assert.match(contentScript, /event\.stopImmediatePropagation\(\);\s+if \(key === 'r'\) speakText/);
});

test('provider output is never assigned through innerHTML', () => {
  const assignments = [...contentScript.matchAll(/\.innerHTML\s*=\s*([^;]+);/g)].map((match) => match[1].trim());
  assert.deepEqual(assignments, [], 'range restore moves nodes without reparsing HTML');
});

function contentConstant(name) {
  const match = contentScript.match(new RegExp(`const ${name} = ([0-9_]+);`));
  assert.ok(match, `${name} not found in content.js`);
  return Number(match[1].replaceAll('_', ''));
}

test('page batches stay within the background page limits', () => {
  assert.ok(contentConstant('PAGE_BATCH_MAX_SEGMENTS') <= LIMITS.PAGE_SEGMENTS_PER_REQUEST);
  assert.equal(contentConstant('PAGE_SEGMENT_MAX_CHARS'), LIMITS.PAGE_SEGMENT_MAX_CHARS);
});

test('pageSourceText keeps words and skips numbers, symbols, URLs, and oversize text', () => {
  const match = contentScript.match(/function pageSourceText\(node\)\s*\{([\s\S]*?)\n {2}\}/);
  assert.ok(match, 'function pageSourceText not found in content.js');
  const pageSourceText = new Function('PAGE_SEGMENT_MAX_CHARS', 'node', match[1]).bind(
    null,
    LIMITS.PAGE_SEGMENT_MAX_CHARS
  );
  const text = (value) => pageSourceText({ nodeValue: value });
  assert.equal(text('  Hello world \n'), 'Hello world');
  assert.equal(text('Xin chào'), 'Xin chào');
  assert.equal(text('日本'), '日本');
  for (const skipped of ['', '   ', 'a', '42', '3.14 %', '→ • …', '😀😀', 'https://example.com/a', 'x'.repeat(2001)]) {
    assert.equal(text(skipped), '', JSON.stringify(skipped.slice(0, 20)));
  }
});

test('page translation edits text in place and never wraps page nodes', () => {
  const pageSection = contentScript.slice(contentScript.indexOf('whole-page translation'));
  assert.match(pageSection, /node\.nodeValue = /);
  assert.doesNotMatch(pageSection, /replaceChild/);
  // Style reads are allowed only to find an observable box for `display: contents`, never per text node.
  assert.equal(pageSection.match(/getComputedStyle/g)?.length, 1);
  assert.match(pageSection, /function pageObserveTarget[\s\S]*?getComputedStyle[\s\S]*?\n {2}\}/);
});

function contentNumber(name) {
  const match = contentScript.match(new RegExp(`const ${name} = ([0-9.]+);`));
  assert.ok(match, `${name} not found in content.js`);
  return Number(match[1]);
}

test('read-aloud rate bounds mirror LIMITS', () => {
  assert.equal(contentNumber('TTS_MIN_RATE'), LIMITS.TTS_MIN_RATE);
  assert.equal(contentNumber('TTS_MAX_RATE'), LIMITS.TTS_MAX_RATE);
});

test('guessSpeechLang detects the script before falling back to the page language', () => {
  const guess = extractFunction('guessSpeechLang');
  assert.equal(guess('Xin chào các bạn', 'en'), 'vi');
  assert.equal(guess('こんにちは世界', 'en'), 'ja');
  assert.equal(guess('你好世界', 'en'), 'zh');
  assert.equal(guess('안녕하세요', 'en'), 'ko');
  assert.equal(guess('Привет мир', 'en'), 'ru');
  assert.equal(guess('Hello world', 'fr-FR'), 'fr-FR');
  assert.equal(guess('Hello world', ''), 'en');
  assert.equal(guess('Hello world', 'not a lang!'), 'en');
});

test('pickSpeechVoice prefers the chosen voice, then Microsoft natural voices for the language', () => {
  const pick = extractFunction('pickSpeechVoice');
  const voices = [
    { name: 'Google Tiếng Việt', lang: 'vi-VN', default: false },
    { name: 'Microsoft An - Vietnamese (Vietnam)', lang: 'vi-VN', default: false },
    { name: 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)', lang: 'vi-VN', default: false },
    { name: 'Microsoft Zira - English (United States)', lang: 'en-US', default: true }
  ];
  assert.equal(pick(voices, '', 'vi').name, 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)');
  assert.equal(pick(voices, 'Google Tiếng Việt', 'en').name, 'Google Tiếng Việt');
  assert.equal(pick(voices, 'Missing voice', 'en-GB').name, 'Microsoft Zira - English (United States)');
  assert.equal(pick(voices, '', 'ja'), null);
  assert.equal(pick([], '', 'en'), null);
});

test('speechChunks keeps every word and respects the chunk size', () => {
  const chunks = extractFunction('speechChunks');
  assert.deepEqual(chunks('One. Two! Three?', 220), ['One. Two! Three?']);
  assert.deepEqual(chunks('', 220), []);
  const long = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
  const parts = chunks(`${long}. Short tail.`, 100);
  assert.ok(parts.every((part) => part.length <= 100));
  assert.equal(parts.join(' ').split(/\s+/).length, 122);
  assert.ok(parts.at(-1).endsWith('Short tail.'));
});

function fakeSpeechWindow(initialVoices) {
  const listeners = new Set();
  const synth = {
    voices: initialVoices,
    getVoices: () => synth.voices,
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
    setVoices(next) {
      synth.voices = next;
      [...listeners].forEach((fn) => fn());
    },
    listeners
  };
  return { speechSynthesis: synth };
}

test('loadSpeechVoices waits for a chosen voice that Chrome has not listed yet', async () => {
  const match = contentScript.match(/function loadSpeechVoices\(([^)]*)\)\s*\{([\s\S]*?)\n {2}\}/);
  assert.ok(match, 'function loadSpeechVoices not found in content.js');
  const google = { name: 'Google Tiếng Việt', lang: 'vi-VN' };
  const zira = { name: 'Microsoft Zira - English (United States)', lang: 'en-US' };
  const fakeWindow = fakeSpeechWindow([google]);
  const load = new Function('window', match[1], match[2]).bind(null, fakeWindow);

  assert.deepEqual(await load(''), [google], 'no chosen voice: use the list as it is');
  const pending = load(zira.name, 1000);
  fakeWindow.speechSynthesis.setVoices([google]);
  fakeWindow.speechSynthesis.setVoices([google, zira]);
  assert.deepEqual(await pending, [google, zira]);
  assert.equal(fakeWindow.speechSynthesis.listeners.size, 0, 'listener removed');
  assert.deepEqual(await load('Missing voice', 20), [google, zira], 'gives up after the timeout');
});

test('Safari starts speech synchronously and Chromium refreshes settings before speaking', () => {
  const body = contentScript.match(/function speakText\(text,[^)]*\)\s*\{([\s\S]*?)\n {2}\}/)?.[1] || '';
  assert.match(body, /if \(retry \|\| webKit\) \{\s*[^{}]*playSpeech/);
  assert.match(body, /currentSpeechSettings\(\)\s*\.then\(async \(settings\)/);
  assert.match(body, /await loadSpeechVoices\(settings.voiceName\)/);
});

test('content script never reads chrome.storage (restricted to TRUSTED_CONTEXTS)', () => {
  const migrations = readFileSync(new URL('../../src/storage/durable.js', import.meta.url), 'utf8');
  assert.match(migrations, /accessLevel: 'TRUSTED_CONTEXTS'/);
  const code = contentScript.replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /chrome\.storage/, 'use GET_CONTENT_SETTINGS instead');
  assert.match(code, /type: 'GET_CONTENT_SETTINGS'/);
});

test('Safari prefers exact locale and local voices, including saved voice fallback', () => {
  const pick = extractFunction('pickSpeechVoice');
  for (const lang of ['vi-VN', 'en-GB', 'ja-JP', 'zh-TW', 'ko-KR']) {
    const voices = [
      { name: 'Microsoft Natural', lang, localService: false, default: true },
      { name: 'Local voice', lang, localService: true }
    ];
    assert.equal(pick(voices, 'Missing voice', lang, false).name, 'Local voice');
    assert.equal(pick(voices, 'Microsoft Natural', lang, false).name, 'Microsoft Natural');
  }
  const guess = extractFunction('guessSpeechLang');
  assert.equal(guess('漢字', 'ja-JP'), 'ja-JP');
  assert.equal(guess('繁體中文', 'zh-TW'), 'zh-TW');
  assert.equal(guess('Tiếng Việt', 'en'), 'vi');
  assert.ok(
    !extractFunction('speechChunks')('x'.repeat(219) + '😀', 220).some((part) => /[\uD800-\uDBFF]$/.test(part))
  );
});
