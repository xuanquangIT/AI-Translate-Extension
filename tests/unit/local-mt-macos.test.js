import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createMacHelper, policyFile, safariIdentity } from '../../scripts/local-mt/start-macos.mjs';
import { IDLE_MS, TRANSLATION_MS } from '../../scripts/local-mt/lifecycle.mjs';

const GEMMA = { id: 'gemma', file: '/fixture/gemma.gguf', port: 37814 };
const INDEX = { id: 'index', file: '/fixture/index.gguf', port: 37815 };
const COLD = { state: 'cold', model: null };
const defer = () => Promise.withResolvers();

function clock() {
  let now = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout(call, ms) {
      const token = Symbol();
      pending.set(token, { at: now + ms, call });
      return token;
    },
    clearTimeout(token) {
      pending.delete(token);
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const [token, timer] = [...pending.entries()].sort((a, b) => a[1].at - b[1].at)[0] || [];
        if (!timer || timer.at > end) break;
        now = timer.at;
        pending.delete(token);
        timer.call();
        await setImmediate();
      }
      now = end;
    }
  };
}

function abortable(promise, signal) {
  signal.throwIfAborted();
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', cancel));
}

function fixture({ watchSafari = null, available = () => true, startupDeadline } = {}) {
  const timers = clock();
  const children = [];
  const inferences = [];
  const probes = [];
  const calls = [];
  const { handler, lifecycle } = createMacHelper({
    models: [GEMMA, INDEX],
    budget: { parallel: 2, ctx: 8192 },
    binary: '/fixture/llama-server',
    device: 'MTL0',
    embedDevice: 'none',
    watchSafari,
    isAvailable: available,
    timers,
    now: timers.now,
    startupDeadline,
    spawnChild(binary, args, options) {
      assert.equal(binary, '/fixture/llama-server');
      assert.equal(options.stdio, 'ignore');
      assert.ok(
        children.every((child) => child.exitCode !== null),
        'one model process at a time'
      );
      const child = Object.assign(new EventEmitter(), {
        pid: children.length + 1,
        exitCode: null,
        signalCode: null,
        file: args[args.indexOf('-m') + 1],
        port: args[args.indexOf('--port') + 1],
        args,
        key: options.env.LLAMA_API_KEY,
        loaded: defer(),
        killed: [],
        exit(code = 0) {
          this.exitCode = code;
          this.emit('close', code);
        },
        kill(signal) {
          this.killed.push(signal);
        }
      });
      children.push(child);
      return child;
    },
    async fetchImpl(url, options) {
      const endpoint = new URL(url);
      const child = children.findLast((candidate) => candidate.port === endpoint.port);
      assert.equal(endpoint.hostname, '127.0.0.1');
      assert.equal(options.redirect, 'error');
      const authorization = options.headers?.Authorization;
      calls.push(endpoint.pathname);
      if (endpoint.pathname === '/v1/models') {
        probes.push(authorization);
        if (!authorization) return new Response(null, { status: 401 });
        assert.equal(authorization, 'Bearer ' + child.key);
        return abortable(child.loaded.promise, options.signal);
      }
      assert.equal(authorization, 'Bearer ' + child.key);
      const inference = { child, result: defer(), signal: options.signal };
      inferences.push(inference);
      return abortable(inference.result.promise, options.signal);
    }
  });

  function request(url, { method = 'GET', json, stream, headers = {}, drop = false } = {}) {
    const req = Object.assign(stream ?? Readable.from(json === undefined ? [] : [Buffer.from(JSON.stringify(json))]), {
      method,
      url,
      headers: { host: '127.0.0.1:37813', 'content-type': 'application/json', ...headers }
    });
    const res = Object.assign(new EventEmitter(), {
      writeHead(status) {
        this.status = status;
      },
      end(payload) {
        this.body = JSON.parse(payload);
      }
    });
    const done = handler(req, res).then(() => ({ http: res.status, body: res.body }));
    if (drop) {
      return {
        done,
        disconnect() {
          res.destroyed = true;
          res.emit('close');
        }
      };
    }
    return done;
  }

  function body(model, batch) {
    const input = batch
      ? { segments: ['t0', 't1', 't2'].map((id) => ({ id, text: 'Good morning' })) }
      : { source_text: 'Good morning' };
    return {
      model,
      messages: [
        {
          role: 'user',
          content: JSON.stringify({ operation: 'translate_only', target_language: 'vi', ...input })
        }
      ]
    };
  }

  return {
    lifecycle,
    children,
    inferences,
    probes,
    calls,
    timers,
    request,
    body,
    translate: (id, options = {}) =>
      request('/v1/chat/completions', { method: 'POST', json: body(id, options.batch), ...options }),
    unload: () => request('/v1/local-mt/unload', { method: 'POST', json: {} }),
    status: async () => (await request('/v1/local-mt/status')).body
  };
}

