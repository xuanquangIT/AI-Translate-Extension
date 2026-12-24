import assert from 'node:assert/strict';
import test from 'node:test';

import { groupVoices, isMicrosoftVoice, voiceLabel } from '../../src/pages/shared/voices.js';

const voices = [
  { name: 'Google Tiếng Việt', lang: 'vi-VN' },
  { name: 'Microsoft An - Vietnamese (Vietnam)', lang: 'vi-VN' },
  { name: 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)', lang: 'vi-VN' },
  { name: 'Microsoft Zira - English (United States)', lang: 'en-US' },
  { name: 'Microsoft Aria Online (Natural) - English (United States)', lang: 'en-US' },
  { name: 'Microsoft Nanami Online (Natural) - Japanese (Japan)', lang: 'ja-JP' },
  { name: '', lang: 'fr-FR' }
];

test('voiceLabel shortens Microsoft voice names and leaves others alone', () => {
  assert.equal(voiceLabel(voices[2]), 'HoaiMy Online (Natural)');
  assert.equal(voiceLabel(voices[1]), 'An');
  assert.equal(voiceLabel(voices[0]), 'Google Tiếng Việt');
  assert.equal(isMicrosoftVoice(voices[0]), false);
  assert.equal(isMicrosoftVoice(voices[3]), true);
});

test('groupVoices puts preferred languages first and Microsoft natural voices first in a group', () => {
  const groups = groupVoices(voices, ['vi', 'en-GB']);
  assert.deepEqual(
    groups.map((group) => group.lang),
    ['vi', 'en', 'ja']
  );
  assert.deepEqual(
    groups[0].voices.map((voice) => voice.label),
    ['HoaiMy Online (Natural)', 'An', 'Google Tiếng Việt']
  );
  assert.equal(groups[0].voices[0].name, 'Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)');
  assert.deepEqual(
    groups[1].voices.map((voice) => voice.label),
    ['Aria Online (Natural)', 'Zira']
  );
  assert.equal(groups[1].label, 'English');
});

test('groupVoices without preferences sorts languages by name and ignores bad input', () => {
  assert.deepEqual(
    groupVoices(voices).map((group) => group.label),
    ['English', 'Japanese', 'Vietnamese']
  );
  assert.deepEqual(groupVoices(null), []);
});

test('preview falls back by language, clamps speed and surfaces failures', async (t) => {
  const { speakSample } = await import('../../src/pages/shared/voices.js');
  const spoken = [];
  const local = { name: 'Kyoko', lang: 'ja-JP', localService: true };
  globalThis.speechSynthesis = { getVoices: () => [local], speak: (utterance) => spoken.push(utterance) };
  globalThis.SpeechSynthesisUtterance = class {
    constructor(text) {
      this.text = text;
    }
  };
  t.after(() => {
    delete globalThis.speechSynthesis;
    delete globalThis.SpeechSynthesisUtterance;
  });
  const errors = [];
  assert.equal(
    speakSample('Unavailable', 99, 'ja', (error) => errors.push(error)),
    true
  );
  assert.equal(spoken[0].voice, local);
  assert.equal(spoken[0].rate, 2);
  assert.match(spoken[0].text, /こんにちは/);
  spoken[0].onerror({ error: 'canceled' });
  assert.equal(errors.length, 0);
  spoken[0].onerror({ error: 'not-allowed' });
  assert.match(errors[0], /Voice preview failed/);
  speakSample('', -10, 'ko');
  assert.equal(spoken[1].rate, 1);
  assert.equal(spoken[1].lang, 'ko');
});
