/**
 * Starts one llama-server per selected local model (GPU, continuous batching) and the LingoFlux bridge in front.
 *
 * Usage: node scripts/local-mt/start.mjs [--models gemma|index|all|gemma,index] [--quant Q4_K_M] [--parallel 32]
 *        [--ctx 32768] [--port 37813] [--llama-port 37814] [--llama-server <path>] [--embed-device CUDA0|none] [--models-dir <dir>] [--device <id>]
 * --models defaults to the saved selection (.local-mt/config.json, written by the tray), else gemma.
 * Model N listens on --llama-port + its offset (Gemma 37814, Index-Translate 37815); the bridge routes by model id.
 * --parallel and --ctx are the totals for the GPU; with two models each gets half (--kv-unified per server).
 * All layers are offloaded (-ngl 99). --embed-device moves Gemma 4's input embedding tables (about 1.7 GB) from
 * host RAM to the GPU; the default on Apple Silicon is "none". --quant applies to Gemma only.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { isAppleSilicon, llamaArgs, resolveBinary, selectMetalDevice } from './launcher.mjs';
import { parseModelSelection, perModelBudget, readSelection, resolveModel } from './models.mjs';
import { BRIDGE_PORT, LLAMA_PORT, MODELS_DIR } from './paths.mjs';
import { startServer, upstreamReady } from './server.mjs';

const args = process.argv.slice(2);
function arg(flag, fallback) {
  const index = args.indexOf(flag);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}.`);
  return value;
}

function integer(flag, fallback, min, max) {
  const value = Number(arg(flag, fallback));
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${flag}.`);
  return value;
}

const children = [];
const abort = new AbortController();
let bridge;
let failure = false;
let shutdown;

function stop(code = 0) {
  if (shutdown) return shutdown;
  failure = Boolean(code);
  abort.abort();
  shutdown = (async () => {
    bridge?.close();
    bridge?.closeAllConnections();
    const exits = children.map((child) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      const exit = once(child, 'exit').catch(() => {});
      child.kill();
      return exit;
    });
    const force = setTimeout(() => {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }, 3000);
    await Promise.all(exits);
    clearTimeout(force);
    process.exitCode = failure ? 1 : 0;
  })();
  return shutdown;
}

async function launch() {
  const { platform, arch } = process;
  const mac = isAppleSilicon(platform, arch);
  const port = integer('--port', BRIDGE_PORT, 1, 65535);
  const llamaPort = integer('--llama-port', LLAMA_PORT, 1, 65534);
  const selected = parseModelSelection(arg('--models', readSelection()));
  const modelsDir = path.resolve(arg('--models-dir', MODELS_DIR));
  const models = selected.map((model) => resolveModel(model, { quant: arg('--quant', ''), llamaPort, modelsDir }));
  if (models.some((model) => model.port === port)) throw new Error('The bridge and model ports must differ.');
  const budget = perModelBudget(
    {
      parallel: integer('--parallel', mac ? 8 : 32, 1, 256),
      ctx: integer('--ctx', mac ? 16384 : 32768, 4096, 1048576)
    },
    selected.length
  );
  const binary = resolveBinary({ explicit: arg('--llama-server', ''), platform, arch });
  const missing = models.filter((model) => !existsSync(model.file));
  if (missing.length)
    throw new Error(
      `Missing GGUF files: ${missing.map((model) => model.file).join(', ')}. Specify --models-dir or supply the catalog files before starting.`
    );
  const device = mac ? selectMetalDevice(binary, arg('--device', '')) : arg('--device', '');
  const embedDevice = arg('--embed-device', platform === 'win32' ? 'CUDA0' : 'none');
  console.log(
    `[local-mt] ${models.map((model) => model.id).join(', ')} on ${device || platform}; ${budget.parallel} slots and ${budget.ctx} context per model`
  );

  // Launch only the explicitly selected local model and backend settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^LLAMA_/i.test(name)));
  const routes = [];
  process.on('SIGINT', () => stop());
  process.on('SIGTERM', () => stop());
  for (const model of models) {
    const apiKey = randomBytes(32).toString('hex');
    routes.push({ id: model.id, upstream: `http://127.0.0.1:${model.port}`, buildPrompt: model.buildPrompt, apiKey });
    const child = spawn(binary, llamaArgs(model, { budget, platform, device, embedDevice }), {
      env: { ...env, LLAMA_API_KEY: apiKey },
      stdio: 'ignore'
    });
    children.push(child);
    child.on('error', () => {
      console.error('[local-mt] Could not launch llama-server.');
      stop(1);
    });
    child.on('exit', (code) => {
      if (abort.signal.aborted) return;
      console.error(`[local-mt] llama-server for ${model.label} exited (${code}).`);
      stop(1);
    });
  }

  const deadline = Date.now() + 180000;
  for (const route of routes) {
    while (!abort.signal.aborted && !(await upstreamReady(route.upstream, fetch, 1500, route.apiKey))) {
      if (Date.now() >= deadline)
        throw new Error('llama-server did not pass authenticated readiness within 180 seconds.');
      await delay(500, undefined, { signal: abort.signal });
    }
  }
  if (abort.signal.aborted) return;
  bridge = startServer({ port, concurrency: budget.parallel, routes });
  bridge.on('error', () => {
    console.error('[local-mt] Bridge could not listen. Check whether the port is already in use.');
    stop(1);
  });
}

try {
  await launch();
} catch (error) {
  if (!abort.signal.aborted) {
    console.error(`[local-mt] ${error.message}`);
    await stop(1);
  }
}
