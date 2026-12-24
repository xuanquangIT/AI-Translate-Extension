import { BACKGROUND_MESSAGES as M } from '../../shared/messages.js';
import { request } from './runtime.js';

const labels = {
  cold: 'Local model is cold',
  loading: 'Loading local model…',
  ready: 'Local model ready',
  busy: 'Local model busy',
  idle: 'Local model warm'
};

export function localMtControls(visible) {
  const panel = document.getElementById('localMt');
  const status = panel.querySelector('[data-status]');
  const release = panel.querySelector('[data-release]');
  const save = panel.querySelector('[data-save]');
  const mode = panel.querySelector('[data-mode]');
  const minutes = panel.querySelector('[data-minutes]');
  let polling = false;
  let acting = false;
  let revision = 0;
  let dirty = false;
  let stopped = false;
  let actionError;

  function renderPolicy(policy) {
    if (!mode || !policy || dirty) return;
    mode.value = policy.mode;
    minutes.value = policy.idleMinutes;
    minutes.disabled = mode.value === 'always';
  }

  async function refresh(action = 'status') {
    panel.hidden = !visible();
    if (stopped || panel.hidden || document.hidden || acting || (action === 'status' && polling)) return;
    const current = ++revision;
    if (action === 'status') polling = true;
    else acting = true;
    const editing = action === 'save';
    const policy = editing ? { mode: mode.value, idleMinutes: minutes.valueAsNumber } : undefined;
    if (action !== 'status') actionError = undefined;
    if (acting) {
      release.disabled = true;
      if (save) save.disabled = true;
    }
    try {
      const result = await request(M.CONTROL_LOCAL_MT, { action, policy });
      if (current !== revision || stopped) return;
      if (editing) dirty = mode.value !== policy.mode || minutes.valueAsNumber !== policy.idleMinutes;
      renderPolicy(result.policy);
      status.classList.toggle('error', Boolean(actionError));
      status.textContent = actionError || labels[result.state] + (result.model ? ' · ' + result.model : '');
      release.disabled = result.state === 'cold';
      if (save) save.disabled = false;
    } catch (error) {
      if (current !== revision || stopped) return;
      if (action !== 'status') actionError = error.message;
      status.classList.add('error');
      release.disabled = true;
      if (save && !editing) save.disabled = true;
      status.textContent = actionError || error.message;
      if (save && editing) save.disabled = false;
    } finally {
      if (action === 'status') polling = false;
      else acting = false;
    }
  }

  if (mode) {
    mode.addEventListener('change', () => {
      dirty = true;
      minutes.disabled = mode.value === 'always';
    });
    minutes.addEventListener('input', () => {
      dirty = true;
    });
    save.addEventListener('click', () => refresh('save'));
  }
  release.addEventListener('click', () => refresh('release'));
  const interval = setInterval(() => refresh(), 1500);
  window.addEventListener(
    'pagehide',
    () => {
      stopped = true;
      clearInterval(interval);
    },
    { once: true }
  );
  return refresh;
}
