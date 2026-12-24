/** Opt-in on-demand Local MT bridge for Apple Silicon. Never downloads models or binaries. */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DEFAULT_LOCAL_MT_POLICY, validLocalMtPolicy } from '../../src/shared/local-mt.js';
import { promisify } from 'node:util';
import { isAppleSilicon, llamaArgs, resolveBinary, selectMetalDevice } from './launcher.mjs';
import { createLifecycle, LocalMtError, STARTUP_MS } from './lifecycle.mjs';
import { parseModelSelection, resolveModel } from './models.mjs';
import { BRIDGE_PORT, LLAMA_PORT, MODELS_DIR } from './paths.mjs';
import { createHandler, listenBridge, upstreamReady, upstreamTranslator } from './server.mjs';

const runFile = promisify(execFile);

export async function safariIdentity(run = runFile, uid = process.getuid()) {
  try {
    const { stdout } = await run('/usr/bin/pgrep', ['-o', '-x', '-u', String(uid), 'Safari'], { timeout: 1000 });
    return stdout.trim();
  } catch (error) {
    if (error.code === 1) return '';
    throw error;
  }
}

function modelFileAvailable(model) {
  try {
    accessSync(model.file, constants.R_OK);
    return statSync(model.file).isFile();
  } catch {
    return false;
  }
}

export function managedModelLauncher({
  binary,
  budget,
  device,
  embedDevice,
  spawnChild = spawn,
  fetchImpl = fetch,
  startupDeadline = () => AbortSignal.timeout(STARTUP_MS),
  timers = { setTimeout, clearTimeout }
}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^LLAMA_/i.test(name)));
  return (model, cancellation) => {
    const upstream = `http://127.0.0.1:${model.port}`;
    const apiKey = randomBytes(32).toString('hex');
    const child = spawnChild(binary, llamaArgs(model, { budget, platform: 'darwin', device, embedDevice }), {
      env: { ...env, LLAMA_API_KEY: apiKey },
      stdio: 'ignore'
    });
    let force;
    const childExit = new AbortController();
    const isRunning = () => child.pid && child.exitCode === null && child.signalCode === null;
    const terminate = () => {
      if (!isRunning()) return;
      child.kill('SIGTERM');
      force = timers.setTimeout(() => {
        if (isRunning()) child.kill('SIGKILL');
      }, 1000);
    };
    const exited = new Promise((resolve) => {
      // 'error' alone does not confirm process exit. Node emits 'close' even when spawning fails.
      child.on('error', () => {});
      child.once('close', () => {
        timers.clearTimeout(force);
        cancellation.removeEventListener('abort', terminate);
        resolve();
        childExit.abort();
      });
    });
    cancellation.addEventListener('abort', terminate, { once: true });

    const ready = (async () => {
      const deadline = startupDeadline();
      const signal = AbortSignal.any([cancellation, childExit.signal, deadline]);
      try {
        signal.throwIfAborted();
        while (!(await upstreamReady(upstream, fetchImpl, 1500, apiKey, signal))) {
          await delay(250, undefined, { signal });
        }
        signal.throwIfAborted();
      } catch (error) {
        if (deadline.aborted) {
          throw new LocalMtError(504, 'model_start_timeout', 'Local model did not become ready within 22 seconds.');
        }
        throw error;
      }
      return {
        buildPrompt: model.buildPrompt,
        translator: (request) => upstreamTranslator({ upstream, apiKey, fetchImpl, cancellation: request })
      };
    })();
    return { exited, ready };
  };
}

export function policyFile(file) {
  let initialPolicy = DEFAULT_LOCAL_MT_POLICY;
  try {
    const policy = JSON.parse(readFileSync(file, 'utf8'));
    if (validLocalMtPolicy(policy)) initialPolicy = policy;
  } catch {}
  return {
    initialPolicy,
    savePolicy(policy) {
      const temporary = file + '.' + randomBytes(12).toString('hex') + '.tmp';
      writeFileSync(temporary, JSON.stringify(policy) + '\n', { flag: 'wx', mode: 0o600 });
      try {
        renameSync(temporary, file);
      } finally {
        try {
          unlinkSync(temporary);
        } catch {}
      }
    }
  };
}

export function createMacHelper({
  models,
  budget,
  watchSafari = safariIdentity,
  isAvailable = modelFileAvailable,
  startModel,
  timers,
  now,
  policyPath,
  ...launcher
}) {
  const lifecycle = createLifecycle({
    models,
    isAvailable,
    watchSafari,
    startModel: startModel ?? managedModelLauncher({ budget, timers, ...launcher }),
    timers,
    now,
    ...(policyPath && policyFile(policyPath))
  });
  return {
    lifecycle,
    handler: createHandler({ lifecycle, concurrency: budget.parallel })
  };
}

function macOptions(args) {
  if (!isAppleSilicon(process.platform, process.arch)) throw new Error('On-demand Local MT requires Apple Silicon.');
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

  const port = integer('--port', BRIDGE_PORT, 1, 65535);
  const llamaPort = integer('--llama-port', LLAMA_PORT, 1, 65534);
  const modelsDir = path.resolve(arg('--models-dir', MODELS_DIR));
  const quant = arg('--quant', '');
  const models = parseModelSelection(arg('--models', 'all')).map((model) =>
    resolveModel(model, { quant, llamaPort, modelsDir })
  );
  if (models.some((model) => model.port === port)) throw new Error('The bridge and model ports must differ.');
  const binary = resolveBinary({
    explicit: arg('--llama-server', ''),
    platform: process.platform,
    arch: process.arch
  });
  return {
    port,
    policyPath: path.resolve(arg('--policy-file', path.join(MODELS_DIR, '..', 'macos-policy.json'))),
    models,
    binary,
    device: selectMetalDevice(binary, arg('--device', '')),
    embedDevice: arg('--embed-device', 'none'),
    budget: {
      parallel: integer('--parallel', 8, 1, 256),
      ctx: integer('--ctx', 16384, 4096, 1048576)
    },
    ...(args.includes('--no-safari-watch') && { watchSafari: null })
  };
}

async function main() {
  const options = macOptions(process.argv.slice(2));
  const { handler, lifecycle } = createMacHelper(options);
  let shutdown = false;
  const bridge = listenBridge(handler, options.port, () => {
    console.log(`[local-mt] on-demand bridge on http://127.0.0.1:${options.port}/v1`);
  });
  async function stop(exitCode) {
    if (shutdown) return;
    shutdown = true;
    bridge.close();
    bridge.closeAllConnections();
    try {
      await lifecycle.close();
    } catch {
      console.error('[local-mt] Could not confirm model shutdown.');
      exitCode = 1;
    }
    process.exitCode = exitCode;
  }
  process.on('SIGINT', () => stop(0));
  process.on('SIGTERM', () => stop(0));
  bridge.on('error', () => {
    console.error('[local-mt] Bridge could not listen. Check whether its loopback port is in use.');
    stop(1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(`[local-mt] ${error.message}`);
    process.exitCode = 1;
  }
}
