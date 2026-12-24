/** Read an existing user-owned plist without following symlinks; publish new bytes atomically. */
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';

export function readAgentPlist(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()))
      throw new Error('Expected a regular user-owned LaunchAgent plist.');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/** Unique private staging directory on the same filesystem; rename replaces the leaf, never follows it. */
export function writeAgentPlist(file, contents) {
  const staging = mkdtempSync(path.join(path.dirname(file), '.lingoflux-plist-'));
  const temporary = path.join(staging, 'agent.plist');
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
