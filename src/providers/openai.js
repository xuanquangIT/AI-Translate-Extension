import { isLocalMt } from '../shared/local-mt.js';
/** OpenAI-compatible adapter: `{base}/models`, `{base}/chat/completions`, Bearer auth. */

import { buildEndpoint, fetchJson } from './http.js';

export function headers(apiKey) {
  return { 'Content-Type': 'application/json', ...(apiKey && { Authorization: `Bearer ${apiKey}` }) };
}

function extractText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) return content.trim();
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .join('\n')
      .trim();
    if (text) return text;
  }
  throw new Error('OpenAI-compatible provider returned an empty response.');
}

const localErrors = new Map([
  ['model_unloaded', 'Local model released. Start a new translation.'],
  ['safari_inactive', 'Open Safari before using the local model.'],
  ['unknown_model', 'Refresh the Local MT provider and choose an installed model.'],
  ['model_file_missing', 'The selected local model file is missing or unreadable.'],
  ['model_start_timeout', 'The local model took too long to load.'],
  ['translation_timeout', 'The local translation timed out.'],
  ['model_unavailable', 'The local model process stopped. Try a new translation.'],
  ['translation_failed', 'The local model could not complete the translation.']
]);

async function localError(response) {
  const body = await response.json().catch(() => null);
  const code = body?.error?.code;
  const message = localErrors.get(code);
  if (message)
    return Object.assign(new Error(message), {
      localMtStopped: code === 'model_unloaded' || code === 'safari_inactive'
    });
}

export async function completeChat({ provider, model, system, user, maxTokens, timeoutMs, label }) {
  const data = await fetchJson(
    buildEndpoint(provider.baseUrl, '/chat/completions'),
    {
      method: 'POST',
      headers: headers(provider.apiKey),
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        temperature: 0,
        max_tokens: maxTokens
      })
    },
    timeoutMs,
    label,
    isLocalMt(provider) ? localError : undefined
  );
  return extractText(data);
}
