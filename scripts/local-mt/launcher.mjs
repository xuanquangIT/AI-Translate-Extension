/** Binary selection, Metal detection and llama-server arguments for Local MT. */
import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { LLAMA_DIR } from './paths.mjs';

export const isAppleSilicon = (platform, arch) => platform === 'darwin' && arch === 'arm64';

export function resolveBinary({ explicit, platform, arch, searchPath = process.env.PATH || '' }) {
  const exe = platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const packaged = path.join(LLAMA_DIR, exe);
  const candidates = explicit
    ? [path.resolve(explicit)]
    : isAppleSilicon(platform, arch)
      ? [
          packaged,
          ...searchPath
            .split(path.delimiter)
            .filter(Boolean)
            .map((dir) => path.resolve(dir, exe))
        ]
      : [packaged];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch {}
  }
  throw new Error(
    explicit
      ? 'The selected llama-server is missing or lacks execute permission.'
      : 'No llama-server found. Select an installed executable with --llama-server /absolute/path.'
  );
}

export function selectMetalDevice(binary, requested, run = execFileSync) {
  const options = { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] };
  let devices;
  try {
    if (!/\barm64\b/.test(run('/usr/bin/file', ['-bL', binary], options))) {
      throw new Error('Expected an arm64 executable.');
    }
    devices = run(binary, ['--list-devices'], options);
  } catch {
    throw new Error('Use an arm64 llama-server that supports --list-devices and was built with Metal.');
  }
  const metal = [...devices.matchAll(/^\s*((?:MTL|Metal)\d+)\s*:/gim)].map((match) => match[1]);
  const selected = requested || metal[0];
  if (!metal.includes(selected)) throw new Error('The requested Metal device was not listed by llama-server.');
  return selected;
}

export function llamaArgs(model, { budget, platform, device, embedDevice }) {
  const cuda = platform === 'win32';
  return [
    '-m',
    model.file,
    '-ngl',
    '99',
    '--parallel',
    String(budget.parallel),
    '-c',
    String(budget.ctx),
    '--kv-unified',
    ...(device ? ['--device', device] : []),
    ...(cuda ? ['--load-mode', 'none'] : []),
    '-fa',
    cuda ? 'on' : 'auto',
    '--host',
    '127.0.0.1',
    '--port',
    String(model.port),
    '--no-webui',
    '--cors-origins',
    'http://localhost',
    '--no-cors-credentials',
    '--cache-ram',
    '0',
    ...(model.embedOnGpu && embedDevice !== 'none' ? ['--override-tensor', `token_embd=${embedDevice}`] : []),
    '--jinja'
  ];
}
