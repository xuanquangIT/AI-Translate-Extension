/**
 * Read-aloud voice picker shared by popup and options. The grouping/labeling is pure
 * (testable in Node); only `renderVoiceSelect` and `speakSample` touch the DOM/speech API.
 * The content script picks the same voice by name, since every context sees the same
 * `speechSynthesis.getVoices()` list.
 */

import { LIMITS } from '../../shared/config.js';
import { addOption } from './dom.js';

export const AUTO_VOICE_LABEL = 'Auto (matches text)';

const VOICE_SAMPLES = {
  vi: 'Xin chào, đây là giọng đọc của LingoFlux.',
  ja: 'こんにちは、LingoFluxの音声です。',
  zh: '你好，这是 LingoFlux 的朗读声音。',
  ko: '안녕하세요, LingoFlux 음성입니다.',
  fr: 'Bonjour, ceci est la voix de LingoFlux.',
  de: 'Hallo, das ist die Stimme von LingoFlux.',
  es: 'Hola, esta es la voz de LingoFlux.'
};
const DEFAULT_SAMPLE = 'Hello, this is the LingoFlux reading voice.';

export const isMicrosoftVoice = (voice) => /microsoft/i.test(voice?.name || '');
const prefersMicrosoft = () => globalThis.chrome?.runtime?.getURL('/')?.startsWith('chrome-extension://') ?? false;
const baseLang = (lang) =>
  String(lang || '')
    .toLowerCase()
    .split(/[-_]/)[0];

/** "Microsoft HoaiMy Online (Natural) - Vietnamese (Vietnam)" → "HoaiMy Online (Natural)". */
export function voiceLabel(voice) {
  const name = String(voice?.name || '');
  if (!isMicrosoftVoice(voice)) return name;
  return name.replace(/^Microsoft\s+/i, '').replace(/\s+-\s+.*$/, '') || name;
}

function languageName(lang) {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(lang) || lang;
  } catch {
    return lang || 'Other';
  }
}

/**
 * Groups voices by language: `preferredLangs` first (in order), then alphabetically.
 * Within a group Microsoft voices come first, natural/online ones before local ones.
 */
export function groupVoices(voices, preferredLangs = [], preferMicrosoft = true) {
  const groups = new Map();
  for (const voice of Array.isArray(voices) ? voices : []) {
    if (!voice?.name) continue;
    const key = baseLang(voice.lang) || 'other';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(voice);
  }
  const rank = (voice) =>
    preferMicrosoft
      ? (isMicrosoftVoice(voice) ? 0 : 2) + (/natural|online/i.test(voice.name) ? 0 : 1)
      : (voice.localService ? 0 : 2) + (voice.default ? 0 : 1);
  const preferred = [...new Set(preferredLangs.map(baseLang).filter(Boolean))];
  const order = (lang) => (preferred.includes(lang) ? preferred.indexOf(lang) : preferred.length);
  return [...groups.entries()]
    .map(([lang, list]) => ({
      lang,
      label: languageName(lang),
      voices: list
        .sort((a, b) => rank(a) - rank(b) || voiceLabel(a).localeCompare(voiceLabel(b)))
        .map((voice) => ({ name: voice.name, label: voiceLabel(voice) }))
    }))
    .sort((a, b) => order(a.lang) - order(b.lang) || a.label.localeCompare(b.label));
}

/** Fills `select` with Auto + voices grouped by language and selects `saved` (kept even if unavailable). */
export function renderVoiceSelect(select, { saved = '', preferredLangs = [] } = {}) {
  const voices = globalThis.speechSynthesis?.getVoices() || [];
  select.replaceChildren();
  addOption(select, '', AUTO_VOICE_LABEL);
  for (const group of groupVoices(voices, preferredLangs, prefersMicrosoft())) {
    const element = document.createElement('optgroup');
    element.label = group.label;
    group.voices.forEach((voice) => addOption(element, voice.name, voice.label).setAttribute('title', voice.name));
    select.appendChild(element);
  }
  if (saved && !voices.some((voice) => voice.name === saved)) addOption(select, saved, `${saved} (not available)`);
  select.value = saved;
  return { total: voices.length, microsoft: voices.filter(isMicrosoftVoice).length };
}

/** Speaks a short sample with `voiceName` (or the browser default). Returns false when unsupported. */
export function speakSample(voiceName, rate = 1, preferredLang = '', onError = () => {}) {
  const synth = globalThis.speechSynthesis;
  if (!synth || typeof SpeechSynthesisUtterance !== 'function') return false;
  const voices = synth.getVoices();
  const target = preferredLang && preferredLang !== 'auto' ? preferredLang : globalThis.navigator?.language || 'en';
  const matching = voices.filter((voice) => baseLang(voice.lang) === baseLang(target));
  const voice =
    voices.find((item) => item.name === voiceName) ||
    (prefersMicrosoft() && matching.find((item) => isMicrosoftVoice(item) && /natural|online/i.test(item.name))) ||
    (prefersMicrosoft() && matching.find(isMicrosoftVoice)) ||
    matching.find((item) => item.localService) ||
    matching.find((item) => item.default) ||
    matching[0];
  const lang = voice?.lang || target;
  const utterance = new SpeechSynthesisUtterance(VOICE_SAMPLES[baseLang(lang)] || DEFAULT_SAMPLE);
  if (voice) utterance.voice = voice;
  utterance.lang = lang;
  const speed = Number(rate);
  utterance.rate =
    Number.isFinite(speed) && speed > 0 ? Math.min(LIMITS.TTS_MAX_RATE, Math.max(LIMITS.TTS_MIN_RATE, speed)) : 1;
  utterance.onerror = ({ error }) => {
    if (error !== 'canceled' && error !== 'interrupted')
      onError('Voice preview failed. Select another voice and try again.');
  };
  try {
    if (synth.speaking || synth.pending) synth.cancel();
    if (synth.paused) synth.resume();
    synth.speak(utterance);
  } catch {
    onError('Voice preview failed. Select another voice and try again.');
  }
  return true;
}

/** Calls `onChange` whenever the browser's voice list loads or changes. */
export function onVoicesChanged(onChange) {
  const synth = globalThis.speechSynthesis;
  if (!synth) return;
  synth.addEventListener('voiceschanged', onChange);
  // Some engines populate voices without sending an event.
  const timers = [250, 1000, 2000].map((delay) => setTimeout(onChange, delay));
  globalThis.addEventListener('focus', onChange);
  globalThis.addEventListener(
    'pagehide',
    () => {
      timers.forEach(clearTimeout);
      synth.removeEventListener('voiceschanged', onChange);
      globalThis.removeEventListener('focus', onChange);
      synth.cancel();
    },
    { once: true }
  );
}
