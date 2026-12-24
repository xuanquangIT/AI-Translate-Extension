/**
 * Publish local unpacked builds outside the branch worktree; safely retire a
 * merged repo-owned worktree. No network, push, branch deletion or force.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const action = args[0];
const name = option('--name', 'safari-macos');
assert(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name), 'Invalid worktree name.');
const gitDir = git(process.cwd(), 'rev-parse', '--path-format=absolute', '--git-common-dir');
assert(path.basename(gitDir) === '.git', 'Expected a non-bare primary checkout.');
const root = path.dirname(gitDir);
const branch = option('--branch', 'feat/' + name);
const worktree = path.join(root, '.worktrees', name);
const output = path.join(root, '.builds', name);
const targets = ['dist', 'dist-safari', 'dist-safari-local', 'dist-safari-interactive'];
const entries = git(root, 'worktree', 'list', '--porcelain').split('\n\n');
const entry = entries.find((item) => item.split('\n')[0] === 'worktree ' + worktree);
assert(
  entry?.split('\n').includes('branch refs/heads/' + branch),
  'Expected branch in registered worktree: ' + worktree
);
assert(!lstatSync(path.join(root, '.worktrees')).isSymbolicLink(), 'Refusing symlink worktree parent.');
assert(!lstatSync(worktree).isSymbolicLink(), 'Refusing symlink worktree.');
const head = git(worktree, 'rev-parse', 'HEAD');
const status = git(worktree, 'status', '--porcelain', '--untracked-files=all');
assert(!status, 'Worktree has changes or untracked files; commit or save them first.');

if (action === 'build') {
  const outputParent = path.dirname(output);
  mkdirSync(outputParent, { recursive: true });
  assert(!lstatSync(outputParent).isSymbolicLink(), 'Refusing symlink build parent.');
  if (existsSync(output)) assert(!lstatSync(output).isSymbolicLink(), 'Refusing symlink build output.');
  const stage = mkdtempSync(path.join(outputParent, '.' + name + '-stage-'));
  try {
    const flags = [
      [],
      ['--safari'],
      ['--safari-local', '--site=http://127.0.0.1', '--provider=http://127.0.0.1'],
      ['--safari-interactive']
    ];
    for (const [i, target] of targets.entries()) {
      execFileSync(process.execPath, ['scripts/build.mjs', ...flags[i]], { cwd: worktree, stdio: 'inherit' });
      assert(existsSync(path.join(worktree, target, 'manifest.json')), 'Missing manifest: ' + target);
      cpSync(path.join(worktree, target), path.join(stage, target), { recursive: true, errorOnExist: true });
    }
    writeFileSync(
      path.join(stage, 'build.json'),
      JSON.stringify({ branch, commit: head, targets, createdAt: new Date().toISOString() }, null, 2) + '\n'
    );
    // Keep the last build until all new artifacts exist; restore on rename failure.
    const backup = output + '.previous-' + Date.now();
    assert(!existsSync(backup), 'Backup path already exists: ' + backup);
    if (existsSync(output)) renameSync(output, backup);
    try {
      renameSync(stage, output);
    } catch (error) {
      if (existsSync(backup)) renameSync(backup, output);
      throw error;
    }
    console.log('Local builds: ' + output);
    if (existsSync(backup))
      console.log('Previous build retained: ' + backup + ' (remove only after validating reload).');
  } finally {
    if (existsSync(stage)) rmSync(stage, { recursive: true });
  }
} else if (action === 'cleanup') {
  const into = option('--into', 'main');
  assert(into !== branch, 'Merge target must differ from the branch.');
  git(root, 'show-ref', '--verify', 'refs/heads/' + into);
  try {
    git(root, 'merge-base', '--is-ancestor', head, 'refs/heads/' + into);
  } catch {
    throw new Error('Branch is not ancestor-merged into ' + into + '; no cleanup.');
  }
  // Never remove arbitrary ignored files: only known regenerable build/dependency directories.
  const ignored = git(worktree, 'status', '--porcelain', '--ignored').split('\n').filter(Boolean);
  const allowed = new Set(['node_modules/', ...targets.map((target) => target + '/')]);
  assert(
    ignored.every((line) => line.startsWith('!! ') && allowed.has(line.slice(3))),
    'Unexpected ignored data; preserve it manually before cleanup.'
  );
  console.log('Merged, clean worktree eligible: ' + worktree);
  console.log('Stable builds and shared runtime retained; branch ref retained for rollback.');
  if (args.includes('--apply')) {
    const here = path.resolve(process.cwd());
    assert(here !== worktree && !here.startsWith(worktree + path.sep), 'Run cleanup from outside the target worktree.');
    execFileSync('git', ['worktree', 'remove', worktree], { cwd: root, stdio: 'inherit' });
    console.log('Worktree removed.');
  } else {
    console.log('Dry run; pass --apply to remove a verified merged worktree.');
  }
} else {
  throw new Error(
    'Usage: node scripts/worktree-artifacts.mjs build|cleanup [--name safari-macos] [--branch feat/safari-macos] [--into main] [--apply]'
  );
}