const boot = (child) => child.loaded.resolve(Response.json({ object: 'list' }));
const finish = ({ result }) => result.resolve(Response.json({ choices: [{ message: { content: 'Xin chào' } }] }));
const error = (reply, http, code) => {
  assert.equal(reply.http, http);
  assert.equal(reply.body.error.code, code);
};

test('helper starts cold, discovers without probing, and starts only the requested model', async () => {
  const f = fixture();
  assert.deepEqual(await f.request('/health'), { http: 200, body: { ok: true } });
  assert.deepEqual(await f.status(), COLD);
  assert.deepEqual(
    (await f.request('/v1/models')).body.data.map(({ id }) => id),
    ['gemma', 'index']
  );
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.children, []);
  const reply = f.translate('index');
  await setImmediate();
  assert.deepEqual(await f.status(), { state: 'loading', model: 'index' });
  const [child] = f.children;
  assert.equal(child.file, INDEX.file);
  assert.deepEqual(f.probes, [undefined, 'Bearer ' + child.key]);
  assert.ok(child.args.includes('--no-webui'));
  assert.ok(child.args.includes('--no-cors-credentials'));
  assert.ok(!child.args.includes(child.key));
  assert.ok(!JSON.stringify(await f.status()).includes(child.key));
  boot(child);
  await setImmediate();
  assert.deepEqual(await f.status(), { state: 'busy', model: 'index' });
  finish(f.inferences[0]);
  const { http, body } = await reply;
  assert.equal(http, 200);
  assert.equal(body.model, 'index');
  assert.deepEqual(JSON.parse(body.choices[0].message.content), { translation: 'Xin chào' });
  assert.deepEqual(await f.status(), { state: 'idle', model: 'index' });
});

test('same-model requests share startup and run together, then a waiting model switches after exit', async () => {
  const f = fixture();
  const first = f.translate('gemma');
  const second = f.translate('gemma');
  const other = f.translate('index');
  const last = f.translate('gemma');
  await setImmediate();
  assert.equal(f.children.length, 1);
  boot(f.children[0]);
  await setImmediate();
  assert.equal(f.inferences.length, 2);
  finish(f.inferences[0]);
  assert.equal((await first).http, 200);
  assert.deepEqual(f.children[0].killed, []);
  finish(f.inferences[1]);
  assert.equal((await second).http, 200);
  await setImmediate();
  assert.deepEqual(f.children[0].killed, ['SIGTERM']);
  assert.equal(f.children.length, 1);
  f.children[0].exit();
  await setImmediate();
  const index = f.children[1];
  assert.equal(index.file, INDEX.file);
  assert.notEqual(index.key, f.children[0].key);
  boot(index);
  await setImmediate();
  finish(f.inferences[2]);
  assert.equal((await other).http, 200);
  assert.equal(f.children.length, 2);
  index.exit();
  await setImmediate();
  const gemma = f.children[2];
  assert.equal(gemma.file, GEMMA.file);
  boot(gemma);
  await setImmediate();
  finish(f.inferences[3]);
  assert.equal((await last).http, 200);
});

test('the model stays loaded while busy and read-only requests do not extend the idle timer', async () => {
  const f = fixture();
  await f.timers.advance(IDLE_MS);
  const reply = f.translate('gemma');
  await setImmediate();
  const [child] = f.children;
  boot(child);
  await setImmediate();
  await f.timers.advance(TRANSLATION_MS - 1);
  assert.deepEqual(child.killed, []);
  finish(f.inferences[0]);
  await reply;
  await setImmediate();

  await f.timers.advance(IDLE_MS - 1);
  const calls = [...f.calls];
  await f.request('/health');
  await f.request('/v1/models');
  assert.deepEqual(await f.status(), { state: 'idle', model: 'gemma' });
  assert.deepEqual(f.calls, calls);
  await f.timers.advance(1);
  assert.deepEqual(child.killed, ['SIGTERM']);
  assert.deepEqual(await f.status(), { state: 'busy', model: 'gemma' });
  child.exit();
  await setImmediate();
  assert.deepEqual(await f.status(), COLD);
});

