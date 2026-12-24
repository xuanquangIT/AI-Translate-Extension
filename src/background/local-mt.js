import { LOCAL_MT_BASE_URL } from '../shared/config.js';
import { isLocalMt, validLocalMtPolicy } from '../shared/local-mt.js';
import { getProviders, isWebKit } from '../storage/index.js';
import { requireProviderAccess } from './access.js';

let generation = 0;
let releasing = false;

export function localMtSubmission() {
  const submitted = generation;
  return (provider) => {
    if (isLocalMt(provider) && (releasing || submitted !== generation)) {
      throw Object.assign(new Error('Local model released. Start a new translation.'), { localMtStopped: true });
    }
  };
}

export async function controlLocalMt({ action, policy } = {}) {
  const routes = { status: 'policy', save: 'policy', release: 'unload' };
  if (!Object.hasOwn(routes, action)) throw new Error('Unknown local model action.');
  const providers = isWebKit() ? (await getProviders()).filter(isLocalMt) : [];
  const provider = providers.find((entry) => entry.enabled);
  if (!provider) throw new Error('Enable the Local MT provider in Safari Settings.');
  await requireProviderAccess(provider);
  if (action === 'save' && !validLocalMtPolicy(policy)) throw new Error('Choose a mode and 1–720 whole minutes.');
  if (releasing) throw new Error('Local model release in progress.');
  const release = action === 'release';
  if (release) {
    releasing = true;
    generation++;
  }
  try {
    if (release) {
      const ids = new Set(providers.map(({ id }) => id));
      const entries = await chrome.storage.session.get(null);
      const jobs = Object.keys(entries).filter(
        (key) => key.startsWith('pageOptions_') && ids.has(entries[key]?.modelProvider)
      );
      if (jobs.length) await chrome.storage.session.remove(jobs);
    }
    const response = await fetch(LOCAL_MT_BASE_URL + '/local-mt/' + routes[action], {
      method: action === 'status' ? 'GET' : 'POST',
      ...(action !== 'status' && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(release ? {} : policy)
      }),
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(5000)
    }).catch(() => null);
    if (!response) throw new Error('Start the macOS Local MT helper to manage the model.');
    if (!response.ok)
      throw new Error(
        release ? 'Could not confirm that the model stopped.' : 'Local model settings unavailable. Check the helper.'
      );
    const body = await response.json().catch(() => null);
    if (
      !['cold', 'loading', 'ready', 'busy', 'idle'].includes(body?.state) ||
      (body.state === 'cold'
        ? body.model !== null
        : typeof body.model !== 'string' || !/^[a-z0-9_-]{1,100}$/.test(body.model)) ||
      (!release && !validLocalMtPolicy(body.policy))
    )
      throw new Error('Invalid reply from the Local MT helper.');
    return {
      state: body.state,
      model: body.model,
      ...(!release && { policy: { mode: body.policy.mode, idleMinutes: body.policy.idleMinutes } })
    };
  } finally {
    if (release) releasing = false;
  }
}
