/** User-level LaunchAgent for the on-demand Mac model helper. No downloads or sudo. */
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  writeFileSync,
  rmSync,
  mkdtempSync
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { readAgentPlist, writeAgentPlist } from './agent-files.mjs';

const label = 'com.lingoflux.local-mt';
const action = process.argv[2] || 'status';
const assert = (ok, message) => {
  if (!ok) throw new Error(message);
};
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const launchctl = (...args) => execFileSync('/bin/launchctl', args, { encoding: 'utf8' });
const domain = 'gui/' + process.getuid();
const service = domain + '/' + label;
const rootGit = git('rev-parse', '--path-format=absolute', '--git-common-dir');
assert(path.basename(rootGit) === '.git', 'Expected a non-bare LingoFlux Git repository.');
const root = path.dirname(rootGit);
const checkout = git('rev-parse', '--show-toplevel');
const runtime = path.join(root, '.local-mt');
const agentDir = path.join(runtime, 'agent');
const releases = path.join(agentDir, 'releases');
const installDir = path.join(homedir(), 'Library', 'LaunchAgents');
const installed = path.join(installDir, label + '.plist');
const sip = path.join(runtime, 'macos-b12631', 'llama-b12631', 'llama-server');
const models = path.join(runtime, 'models');
const policy = path.join(runtime, 'macos-policy.json');
const node = process.execPath;
const xml = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const job = () => {
  try {
    return launchctl('print', service);
  } catch {
    return '';
  }
};
const validOwned = (s) =>
  s.includes('<string>' + label + '</string>') && s.includes(xml(path.join(releases, ''))) && s.includes(xml(sip));
function readOwned() {
  const prior = readAgentPlist(installed);
  if (prior !== null) assert(validOwned(prior), 'Existing LaunchAgent is not managed by this project.');
  return prior;
}
function prepare() {
  assert(process.platform === 'darwin' && process.arch === 'arm64', 'Apple Silicon macOS only.');
  assert(!git('status', '--porcelain', '--untracked-files=all'), 'Commit or stash changes before preparing helper.');
  const sha = git('rev-parse', 'HEAD');
  assert(/^[0-9a-f]{40}$/.test(sha), 'Unexpected commit ID.');
  assert(statSync(models).isDirectory(), 'Local model directory is missing.');
  accessSync(sip, constants.X_OK);
  mkdirSync(releases, { recursive: true });
  const release = path.join(releases, sha);
  if (!existsSync(release)) {
    const stage = mkdtempSync(path.join(releases, '.stage-'));
    try {
      mkdirSync(path.join(stage, 'scripts'), { recursive: true });
      mkdirSync(path.join(stage, 'src', 'shared'), { recursive: true });
      cpSync(path.join(checkout, 'scripts', 'local-mt'), path.join(stage, 'scripts', 'local-mt'), { recursive: true });
      cpSync(path.join(checkout, 'src', 'shared'), path.join(stage, 'src', 'shared'), { recursive: true });
      writeFileSync(path.join(stage, 'package.json'), '{"type":"module","private":true}\n');
      renameSync(stage, release);
    } finally {
      if (existsSync(stage)) rmSync(stage, { recursive: true });
    }
  }
  const entry = path.join(release, 'scripts', 'local-mt', 'start-macos.mjs');
  assert(existsSync(entry), 'Incomplete immutable helper release.');
  const logs = path.join(agentDir, 'logs');
  mkdirSync(logs, { recursive: true });
  const args = [node, entry, '--llama-server', sip, '--models-dir', models, '--policy-file', policy];
  const plist =
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n' +
    '<key>Label</key><string>' +
    label +
    '</string>\n<key>ProgramArguments</key><array>\n' +
    args.map((a) => '<string>' + xml(a) + '</string>').join('\n') +
    '\n</array>\n<key>WorkingDirectory</key><string>' +
    xml(release) +
    '</string>\n<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n<key>ThrottleInterval</key><integer>30</integer>\n' +
    '<key>StandardOutPath</key><string>' +
    xml(path.join(logs, 'stdout.log')) +
    '</string>\n<key>StandardErrorPath</key><string>' +
    xml(path.join(logs, 'stderr.log')) +
    '</string>\n</dict></plist>\n';
  const prepared = path.join(agentDir, label + '.plist');
  writeAgentPlist(prepared, plist);
  execFileSync('/usr/bin/plutil', ['-lint', prepared], { stdio: 'inherit' });
  return { prepared, release, plist };
}
async function portInUse() {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port: 37813 });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.setTimeout(300, () => {
      socket.destroy();
      resolve(true);
    });
  });
}
function labelStatus() {
  const j = job();
  console.log(
    j
      ? [j.match(/\bstate = [^\n]+/)?.[0], j.match(/\bpid = \d+/)?.[0], j.match(/\blast exit code = [^\n]+/)?.[0]]
          .filter(Boolean)
          .join('; ')
      : 'Not registered'
  );
}
if (action === 'prepare') {
  const r = prepare();
  console.log('Prepared without registering:', r.release, r.prepared);
} else if (action === 'install') {
  const prior = readOwned();
  const r = prepare();
  const wasRunning = Boolean(job());
  mkdirSync(installDir, { recursive: true });
  if (wasRunning) {
    assert(prior, 'Unexpected unmanaged running service.');
    launchctl('bootout', service);
  } else assert(!(await portInUse()), 'Port 37813 is already in use. Stop the existing helper first.');
  let replaced = false;
  try {
    for (let i = 0; i < 15 && (await portInUse()); i++) await delay(200);
    assert(!(await portInUse()), 'Port 37813 did not become free.');
    assert(readAgentPlist(installed) === prior, 'LaunchAgent changed before installation; leaving it untouched.');
    writeAgentPlist(installed, r.plist);
    replaced = true;
    launchctl('bootstrap', domain, installed);
    labelStatus();
  } catch (error) {
    if (replaced) {
      // Restore only the candidate this invocation installed. Never write through a symlink.
      assert(readAgentPlist(installed) === r.plist, 'LaunchAgent changed during installation; leaving it untouched.');
      if (prior !== null) writeAgentPlist(installed, prior);
      else rmSync(installed, { force: true });
    }
    if (wasRunning && readAgentPlist(installed) === prior) launchctl('bootstrap', domain, installed);
    throw error;
  }
} else if (action === 'status') labelStatus();
else if (action === 'stop' || action === 'remove') {
  const prior = readOwned();
  if (job()) {
    assert(prior !== null, 'Unexpected unmanaged running service.');
    launchctl('bootout', service);
  }
  if (action === 'remove' && prior !== null) {
    assert(readAgentPlist(installed) === prior, 'LaunchAgent changed before removal; leaving it untouched.');
    rmSync(installed, { force: true });
  }
  console.log('Stopped; local models, policy and releases retained.');
} else throw new Error('Usage: node scripts/local-mt/agent-macos.mjs prepare|install|status|stop|remove');
