import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isAppleSilicon, llamaArgs, resolveBinary, selectMetalDevice } from '../../scripts/local-mt/launcher.mjs';

test('Apple Silicon resolves a selected executable or an installed launcher from PATH', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lf-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'llama-server');
  writeFileSync(binary, 'mock');
  chmodSync(binary, 0o700);
  const platform = { platform: 'darwin', arch: 'arm64', searchPath: dir };
  assert.equal(resolveBinary({ ...platform, explicit: binary }), binary);
  // When a project-local installation exists it wins. A PATH entry is sufficient in a clean worktree.
  assert.match(resolveBinary(platform), /llama-server$/);
  assert.throws(() => resolveBinary({ ...platform, explicit: binary + '.missing' }), /execute permission/);
  assert.equal(isAppleSilicon('darwin', 'x64'), false);
});

test('Metal selection uses the advertised device and rejects other backends or Intel-only binaries', () => {
  const binary = '/mock/llama-server';
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, args[0]]);
    return cmd === binary ? 'Available devices:\n  MTL0: Apple M2 Pro\n' : 'Mach-O executable arm64';
  };
  assert.equal(selectMetalDevice(binary, '', run), 'MTL0');
  assert.deepEqual(calls, [
    ['/usr/bin/file', '-bL'],
    [binary, '--list-devices']
  ]);
  assert.throws(() => selectMetalDevice(binary, 'CUDA0', run), /not listed/);
  assert.throws(() => selectMetalDevice(binary, '', () => 'Mach-O executable x86_64'), /arm64/);
  assert.throws(() => selectMetalDevice(binary, '', (cmd) => (cmd === binary ? '  CPU: CPU' : 'arm64')), /not listed/);
});

test('Metal and Windows CUDA share loopback and batching flags with platform-specific memory options', () => {
  const model = { file: 'model.gguf', port: 37814, embedOnGpu: true };
  const budget = { parallel: 8, ctx: 16384 };
  const args = llamaArgs(model, { budget, platform: 'darwin', device: 'MTL0', embedDevice: 'none' });
  assert.equal(args[args.indexOf('--device') + 1], 'MTL0');
  assert.equal(args[args.indexOf('--host') + 1], '127.0.0.1');
  assert.equal(args[args.indexOf('--parallel') + 1], '8');
  assert.equal(args[args.indexOf('-c') + 1], '16384');
  assert.equal(args[args.indexOf('-fa') + 1], 'auto');
  assert.ok(!args.includes('--load-mode') && !args.includes('--override-tensor'));
  const win = llamaArgs(model, { budget, platform: 'win32', embedDevice: 'CUDA0' });
  assert.equal(win[win.indexOf('--load-mode') + 1], 'none');
  assert.equal(win[win.indexOf('--override-tensor') + 1], 'token_embd=CUDA0');
});
