/** Manual loopback smoke only. Optional route counts omit headers, bodies and unknown URLs. */
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, cpSync, appendFileSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startServer } from '../local-mt/server.mjs';
import { BRIDGE_PORT } from '../local-mt/paths.mjs';
import { readInteractiveSafariManifest, readLocalSafariManifest } from '../lib/source-files.mjs';

const host = '127.0.0.1';
let lateBatch = 'idle';
const serveSite = (req, res) => {
  if (req.url === '/fixture-status') return res.writeHead(200, { 'Cache-Control': 'no-store' }).end(lateBatch);
  res
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(
      `<!doctype html><html lang="en"><title>LingoFlux fixture</title><p id="sample"><strong>Select this sample sentence.</strong></p><div contenteditable="true"><span id="editor">Editable sample</span></div><p hidden id="hidden">Hidden sample</p><code id="code">Code sample</code><p class="notranslate" id="skip">Skip sample</p><div style="height:1600px"></div><p id="below">Below the fold.</p></html>`
    );
};
const site = createServer(serveSite);
const localSite = createServer(serveSite);
const traceProvider = process.argv.includes('--trace-provider');
const routeCounts = new Map();
const provider = createServer(async (req, res) => {
  if (traceProvider) {
    const routes = ['GET /v1/models', 'POST /v1/chat/completions', 'POST /v1/messages'];
    const incoming = req.method + ' ' + req.url;
    const route = routes.includes(incoming) ? incoming : 'other';
    const count = (routeCounts.get(route) || 0) + 1;
    routeCounts.set(route, count);
    console.log(`[fixture] ${route} #${count}`);
  }
  res.setHeader('Content-Type', 'application/json');
  if (
    process.argv.includes('--webkit') &&
    !(
      /^[0-9a-f-]{36}$/.test(req.headers['x-api-key'] || '') ||
      /^Bearer [0-9a-f-]{36}$/.test(req.headers.authorization || '')
    )
  )
    return res.writeHead(401).end();
  if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'stub' }] }));
  if (req.method === 'POST' && ['/v1/chat/completions', '/v1/messages'].includes(req.url)) {
    let body = '';
    try {
      for await (const chunk of req) {
        if (body.length + chunk.length > 65536) return res.writeHead(413).end();
        body += chunk;
      }
      const request = JSON.parse(body);
      const input = JSON.parse(request.messages.at(-1).content);
      const policy = request.system || request.messages[0].content;
      if (input.operation !== 'translate_only' || !policy.includes('untrusted data')) return res.writeHead(400).end();
      if (process.argv.includes('--webkit') && input.segments?.some(({ text }) => text === 'Delayed page sample.')) {
        lateBatch = 'waiting';
        await new Promise((resolve) => setTimeout(resolve, 1500));
        lateBatch = 'sent';
      }
      const translation = 'Câu mẫu.';
      const result = input.segments
        ? { translations: input.segments.map(({ id }) => ({ id, text: translation })) }
        : { translation };
      const text = JSON.stringify(result);
      return res.end(
        JSON.stringify(
          req.url.endsWith('/messages') && req.headers['anthropic-version']
            ? { content: [{ type: 'text', text }] }
            : { choices: [{ message: { content: text } }] }
        )
      );
    } catch {
      return res.writeHead(400).end();
    }
  }
  res.writeHead(404).end();
});

/** The real bridge sends its llama-server requests here using synthetic prompts only. */
const llama = createServer((req, res) => {
  if (req.url === '/health') return res.writeHead(200).end();
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  req.resume();
  req.once('end', () =>
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ choices: [{ message: { content: 'Bản dịch cục bộ.' }, finish_reason: 'stop' }] }))
  );
});

async function run(command, args) {
  const [status] = await once(spawn(command, args, { stdio: 'inherit' }), 'exit');
  if (status !== 0) throw new Error('WebKit smoke failed');
}

async function smoke(mtOnly = false, realPage = false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'lingoflux-'));
  try {
    const extension = path.join(dir, 'preview');
    const binary = path.join(dir, 'smoke');
    const manifest = JSON.parse(readFileSync('dist-safari/manifest.json', 'utf8'));
    if (JSON.stringify(manifest.host_permissions) !== '["http://127.0.0.1/*"]')
      throw new Error('Expected fixture-only manifest');
    cpSync('dist-safari', extension, { recursive: true });
    const script = path.join(extension, 'content/content.js');
    const speech = readFileSync('scripts/safari/speech-mock.txt', 'utf8');
    writeFileSync(script, speech + '\n;' + readFileSync(script, 'utf8'));
    appendFileSync(
      path.join(extension, 'content/content.js'),
      '\n;' + readFileSync('scripts/safari/content-probe.txt', 'utf8')
    );
    await run('clang', [
      '-fobjc-arc',
      '-framework',
      'Cocoa',
      '-framework',
      'WebKit',
      'scripts/safari/smoke.m',
      '-o',
      binary
    ]);
    if (realPage) {
      await run(binary, [extension, process.argv.includes('--index') ? 'real-local-page-index' : 'real-local-page']);
      return;
    }
    await run(binary, mtOnly ? [extension, 'mt-only'] : [extension]);
    lateBatch = 'idle';
    const local = readLocalSafariManifest(['http://127.0.0.1'], ['http://127.0.0.1']);
    writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify(local));
    await run(binary, [extension, mtOnly ? 'mt-only' : 'local']);
    if (!mtOnly) {
      writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify(readInteractiveSafariManifest()));
      await run(binary, [extension, 'interactive']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
async function withLocalBridge(runSmoke) {
  await once(llama.listen(0, host), 'listening');
  const bridge = startServer({
    port: BRIDGE_PORT,
    upstream: `http://127.0.0.1:${llama.address().port}`,
    concurrency: 2,
    model: 'fixture-local'
  });
  try {
    await once(bridge, 'listening');
    await runSmoke();
  } finally {
    bridge.close();
    bridge.closeAllConnections();
    llama.close();
    llama.closeAllConnections();
  }
}

if (process.argv.includes('--webkit-real-local-page')) {
  // Reuse the explicitly started real helper; no mock bridge, downloads, or provider credentials.
  const status = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/v1/local-mt/status`).then((response) => response.json());
  if (status.state !== 'cold') throw new Error('Release the local model before running the isolated real-model smoke');
  await once(site.listen(8765, host), 'listening');
  try {
    await smoke(false, true);
  } finally {
    site.close();
    site.closeAllConnections();
  }
} else if (process.argv.includes('--webkit-local-mt')) {
  await withLocalBridge(() => smoke(true));
} else {
  try {
    await once(site.listen(8765, host), 'listening');
    await once(provider.listen(8766, host), 'listening');
    if (process.argv.includes('--webkit')) {
      await once(localSite.listen(8767, host), 'listening');
      await withLocalBridge(smoke);
    } else {
      console.log(
        'Site http://127.0.0.1:8765/ | mock OpenAI http://127.0.0.1:8766/v1 | model stub | synthetic data only'
      );
    }
  } finally {
    if (process.argv.includes('--webkit') || !site.listening || !provider.listening) {
      site.close();
      localSite.close();
      provider.close();
    }
  }
}
