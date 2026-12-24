/** Benchmark transport and validation; never expose a managed upstream key. */
export function rawBenchConfig(args, key) {
  if (!args.includes('--raw')) return null;
  const index = args.indexOf('--llama-port');
  const port = index >= 0 ? Number(args[index + 1]) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !key?.trim())
    throw new Error('Direct benchmark requires an independent --llama-port and LINGOFLUX_BENCH_API_KEY.');
  return { url: `http://127.0.0.1:${port}`, key };
}

export async function fetchBenchJson(url, options) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(120000)
  });
  if (!response.ok) throw new Error(`Benchmark HTTP ${response.status}.`);
  return response.json();
}

export function rawBenchMetrics(data) {
  const out = data.usage?.completion_tokens;
  const text = data.choices?.[0]?.message?.content;
  if (!Number.isFinite(out) || out <= 0 || typeof text !== 'string' || !text.trim())
    throw new Error('Invalid benchmark completion.');
  return { out, text };
}