test('a new warm lease cancels the old idle timer and a batch error drains sibling inference before switching', async () => {
  const f = fixture();
  const first = f.translate('gemma');
  await setImmediate();
  const [child] = f.children;
  boot(child);
  await setImmediate();
  finish(f.inferences[0]);
  await first;
  await setImmediate();
  await f.timers.advance(IDLE_MS - 1);
  const batch = f.translate('gemma', { batch: true });
  const other = f.translate('index');
  await setImmediate();
  await f.timers.advance(1);
  assert.deepEqual(child.killed, []);
  f.inferences[1].result.resolve(new Response(null, { status: 500 }));
  await setImmediate();
  assert.deepEqual(child.killed, []);
  assert.equal(f.inferences.length, 3);
  finish(f.inferences[2]);
  error(await batch, 502, 'translation_failed');
  await setImmediate();
  assert.deepEqual(child.killed, ['SIGTERM']);
  child.exit();
  await setImmediate();
  boot(f.children[1]);
  await setImmediate();
  finish(f.inferences[3]);
  assert.equal((await other).http, 200);
});

test('force unload cancels in-flight, queued and partially received work; next request waits for exit', async () => {
  const f = fixture();
  const active = f.translate('gemma', { batch: true });
  const queued = f.translate('index');
  const body = new PassThrough();
  const delayed = f.request('/v1/chat/completions', { method: 'POST', stream: body });
  await setImmediate();
  boot(f.children[0]);
  await setImmediate();
  assert.equal(f.inferences.length, 2);
  const unloading = f.unload();
  error(await active, 409, 'model_unloaded');
  error(await queued, 409, 'model_unloaded');
  assert.ok(f.inferences.every(({ signal }) => signal.aborted));
  body.end(JSON.stringify(f.body('gemma')));
  error(await delayed, 409, 'model_unloaded');
  await f.timers.advance(1000);
  assert.deepEqual(f.children[0].killed, ['SIGTERM', 'SIGKILL']);
  const fresh = f.translate('index');
  await setImmediate();
  assert.equal(f.children.length, 1);
  f.children[0].exit();
  assert.deepEqual(await unloading, { http: 200, body: COLD });
  assert.equal(f.children.length, 2);
  boot(f.children[1]);
  await setImmediate();
  assert.equal(f.inferences.length, 3);
  finish(f.inferences[2]);
  assert.equal((await fresh).http, 200);
});

test('unload during startup aborts the probe and a late readiness result cannot restart the child', async () => {
  const f = fixture();
  const reply = f.translate('gemma');
  await setImmediate();
  const [child] = f.children;
  const unloading = f.unload();
  error(await reply, 409, 'model_unloaded');
  boot(child);
  child.exit();
  assert.deepEqual(await unloading, { http: 200, body: COLD });
  assert.deepEqual(await f.unload(), { http: 200, body: COLD });
  assert.equal(f.children.length, 1);
  assert.equal(f.inferences.length, 0);
});

test('Safari exit cancels work and unloads; a new Safari PID can use the helper', async () => {
  let pid = '123';
  const f = fixture({ watchSafari: async () => pid });
  await f.lifecycle.monitoring;
  const reply = f.translate('gemma');
  await setImmediate();
  const [child] = f.children;
  pid = '';
  await f.timers.advance(2000);
  error(await reply, 409, 'safari_inactive');
  assert.deepEqual(child.killed, ['SIGTERM']);
  child.exit();
  error(await f.translate('gemma'), 409, 'safari_inactive');
  assert.deepEqual(await f.status(), COLD);
  pid = '456';
  await f.timers.advance(2000);
  const next = f.translate('gemma');
  await setImmediate();
  boot(f.children[1]);
  await setImmediate();
  finish(f.inferences[0]);
  assert.equal((await next).http, 200);
});

test('Safari process check uses exact name and current user and distinguishes query errors from exit', async () => {
  assert.equal(
    await safariIdentity(async (binary, args) => {
      assert.equal(binary, '/usr/bin/pgrep');
      assert.deepEqual(args, ['-o', '-x', '-u', '501', 'Safari']);
      return { stdout: '123\n' };
    }, 501),
    '123'
  );
  const failure = (code) => async () => {
    throw Object.assign(new Error('mock process query failure'), { code });
  };
  assert.equal(await safariIdentity(failure(1), 501), '');
  await assert.rejects(safariIdentity(failure(2), 501));
});

test('a child crash fails active and waiting jobs, and only a fresh request restarts a model', async () => {
  const f = fixture();
  const running = f.translate('gemma');
  const waiting = f.translate('index');
  await setImmediate();
  boot(f.children[0]);
  await setImmediate();
  f.children[0].exit(1);
  error(await running, 502, 'model_unavailable');
  error(await waiting, 502, 'model_unavailable');
  assert.equal(f.inferences[0].signal.aborted, true);
  assert.deepEqual(await f.status(), COLD);
  assert.equal(f.children.length, 1);
  const fresh = f.translate('index');
  await setImmediate();
  boot(f.children[1]);
  await setImmediate();
  finish(f.inferences[1]);
  assert.equal((await fresh).http, 200);
});

