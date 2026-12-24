/**
 * Local OpenAI-compatible bridge between LingoFlux and one llama-server per loaded local model
 * (scripts/local-mt/models.mjs: Gemma 4 E2B on 37814, Index-Translate 2B on 37815).
 *
 *   LingoFlux ──POST /v1/chat/completions (JSON envelope, "model": id)──▶ this bridge (127.0.0.1:37813)
 *     ──one request per segment, in parallel──▶ that model's llama-server (continuous batching)
 *
 * Standalone use serves a single upstream:
 * Usage: node scripts/local-mt/server.mjs [--port 37813] [--upstream http://127.0.0.1:37814]
 *        [--concurrency 32] [--model gemma-4-e2b-q4_k_m]
 * Binds to 127.0.0.1 only and sends no CORS headers, so web pages cannot read its replies; the
 * extension's service worker can, through its host permissions. Page text is never logged.
 */

import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { MAX_SEGMENT_TOKENS, chatCompletion, parseEnvelope, translateEnvelope } from './lib.mjs';
import { LocalMtError } from './lifecycle.mjs';
import { BRIDGE_PORT, LLAMA_PORT, modelId } from './paths.mjs';

const LOOPBACK_HOST = '127.0.0.1';
const REQUEST_TIMEOUT_MS = 30_000;
const EXTENSION_ORIGIN = /^(chrome|webkit|safari|safari-web)-extension:\/\/[a-z0-9-]+$/i;

function loopbackEndpoint(address) {
  const url = new URL(address);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== LOOPBACK_HOST ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    throw new Error('The llama-server upstream must be an HTTP origin on 127.0.0.1.');
  }
  return url.origin;
}

const upstreamAuth = (apiKey) => (apiKey ? { Authorization: `Bearer ${apiKey}` } : {});

