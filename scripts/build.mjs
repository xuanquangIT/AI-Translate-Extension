/**
 * Builds the unpacked extension into dist/ (a verbatim copy of src/) and, with
 * --zip, a release archive lingoflux-v<version>.zip at the repository root.
 * --safari builds an unpacked localhost preview in dist-safari/.
 * --safari-interactive --zip builds a distinct unsigned Safari preview resources archive.
 * src/ needs no compilation: it is plain MV3 JavaScript.
 */

import { cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  readInteractiveSafariManifest,
  readLocalSafariManifest,
  readSafariManifest,
  root,
  srcDir
} from './lib/source-files.mjs';

const local = process.argv.includes('--safari-local');
const interactive = process.argv.includes('--safari-interactive');
const safari = local || interactive || process.argv.includes('--safari');
const distDir = path.join(
  root,
  interactive ? 'dist-safari-interactive' : local ? 'dist-safari-local' : safari ? 'dist-safari' : 'dist'
);

/** Files never shipped in the package. */
const EXCLUDED = [/\.md$/i, /(^|[\\/])\.DS_Store$/, /(^|[\\/])Thumbs\.db$/];

function copySource() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });
  cpSync(srcDir, distDir, {
    recursive: true,
    // Never expose the Chromium host grants while Safari reloads the directory.
    filter: (source) =>
      !(safari && source === path.join(srcDir, 'manifest.json')) && !EXCLUDED.some((pattern) => pattern.test(source))
  });
}

async function createZip() {
  const { ZipArchive } = await import('archiver');
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const zipName = interactive ? `lingoflux-safari-preview-v${version}.zip` : `lingoflux-v${version}.zip`;
  const output = createWriteStream(path.join(root, zipName));
  const archive = new ZipArchive({ zlib: { level: 9 } });

  await new Promise((resolve, reject) => {
    output.on('close', resolve);
    output.on('error', reject);
    archive.on('warning', (error) => (error.code === 'ENOENT' ? console.warn(error.message) : reject(error)));
    archive.on('error', reject);
    archive.pipe(output);
    archive.directory(distDir, false);
    archive.finalize().catch(reject);
  });
  console.log(`Created ${zipName} (${archive.pointer()} bytes)`);
}

async function build() {
  if (!existsSync(path.join(srcDir, 'manifest.json'))) throw new Error('src/manifest.json not found.');
  if (safari && process.argv.includes('--zip') && (!interactive || local))
    throw new Error('Only the interactive Safari preview can be archived for distribution.');
  const origins = (flag) =>
    process.argv.filter((arg) => arg.startsWith(flag + '=')).map((arg) => arg.slice(flag.length + 1));
  const manifest = interactive
    ? readInteractiveSafariManifest()
    : local
      ? readLocalSafariManifest(origins('--site'), origins('--provider'))
      : safari
        ? readSafariManifest()
        : null;
  copySource();
  if (safari) {
    const popup = path.join(distDir, 'pages/popup/popup.html');
    const html = readFileSync(popup, 'utf8');
    writeFileSync(
      popup,
      html.replace(
        '<link rel="stylesheet" href="popup.css" />',
        '<link rel="stylesheet" href="popup.css" />\n    <link rel="stylesheet" href="popup-safari.css" />'
      )
    );
  }
  if (manifest) writeFileSync(path.join(distDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(`Built ${path.relative(root, distDir)}/ from src/`);
  if (process.argv.includes('--zip')) await createZip();
}

build().catch((error) => {
  console.error(`Build failed: ${error.message}`);
  process.exitCode = 1;
});
