export const SAFARI_INTERACTIVE_NAME = 'LingoFlux Interactive';

export function safariHost(url, { provider = false } = {}) {
  const value = String(url || '').trim();
  const parsed = new URL(value);
  if (
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1')) ||
    (parsed.port && parsed.hostname !== '127.0.0.1') ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    value.includes('?') ||
    value.includes('#') ||
    (!provider && parsed.pathname !== '/')
  )
    throw new Error('Use an HTTPS hostname with its default port, or HTTP 127.0.0.1 for a local service.');
  return { origin: parsed.origin, pattern: parsed.protocol + '//' + parsed.hostname + '/*' };
}
