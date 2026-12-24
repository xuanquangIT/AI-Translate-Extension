import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readAgentPlist, writeAgentPlist } from '../../scripts/local-mt/agent-files.mjs';

test('LaunchAgent plist snapshots and replacement are atomic, private and leave no staging files', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lingoflux-plist-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent.plist');
  assert.equal(readAgentPlist(file), null);
  writeAgentPlist(file, 'first');
  assert.equal(readAgentPlist(file), 'first');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  writeAgentPlist(file, 'second');
  assert.equal(readAgentPlist(file), 'second');
  assert.deepEqual(readdirSync(dir), ['agent.plist']);
  assert.throws(() => readAgentPlist(dir), /regular/);
});

test(
  'LaunchAgent plist read refuses symlinks and replacement never writes through them',
  { skip: process.platform === 'win32' },
  (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lingoflux-plist-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = path.join(dir, 'unrelated');
    const link = path.join(dir, 'agent.plist');
    writeFileSync(target, 'private');
    symlinkSync(target, link);
    assert.throws(() => readAgentPlist(link));
    writeAgentPlist(link, 'replacement');
    assert.equal(readAgentPlist(link), 'replacement');
    assert.equal(readFileSync(target, 'utf8'), 'private');
  }
);

test(
  'LaunchAgent plist reader rejects an unexpected FIFO without blocking',
  { skip: process.platform === 'win32' },
  (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lingoflux-plist-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const fifo = path.join(dir, 'agent.plist');
    execFileSync('mkfifo', [fifo]);
    assert.throws(() => readAgentPlist(fifo), /regular/);
  }
);
