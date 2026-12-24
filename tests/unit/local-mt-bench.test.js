import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchBenchJson, rawBenchConfig, rawBenchMetrics } from '../../scripts/local-mt/bench-lib.mjs';

test('raw local MT benchmark is opt-in and requires independent authenticated upstream', () => {
  assert.equal(rawBenchConfig([], 'fixture'), null);
  assert.throws(() => rawBenchConfig(['--raw']), /requires/);
  assert.throws(() => rawBenchConfig(['--raw', '--llama-port', '37814'], ''), /requires/);
  assert.deepEqual(rawBenchConfig(['--raw', '--llama-port', '37999'], 'fixture'), {
    url: 'http://127.0.0.1:37999',
    key: 'fixture'
  });
});

test('benchmark rejects HTTP errors and malformed metrics instead of reporting zero throughput', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('do not expose response body', { status: 401 }));
  await assert.rejects(fetchBenchJson('http://127.0.0.1:37999/v1/models'), /^Error: Benchmark HTTP 401\.$/);
  assert.throws(() => rawBenchMetrics({ error: 'unauthorized' }), /Invalid benchmark/);
  assert.throws(
    () => rawBenchMetrics({ usage: { completion_tokens: 0 }, choices: [{ message: { content: 'sample' } }] }),
    /Invalid benchmark/
  );
  assert.deepEqual(
    rawBenchMetrics({ usage: { completion_tokens: 3 }, choices: [{ message: { content: 'sample' } }] }),
    { out: 3, text: 'sample' }
  );
});