export async function upstreamReady(upstream, fetchImpl = fetch, timeout = 1500, apiKey, cancellation) {
  const endpoint = loopbackEndpoint(upstream);
  try {
    const deadline = AbortSignal.timeout(timeout);
    const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
    signal.throwIfAborted();
    const options = { redirect: 'error', signal };
    if (apiKey) {
      const unauthenticated = await fetchImpl(endpoint + '/v1/models', options);
      await unauthenticated.body?.cancel();
      if (unauthenticated.status !== 401) return false;
    }
    const response = await fetchImpl(endpoint + (apiKey ? '/v1/models' : '/health'), {
      ...options,
      headers: upstreamAuth(apiKey)
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Greedy decoding keeps translations stable (sampling changed the wording run to run) and was the setting measured
 * in docs/LOCAL_MT.md. Thinking is switched off: it adds latency and tokens and does not help short segments.
 */
export const DEFAULT_SAMPLING = Object.freeze({ temperature: 0 });

/** The llama-server chat request for one segment. */
export function completionBody(prompt, maxTokens, sampling = DEFAULT_SAMPLING) {
  return {
    messages: [{ role: 'user', content: prompt }],
    max_tokens: maxTokens,
    stream: false,
    chat_template_kwargs: { enable_thinking: false },
    ...sampling
  };
}

export function parseArgs(argv, env = process.env) {
  const get = (flag, envName, fallback) => {
    const index = argv.indexOf(flag);
    if (index >= 0 && argv[index + 1]) return argv[index + 1];
    return env[envName] || fallback;
  };
  return {
    port: Number(get('--port', 'LOCAL_MT_PORT', BRIDGE_PORT)),
    upstream: String(get('--upstream', 'LOCAL_MT_UPSTREAM', `http://127.0.0.1:${LLAMA_PORT}`)).replace(/\/+$/, ''),
    concurrency: Number(get('--concurrency', 'LOCAL_MT_CONCURRENCY', 32)),
    model: String(get('--model', 'LOCAL_MT_MODEL', modelId()))
  };
}

/** Returns a translateText function that calls llama-server's OpenAI endpoint for one segment. */
export function upstreamTranslator({
  upstream,
  apiKey,
  sampling = DEFAULT_SAMPLING,
  fetchImpl = fetch,
  timeout = REQUEST_TIMEOUT_MS,
  cancellation
}) {
  const endpoint = loopbackEndpoint(upstream);
  const complete = async (prompt, maxTokens) => {
    cancellation?.throwIfAborted();
    const deadline = AbortSignal.timeout(timeout);
    const signal = cancellation ? AbortSignal.any([deadline, cancellation]) : deadline;
    let response;
    try {
      response = await fetchImpl(`${endpoint}/v1/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/json', ...upstreamAuth(apiKey) },
        body: JSON.stringify(completionBody(prompt, maxTokens, sampling))
      });
    } catch {
      cancellation?.throwIfAborted();
      throw new Error(signal.aborted ? 'Local model timed out.' : 'Local model unavailable.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`llama-server returned HTTP ${response.status}.`);
    }
    try {
      return await response.json();
    } catch {
      cancellation?.throwIfAborted();
      throw new Error(signal.aborted ? 'Local model timed out.' : 'Invalid response from the local model.');
    }
  };
  return async ({ prompt, maxTokens }) => {
    let data = await complete(prompt, maxTokens);
    // A reply cut at max_tokens is an incomplete translation: retry once with a larger budget, then fail closed.
    if (data?.choices?.[0]?.finish_reason === 'length') {
      const larger = Math.min(MAX_SEGMENT_TOKENS, maxTokens * 4);
      if (larger > maxTokens) data = await complete(prompt, larger);
      if (data?.choices?.[0]?.finish_reason === 'length') throw new Error('The local model output was cut off.');
    }
    return {
      text: data?.choices?.[0]?.message?.content ?? '',
      promptTokens: data?.usage?.prompt_tokens ?? 0,
      completionTokens: data?.usage?.completion_tokens ?? 0
    };
  };
}

function send(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Picks the loaded model a request asks for. An unknown or missing name goes to the first route, so a LingoFlux
 * provider saved with another model id keeps working after the tray switches models.
 */
export function pickRoute(routes, requested) {
  const name = String(requested || '').trim();
  return routes.find((route) => route.id === name) ?? routes[0];
}

/**
 * Builds the request handler. Pass `routes` ([{ id, translateText, buildPrompt? }], one per loaded model) or the
 * single-model shorthand `model` + `translateText`. `translateText` is injectable for tests.
 */
export function createHandler({
  model,
  concurrency,
  translateText,
  buildPrompt,
  routes,
  lifecycle,
  checkHealth = async () => true,
  log = () => {}
}) {
  const table = routes?.length ? routes : [{ id: model, translateText, buildPrompt }];
  return async (req, res) => {
    const { host, origin, 'content-type': contentType } = req.headers;
    if (!/^127\.0\.0\.1(?::\d+)?$/.test(host || '') || (origin && !EXTENSION_ORIGIN.test(origin))) {
      return send(res, 403, { error: { message: 'Local bridge access denied.' } });
    }
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname.replace(/\/+$/, '');
      if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
        const data = (lifecycle ? lifecycle.models() : table).map((route) => ({
          id: route.id,
          object: 'model',
          owned_by: 'local'
        }));
        return send(res, 200, { object: 'list', data });
      }
      if (req.method === 'GET' && path === '/health') {
        const ok = await checkHealth();
        return send(res, ok ? 200 : 503, { ok });
      }
      if (lifecycle && req.method === 'GET' && path === '/v1/local-mt/status') {
        return send(res, 200, lifecycle.status());
      }
      const policy = lifecycle && path === '/v1/local-mt/policy';
      if (policy && req.method === 'GET') return send(res, 200, lifecycle.policyStatus());
      const unload = lifecycle && path === '/v1/local-mt/unload';
      if (
        req.method !== 'POST' ||
        !(policy || unload || path === '/v1/chat/completions' || path === '/chat/completions')
      ) {
        return send(res, 404, { error: { message: 'Not found.' } });
      }

      if (!/^application\/json(?:\s*;|$)/i.test(contentType || '')) {
        return send(res, 415, { error: { message: 'Expected application/json.' } });
      }
      const submitted = lifecycle?.generation();
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (error) {
        return send(res, 400, { error: { message: 'Invalid JSON body.' } });
      }
      if (policy) return send(res, 200, lifecycle.setPolicy(body));
      if (unload) {
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
          return send(res, 400, { error: { message: 'Expected an empty JSON object.' } });
        }
        return send(res, 200, await lifecycle.unload());
      }
      let envelope;
      try {
        envelope = parseEnvelope(body);
      } catch (error) {
        return send(res, 400, { error: { message: 'Invalid translation envelope.' } });
      }

      const run = (route, signal) =>
        translateEnvelope(
          envelope,
          signal ? route.translator(signal) : route.translateText,
          route.concurrency ?? concurrency,
          route.buildPrompt,
          Boolean(signal)
        );
      const started = performance.now();
      if (lifecycle) {
        const client = new AbortController();
        const disconnect = () => client.abort();
        res.once('close', disconnect);
        try {
          if (res.destroyed) disconnect();
          const { content, usage } = await lifecycle.translate(body.model, run, { client: client.signal, submitted });
          if (!res.destroyed) send(res, 200, chatCompletion(body.model, content, usage));
        } finally {
          res.off('close', disconnect);
        }
        return;
      }
      const route = pickRoute(table, body.model);
      const { content, usage } = await run(route);
      const ms = performance.now() - started;
      const count = envelope.kind === 'batch' ? envelope.segments.length : 1;
      log(
        `${route.id}: ${envelope.kind} ${count} segments: ${ms.toFixed(0)} ms, ` +
          `${usage.completion_tokens} out tok, ${((usage.completion_tokens / ms) * 1000).toFixed(0)} tok/s`
      );
      return send(res, 200, chatCompletion(body.model || route.id, content, usage));
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof LocalMtError) {
        return send(res, error.status, { error: { code: error.code, message: error.message } });
      }
      const timedOut = error?.message === 'Local model timed out.';
      return send(res, timedOut ? 504 : 502, {
        error: {
          ...(lifecycle && { code: timedOut ? 'translation_timeout' : 'translation_failed' }),
          message: timedOut ? 'Local model timed out.' : 'Local translation failed.'
        }
      });
    }
  };
}

/**
 * Starts the bridge. `options.routes` ([{ id, upstream, buildPrompt, concurrency }]) serves several llama-servers;
 * without it, one route is built from `options.model` and `options.upstream`.
 */
export function startServer(options = parseArgs(process.argv.slice(2))) {
  const specs = options.routes?.length
    ? options.routes
    : [{ id: options.model, upstream: options.upstream, concurrency: options.concurrency }];
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) throw new Error('Invalid bridge concurrency.');
  const routes = specs.map((spec) => ({
    id: spec.id,
    buildPrompt: spec.buildPrompt,
    concurrency: spec.concurrency ?? options.concurrency,
    translateText: upstreamTranslator({ upstream: spec.upstream, apiKey: spec.apiKey, timeout: options.timeout })
  }));
  const handler = createHandler({
    routes,
    checkHealth: async () =>
      (await Promise.all(specs.map((spec) => upstreamReady(spec.upstream, fetch, 1500, spec.apiKey)))).every(Boolean),
    concurrency: options.concurrency,
    log: (line) => console.log(`[local-mt] ${line}`)
  });
  return listenBridge(handler, options.port, () => {
    const list = specs.map((spec) => `"${spec.id}" → ${spec.upstream}`).join(', ');
    console.log(`[local-mt] bridge on http://127.0.0.1:${options.port}/v1: ${list} (default "${specs[0].id}")`);
  });
}

export function listenBridge(handler, port, onListening) {
  const server = http.createServer({ requestTimeout: 35000 }, handler);
  server.listen(port, LOOPBACK_HOST, onListening);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) startServer();