test('readiness and translation deadlines cancel work; failed shutdown keeps the model slot fenced', async () => {
  const deadline = new AbortController();
  const f = fixture({ startupDeadline: () => deadline.signal });
  const first = f.translate('gemma');
  await setImmediate();
  deadline.abort();
  error(await first, 504, 'model_start_timeout');
  const unloading = f.unload();
  await setImmediate();
  const next = f.translate('index');
  await setImmediate();
  await f.timers.advance(3000);
  error(await unloading, 502, 'model_unavailable');
  await f.timers.advance(TRANSLATION_MS);
  error(await next, 504, 'translation_timeout');
  assert.equal(f.children.length, 1);
  f.children[0].exit();
  await setImmediate();
  assert.deepEqual(await f.status(), COLD);
});

test('disconnected requests abort inference and finish their lease before a waiting model starts', async () => {
  const f = fixture();
  const active = f.translate('gemma', { drop: true });
  await setImmediate();
  boot(f.children[0]);
  await setImmediate();
  const waiting = f.translate('index');
  active.disconnect();
  assert.equal((await active.done).http, undefined);
  await setImmediate();
  assert.equal(f.inferences[0].signal.aborted, true);
  assert.deepEqual(f.children[0].killed, ['SIGTERM']);
  f.children[0].exit();
  await setImmediate();
  boot(f.children[1]);
  await setImmediate();
  finish(f.inferences[1]);
  assert.equal((await waiting).http, 200);
});

test('strict catalog, missing files, and access checks never load a model', async () => {
  const f = fixture({ available: ({ id }) => id === 'gemma' });
  assert.deepEqual(
    (await f.request('/v1/models')).body.data.map(({ id }) => id),
    ['gemma']
  );
  error(await f.translate('other'), 404, 'unknown_model');
  error(await f.translate(undefined), 404, 'unknown_model');
  error(await f.translate('index'), 424, 'model_file_missing');
  for (const [url, method, json] of [
    ['/health', 'GET'],
    ['/v1/models', 'GET'],
    ['/v1/local-mt/status', 'GET'],
    ['/v1/local-mt/unload', 'POST', {}],
    ['/v1/chat/completions', 'POST', f.body('gemma')]
  ]) {
    for (const headers of [{ host: 'local.example:37813' }, { origin: 'https://example.org' }]) {
      assert.equal((await f.request(url, { method, json, headers })).http, 403);
    }
  }
  assert.equal((await f.request('/v1/local-mt/unload', { method: 'POST', json: [] })).http, 400);
  assert.equal((await f.request('/v1/local-mt/unload', { method: 'POST', json: { model: '/tmp/a' } })).http, 400);
  const headers = { 'content-type': 'text/plain', origin: 'safari-web-extension://test-id' };
  assert.equal((await f.request('/v1/local-mt/unload', { method: 'POST', json: {}, headers })).http, 415);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.children, []);
});

test('always policy disables idle release and changing to auto uses elapsed translation idle time', async () => {
  const f = fixture();
  const policy = (json) => f.request('/v1/local-mt/policy', json ? { method: 'POST', json } : {});
  assert.deepEqual((await policy()).body, { ...COLD, policy: { mode: 'auto', idleMinutes: 90 } });
  error(await policy({ mode: 'auto', idleMinutes: 0 }), 400, 'invalid_policy');
  error(await policy({ mode: 'always', idleMinutes: 90, file: 'invalid' }), 400, 'invalid_policy');
  assert.equal((await policy({ mode: 'always', idleMinutes: 90 })).http, 200);
  assert.equal(f.children.length, 0);
  const translation = f.translate('gemma');
  await setImmediate();
  boot(f.children[0]);
  await setImmediate();
  finish(f.inferences[0]);
  await translation;
  await setImmediate();
  await f.timers.advance(IDLE_MS + 1);
  assert.deepEqual(await f.status(), { state: 'idle', model: 'gemma' });
  assert.equal((await policy({ mode: 'auto', idleMinutes: 1 })).body.state, 'busy');
  assert.deepEqual(f.children[0].killed, ['SIGTERM']);
  f.children[0].exit();
  await setImmediate();
  assert.deepEqual(await f.status(), COLD);
  assert.equal(f.children.length, 1);
});

test('policy persists across helper launches and malformed files fall back to the default', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lingoflux-policy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'policy.json');
  assert.deepEqual(policyFile(file).initialPolicy, { mode: 'auto', idleMinutes: 90 });
  const policy = { mode: 'always', idleMinutes: 120 };
  policyFile(file).savePolicy(policy);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), policy);
  assert.deepEqual(policyFile(file).initialPolicy, policy);
  writeFileSync(file, '{"mode":"auto","idleMinutes":"5"}');
  assert.deepEqual(policyFile(file).initialPolicy, { mode: 'auto', idleMinutes: 90 });
});
