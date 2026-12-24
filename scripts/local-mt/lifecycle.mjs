import { DEFAULT_LOCAL_MT_POLICY, validLocalMtPolicy } from '../../src/shared/local-mt.js';

/** Owns the queue and the single model slot. A stopping child holds the slot until its exit is observed. */

export const IDLE_MS = 90 * 60_000;
export const STARTUP_MS = 22_000;
export const TRANSLATION_MS = 32_000;

export class LocalMtError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const unloaded = () =>
  new LocalMtError(409, 'model_unloaded', 'Local model unloaded. Start a new translation to load it again.');
const safariInactive = () =>
  new LocalMtError(409, 'safari_inactive', 'Safari is closed. Open Safari to use the local model.');
const unavailable = () => new LocalMtError(502, 'model_unavailable', 'Local model process unavailable.');
const timedOut = () => new LocalMtError(504, 'translation_timeout', 'Local translation timed out.');
const cold = () => ({ state: 'cold', model: null });

export function createLifecycle({
  models,
  startModel,
  isAvailable,
  watchSafari,
  timers = { setTimeout, clearTimeout },
  initialPolicy = DEFAULT_LOCAL_MT_POLICY,
  savePolicy = () => {},
  now = Date.now,
  requestMs = TRANSLATION_MS,
  safariPollMs = 2_000,
  stopWaitMs = 3_000
}) {
  const catalog = new Map(models.map((model) => [model.id, model]));
  let policy = initialPolicy;
  let queue = [];
  let slot;
  let generation = new AbortController();
  let safari;
  let safariTimer;
  let closed = false;

  function status() {
    if (!slot) return cold();
    const { phase, jobs, model } = slot;
    const state = phase === 'stopping' || jobs.size ? 'busy' : slot.idleSince === undefined ? phase : 'idle';
    return { state, model: model.id };
  }

  function stop(current) {
    if (current.phase === 'stopping') return;
    current.phase = 'stopping';
    timers.clearTimeout(current.idleTimer);
    current.idleTimer = undefined;
    current.controller.abort();
  }

  function cancelJobs(reason) {
    const pending = queue;
    queue = [];
    for (const job of pending) job.cancel(reason);
    for (const job of slot?.jobs ?? []) job.cancel(reason);
  }

  function invalidate(reason) {
    const current = slot;
    if (current) stop(current);
    generation.abort(reason);
    generation = new AbortController();
    cancelJobs(reason);
    return current;
  }

  async function waitForStop(current) {
    if (!current) return cold();
    let timer;
    try {
      await Promise.race([
        current.exited,
        new Promise((_, reject) => {
          timer = timers.setTimeout(() => reject(unavailable()), stopWaitMs);
        })
      ]);
      return cold();
    } finally {
      timers.clearTimeout(timer);
    }
  }

  function start(model) {
    const controller = new AbortController();
    let child;
    try {
      child = startModel(model, controller.signal);
    } catch {
      cancelJobs(unavailable());
      return;
    }
    const current = { model, controller, phase: 'loading', jobs: new Set(), idleTimer: undefined };
    slot = current;
    current.exited = child.exited.then(() => {
      if (current.phase !== 'stopping') invalidate(unavailable());
      slot = undefined;
      pump();
    });
    child.ready.then(
      (route) => {
        if (current.phase !== 'loading') return;
        current.phase = 'ready';
        current.route = route;
        pump();
      },
      (error) => {
        if (current.phase === 'loading') invalidate(error instanceof LocalMtError ? error : unavailable());
      }
    );
  }

  function dispatch(current, job) {
    current.jobs.add(job);
    // Work might reject after cancellation. Keep its lease until its upstream requests have settled.
    Promise.resolve()
      .then(() => {
        job.signal.throwIfAborted();
        return job.run(current.route, job.signal);
      })
      .then(job.resolve, job.reject)
      .finally(() => {
        current.jobs.delete(job);
        if (!current.jobs.size) current.idleSince = now();
        if (slot === current) pump();
      });
  }

  function pump() {
    const next = queue[0];
    if (!slot) {
      if (next) start(next.model);
      return;
    }
    if (slot.phase === 'stopping') return;
    if (slot.phase === 'loading') {
      if (next?.model !== slot.model) stop(slot);
      return;
    }

    while (queue[0]?.model === slot.model) {
      timers.clearTimeout(slot.idleTimer);
      slot.idleTimer = undefined;
      slot.idleSince = undefined;
      dispatch(slot, queue.shift());
    }
    if (slot.jobs.size) return;
    if (queue.length) stop(slot);
    else scheduleIdle(slot);
  }

  function scheduleIdle(current) {
    if (current.idleTimer !== undefined || current.idleSince === undefined || policy.mode === 'always') return;
    const remaining = current.idleSince + policy.idleMinutes * 60_000 - now();
    if (remaining <= 0) stop(current);
    else current.idleTimer = timers.setTimeout(() => stop(current), remaining);
  }

  async function pollSafari() {
    try {
      const identity = await watchSafari();
      if (closed) return;
      const previous = safari;
      safari = identity;
      if (previous && identity !== previous) invalidate(safariInactive());
    } catch {
      // A failed process query is not evidence that Safari quit.
    } finally {
      if (!closed) safariTimer = timers.setTimeout(pollSafari, safariPollMs);
    }
  }

  const monitoring = watchSafari ? pollSafari() : Promise.resolve();
  return {
    models: () => models.filter(isAvailable),
    status,
    policyStatus: () => ({ ...status(), policy }),
    setPolicy(value) {
      if (!validLocalMtPolicy(value))
        throw new LocalMtError(400, 'invalid_policy', 'Choose a mode and 1–720 whole minutes.');
      const next = { mode: value.mode, idleMinutes: value.idleMinutes };
      try {
        savePolicy(next);
      } catch {
        throw new LocalMtError(502, 'policy_write_failed', 'Could not save the local model policy.');
      }
      policy = next;
      if (slot?.phase === 'ready' && !slot.jobs.size) {
        timers.clearTimeout(slot.idleTimer);
        slot.idleTimer = undefined;
        scheduleIdle(slot);
      }
      return { ...status(), policy };
    },
    generation: () => generation.signal,
    monitoring,
    translate(id, run, { client, submitted = generation.signal } = {}) {
      submitted.throwIfAborted();
      client?.throwIfAborted();
      if (closed) throw unloaded();
      if (watchSafari && !safari) throw safariInactive();
      const model = catalog.get(id);
      if (!model) throw new LocalMtError(404, 'unknown_model', 'Choose a known local model.');
      if (!isAvailable(model))
        throw new LocalMtError(424, 'model_file_missing', 'The selected local model file is missing or unreadable.');
      return new Promise((resolve, reject) => {
        const controller = new AbortController();
        const onDisconnect = () => {
          job.cancel(client.reason);
          pump();
        };
        const finish = (settle, value) => {
          timers.clearTimeout(timer);
          client?.removeEventListener('abort', onDisconnect);
          settle(value);
        };
        const job = {
          model,
          run,
          signal: controller.signal,
          resolve: (value) => finish(resolve, value),
          reject: (error) => finish(reject, error),
          cancel(reason) {
            controller.abort(reason);
            queue = queue.filter((pending) => pending !== job);
            job.reject(reason);
          }
        };
        const timer = timers.setTimeout(() => {
          job.cancel(timedOut());
          pump();
        }, requestMs);
        client?.addEventListener('abort', onDisconnect, { once: true });
        queue.push(job);
        pump();
      });
    },
    unload: () => waitForStop(invalidate(unloaded())),
    close() {
      closed = true;
      timers.clearTimeout(safariTimer);
      return waitForStop(invalidate(unloaded()));
    }
  };
}
