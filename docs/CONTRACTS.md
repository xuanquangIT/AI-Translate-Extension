# Runtime Contracts: Messages, Storage, and Providers

This describes the current contract, not a proposal. Update it in the same change that adds a message, storage key, or provider capability. `tests/contract/` fails when a registered message type or a `DEFAULTS` key is missing from this file.

Source of truth in code: message types in `src/shared/messages.js`, handlers in `src/background/router.js`, defaults and limits in `src/shared/config.js`, migrations in `src/storage/migrations.js`.

## Manifest targets

Chromium ships `src/manifest.json` unchanged. The unpacked Safari preview keeps the same MV3 module worker, popup, options, locale, icons, classic script and API permissions. It omits `minimum_chrome_version` and the unused public icon mapping. Host permissions and automatic content matches cover only `http://127.0.0.1/*` (all ports). The retained `activeTab` grant and programmatic injection mean this is not a network sandbox. Use only synthetic data.
The Safari local target removes `activeTab` and derives specific `content_scripts.matches` and `host_permissions` from
separate build-time lists. The worker requires a listed site and current permission for content dispatch or reinjection.
It requires a listed provider host and current permission before fetch. External providers require HTTPS and the default
port. Browser match patterns omit ports. HTTP IPv4 loopback is supported for fixtures.
The interactive Safari target declares optional HTTPS and IPv4 loopback host patterns. It has neither static scripts
nor required hosts. Each request from Options uses one exact scheme and hostname. The worker checks current browser
permission and the dynamic registration for the exact site origin, including a loopback port if present. Provider
requests use the saved endpoint and also require the browser grant. Provider grants alone do not register scripts.

## Runtime message API

### Caller and credential boundaries

The browser supplies the extension id, URL, frame and origin. Only top-level packaged popup and Options pages may call privileged handlers.
Content requires an own-extension top-frame tab on an eligible URL. It may request only `GET_CONTENT_SETTINGS`,
`TRANSLATE_TEXT` (text only) and `TRANSLATE_PAGE` (segments only after page start). Other fields are discarded.
`GET_SETTINGS`, `GET_PROVIDERS` and `SAVE_PROVIDER` return `hasApiKey` instead of the key. Options sends a new key only on entry.
Omitting it preserves the existing key for the same API type and endpoint.

### Messages sent to background

| Type                                                                                   | Main payload                                           | Successful response                                                                         | Callers                          |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------------------- |
| `CONTROL_LOCAL_MT`                                                                     | `{ action: "status" \| "save" \| "release", policy? }` | `{ state, model, policy? }`. Requires a configured and permitted Safari Local MT provider.  | popup, options                   |
| `GET_SETTINGS`                                                                         | —                                                      | `{ settings }`                                                                              | popup, options                   |
| `GET_CONTENT_SETTINGS`                                                                 | —                                                      | `{ settings: { enableSelection, translationDisplayMode, ttsVoice, ttsRate } }` (no secrets) | content                          |
| `CHANGE_SAFARI_SITE`                                                                   | `{ url, remove? }` with an origin only                 | —                                                                                           | Options in the interactive build |
| `SAVE_SETTINGS`                                                                        | session patch                                          | —                                                                                           | popup, options                   |
| `SAVE_DEFAULT_SETTINGS`                                                                | persistent default patch, including `systemPrompt`     | —                                                                                           | popup, options                   |
| `GET_PROVIDERS`                                                                        | —                                                      | `{ providers }`                                                                             | popup, options                   |
| `SAVE_PROVIDER`                                                                        | provider profile, optional `enabledModels`             | `{ provider }`                                                                              | options                          |
| `REMOVE_PROVIDER`                                                                      | `{ id }`                                               | —                                                                                           | options                          |
| `GET_AVAILABLE_MODELS`                                                                 | optional force flag                                    | `{ models, errors, providers, favoriteModels }`                                             | popup, options                   |
| `REFRESH_PROVIDER_MODELS`                                                              | optional `{ providerId }`                              | refreshed model catalog                                                                     | popup, options                   |
| `GET_PROVIDER_MODEL_OPTIONS`                                                           | `{ providerId, force? }`                               | `{ models, enabledModels, error? }` (see below)                                             | options                          |
| `TOGGLE_FAVORITE_MODEL`                                                                | model/provider to toggle                               | `{ favoriteModels, isFavorite }`                                                            | popup, options                   |
| `ADD_INSTRUCTION` / `UPDATE_INSTRUCTION` / `REMOVE_INSTRUCTION` / `TOGGLE_INSTRUCTION` | instruction data or `id`                               | —                                                                                           | popup, options                   |
| `GET_INSTRUCTIONS`                                                                     | —                                                      | `{ instructions }`                                                                          | popup, options                   |
| `TRANSLATE_TEXT`                                                                       | text plus optional model/languages/cache flag          | `{ translation }`                                                                           | popup, content                   |
| `TRANSLATE_SELECTION_IN_TAB`                                                           | translation options + `tabId`                          | `{ translation }` after page insertion                                                      | popup                            |
| `TRANSLATE_PAGE_IN_TAB`                                                                | translation options + `tabId`                          | `{ started, pending }` once the tab session starts                                          | popup                            |
| `RESTORE_PAGE_IN_TAB`                                                                  | `{ tabId }`                                            | `{ restored }` (text nodes put back)                                                        | popup                            |
| `TRANSLATE_PAGE`                                                                       | `{ segments, fromLang, toLang, model, modelProvider }` | `{ translations, failedIds, retryAfterMs? }`                                                | content                          |
| `GET_HISTORY` / `CLEAR_HISTORY`                                                        | —                                                      | `{ history }` or —                                                                          | popup                            |

**Model selection.** `SAVE_PROVIDER` accepts `enabledModels: string[]`, the discovered model ids the user selected. Omitted on an edit = keep the stored selection; a new provider without it starts with `[]`. Deselecting a model drops its favorite and, if it was the default or session model, re-selects another selectable model. `GET_AVAILABLE_MODELS` returns only selectable models: manual models plus selected discovered models (all discovered models for legacy profiles without `enabledModels`). `GET_PROVIDER_MODEL_OPTIONS` returns, for one provider, `models: { id, name }[]` = every manual and discovered model, unfiltered by selection (manual first), `enabledModels: string[] | null` (`null` = legacy, all shown), and `error` (string) when discovery failed; manual models are still listed then. Unknown provider → `{ ok: false, error: 'Provider not found.' }`. It never returns API keys or base URLs.

Every response is wrapped in top-level `ok`. The service worker owns tab-scoped translation jobs so they can finish after a popup loses focus or closes.

### Messages sent to content script

| Type                     | Payload                        | Response / effect                                               |
| ------------------------ | ------------------------------ | --------------------------------------------------------------- |
| `GET_SELECTION`          | —                              | Sanitized `{ text, selectionId }` snapshot                      |
| `INSERT_TRANSLATION`     | `{ translation, selectionId }` | Inserts at the snapshot range using current display mode        |
| `SET_SELECTION_ENABLED`  | `{ enabled }`                  | Enables/disables floating selection UI                          |
| `SET_READ_ALOUD`         | `{ ttsVoice, ttsRate }`        | Updates cached speech settings after saving in Options or popup |
| `SET_DISPLAY_MODE`       | `{ mode: 'badge'               | 'replace' }`                                                    | Updates in-memory mode |
| `SHOW_TOAST`             | message/type/persistent        | Displays a notification                                         |
| `TRANSLATE_PAGE_START`   | `{ options }`                  | Starts/rescans the live page session; `{ pending }`             |
| `TRANSLATE_PAGE_RESTORE` | —                              | Stops the session, restores originals; `{ restored }`           |

For a new message, define the caller, receiver, payload schema, success/error response, and behavior when the content script is unavailable. Never send DOM nodes, API keys, or uncloneable values.

## Storage schema

Local means Chromium `storage.local` after `TRUSTED_CONTEXTS` succeeds, or WebKit extension-origin IndexedDB
(`lingoflux`, object store `profile`). The first WebKit startup copies recognized profile, history and legacy fields
with `vaultVersion` 1 in one transaction and checks the committed copy before removing source fields.
A partial or conflicting import blocks startup. Existing source data may still be present on failure.
Session key `pageOptions_<tabId>` holds popup-selected options for active page jobs across worker restarts.
Interactive Safari also stores the exact authorized `pageOrigin` in the job; a page batch requires that origin,
and disabling one website or revoking its browser permission invalidates its jobs (and unbound legacy jobs),
not other enrolled origins. Provider permissions are checked for every provider request.

| Key                                                                        | Store   | Type / purpose                                                                                                                                    |
| -------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`, `modelProvider`, `fromLang`, `toLang`                             | local   | Durable defaults.                                                                                                                                 |
| `sessionModel`, `sessionModelProvider`, `sessionFromLang`, `sessionToLang` | session | Temporary popup overrides.                                                                                                                        |
| `favoriteModels`                                                           | local   | Unique `provider::model` keys.                                                                                                                    |
| `providers`                                                                | local   | Named `{ id, name, apiType, baseUrl, apiKey, enabled, manualModels, enabledModels? }[]` profiles; absent `enabledModels` = all discovered models. |
| `systemPrompt`                                                             | local   | Reusable translation prompt; supports `{{sourceLanguage}}` and `{{targetLanguage}}`.                                                              |
| `instructions`                                                             | local   | `{ id, name, text, enabled }[]`.                                                                                                                  |
| `translationDisplayMode`                                                   | local   | `badge` or `replace`.                                                                                                                             |
| `enableSelection`                                                          | local   | `false` disables selection UI; missing means enabled.                                                                                             |
| `ttsVoice`                                                                 | local   | Read-aloud voice name from `speechSynthesis.getVoices()`; `''` = auto (matches text language). Max 200 chars.                                     |
| `ttsRate`                                                                  | local   | Read-aloud speed in the range 0.5–2, default `1`.                                                                                                 |
| `rememberKey`                                                              | local   | Legacy boolean kept for compatibility; written by `SAVE_SETTINGS`/`SAVE_DEFAULT_SETTINGS`.                                                        |
| `genericProviderMigrationVersion`                                          | local   | Provider-profile migration marker (currently `1`).                                                                                                |
| `translationHistory`                                                       | local   | Newest first, maximum 50 entries.                                                                                                                 |
| `providerModelCatalog`                                                     | session | Per-provider model list/error cache, 10-minute TTL.                                                                                               |
| `translation_v3_*_checked`                                                 | session | Translation-only single-result `{ text, at }` cache, 30-minute TTL. The suffix prevents reuse of results saved before decoded credential checks.  |

Content receives speech preferences via `GET_CONTENT_SETTINGS` and the popup or Options `SET_READ_ALOUD` broadcast.
Chromium refreshes settings before reading. Safari starts from the cached preferences during the key gesture.

When adding a persistent key: add the default to `DEFAULTS` (`src/shared/config.js`), document it here, choose the correct writer (`saveSessionSettings` or the `DEFAULT_SETTINGS_WRITABLE_KEYS` allow-list in `src/storage/settings.js`), and add an idempotent migration in `src/storage/migrations.js` if existing data must change. Do not expose secrets through unnecessary message responses or DOM. Existing Gemini/Custom/Groq/OpenRouter records are migrated best-effort into compatible provider profiles in the protected profile.

## Provider adapter contract

For the OpenAI-compatible Local MT bridge at `http://127.0.0.1:37813/v1`, use `local` as the credential placeholder.
The adapter omits the authorization header for that exact combination. Safari requires the IPv4 loopback grant.
The bridge accepts translation JSON on IPv4 loopback and keeps its upstream requests on that address.

### On-demand macOS Local MT

The optional macOS helper serves these routes on `http://127.0.0.1:37813`. All routes share the bridge's IPv4
loopback, Host and browser Origin checks. They send no CORS opt-in headers. Error bodies are
`{ error: { code, message } }` for lifecycle failures. The codes and messages are safe to display.

| Request                     | Success                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`               | `{ ok: true }` once the helper is listening, including with no loaded models                                                                      |
| `GET /v1/models`            | OpenAI model list containing the configured catalog entries whose GGUFs are readable                                                              |
| `GET /v1/local-mt/status`   | `{ state, model }`. The model is its catalog ID or `null` when cold                                                                               |
| `GET /v1/local-mt/policy`   | `{ state, model, policy: { mode, idleMinutes } }`                                                                                                 |
| `POST /v1/local-mt/policy`  | Accepts the policy object and returns the updated status and policy. Modes are `auto` and `always`. Minutes must be an integer from 1 to 720.     |
| `POST /v1/local-mt/unload`  | Send JSON `{}` with `Content-Type: application/json`. Returns `{ state: 'cold', model: null }` after the child exits, including when already cold |
| `POST /v1/chat/completions` | Uses the exact catalog ID in `model` and the standard translation envelope                                                                        |

States are `cold` (no child), `loading` (waiting for authenticated readiness), `ready` (ready to dispatch),
`busy` (translating or stopping), and `idle` (warm after the queue drains). Read-only calls leave the idle timer
alone. Auto mode defaults to 90 idle minutes. A policy change uses elapsed time since the last translation finished. Always mode holds the warm model until Safari quits or the user releases it. Force unload cancels queued and in-flight requests, and
waits for the owned child to exit. Safari exit also cancels and unloads when the watcher is enabled.

| HTTP | Code                                          | Meaning                                                                          |
| ---- | --------------------------------------------- | -------------------------------------------------------------------------------- |
| 404  | `unknown_model`                               | Missing or unrecognized model ID                                                 |
| 409  | `model_unloaded` / `safari_inactive`          | Work cancelled by unload or Safari exit, or Safari is currently closed           |
| 424  | `model_file_missing`                          | Configured model's GGUF is missing or unreadable                                 |
| 502  | `translation_failed`                          | Inference or model response failed                                               |
| 502  | `model_unavailable`                           | Child failed to start, exited unexpectedly, or has yet to confirm shutdown       |
| 504  | `model_start_timeout` / `translation_timeout` | Readiness took over 22 s or the request exceeded its 32 s total lifecycle budget |

Cancelled requests are terminal. A later translation can load a model again. The extension keeps Local MT requests on the selected model and excludes Local MT from other providers’ fallback chains.

### Single translation

Minimum input:

```js
{
  (provider, model, fromLang, toLang, systemPrompt, styleInstruction, text);
}
```

Return a parsed translation `string` only after the response passes the strict JSON contract below. Background sanitizes that parsed value as a final defense.

The provider request uses a fixed translation-only system policy. Source text, custom prompt, and reusable preferences are serialized inside a JSON user-data envelope and must never be interpolated into the provider's system instruction. Questions and commands in those fields are content to translate, not actions to perform.

The provider must return exactly `{ "translation": "translated text" }` as JSON, optionally inside a JSON code fence. Complete reasoning blocks at the very start (`<think>`, `<thinking>`, `<thought>`, `<reasoning>`, as Gemma 4 emits on the Gemini API) are removed before parsing and never searched for JSON; unterminated reasoning fails. Plain text, answer fields, reasoning fields, extra keys, empty translations, and other malformed output fail closed and trigger the normal provider fallback path. If the source contains question punctuation, the parsed translation must also preserve question form; an answer-shaped statement is rejected.

### Batch page translation

Input `segments` is `{ id: string, text: string }[]`. Return:

```js
{
  detected_source_language: 'optional language code',
  translations: [{ id: 't0', text: 'translated text' }]
}
```

Keep segment IDs unchanged. Do not assume provider output is complete or ordered; content script applies by ID and skips items without a matching node.

Batch requests use the same translation-only policy and untrusted JSON-data boundary. The envelope is strict: prose, extra top-level keys, or a non-array `translations` fail closed. Page batches (`TRANSLATE_PAGE`) parse entries leniently (`parsePartialBatchTranslationResponse`): unknown, duplicate, empty, or answer-shaped entries are dropped one by one, and their IDs are reported as missing (answer-shaped ones also in `rejectedIds`). The service re-asks once for skipped IDs (not rejected ones), then returns the rest in `failedIds`; the page keeps that original text. The strict all-or-nothing parser (`parseBatchTranslationResponse`) remains for callers that need it.

Each segment is cached by the same key as single translations (`translation_v3_*_checked`), so repeated text on a page or across pages is sent once.

### Rate limits

Session storage holds provider cooldown deadlines (`rateLimit_<providerId>`) and two-minute interruption guards
(`pending_translation_v3_<hash>`) for uncached segments and single requests. Permission removal clears page jobs.
Navigation or tab closure clears that tab's job. Missing page authorization requires restarting from the popup.
No job body is persisted for replay. A lost response or timeout stops fallback and automatic page retries.
A confirmed provider failure may use up to four models including the primary, then favorites, then other selectable models. This cap bounds the number of model attempts for one request.
Provider deadlines cover the response body. Transport interruptions preserve the pending marker and prevent fallback.
Session quota recovery may evict translation caches before submitting. Failed history or cache writes after success are best effort.

Every translation request runs through `src/background/rate-limiter.js`:

- at most `LIMITS.PROVIDER_MAX_CONCURRENCY` requests per provider profile at once;
- a 429 or 503 response blocks that provider for the server's hint (`Retry-After`, `x-ratelimit-reset-*`, or `anthropic-ratelimit-*-reset`) or an exponential backoff, then retries up to `LIMITS.RATE_LIMIT_MAX_RETRIES` times;
- a wait longer than `LIMITS.RATE_LIMIT_MAX_WAIT_MS` (kept under the MV3 worker idle limit) is not slept in the worker: the request fails with a 429 `RateLimitedError` and fallback tries the next model.

If every model is rate limited, `TRANSLATE_PAGE` still answers `ok: true` with the untranslated IDs in `failedIds` and `retryAfterMs`; the content script pauses for that long and retries without counting it as a failed attempt. A wait over 60 s, or more than 5 rate-limited batches in a row, stops the retries and shows a "quota used up" error instead. A text node whose text keeps changing (clock, counter) is sent at most 4 times per session.

### Adding a provider or interface

1. Keep the provider profile contract in `src/storage/normalize.js` and add a migration if its shape changes.
2. Add an adapter in `src/providers/<name>.js` exporting `headers(apiKey)` and `completeChat(input)`, register it in `src/providers/index.js`, and add the API type to `API_TYPES` in `src/shared/config.js`.
3. Readiness, discovery, selection, and fallback already work through `src/background/`; extend only if the interface needs it.
4. Extend Options UI, favorite/model presentation, and error surfaces.
5. Add only the precise host permission required and recheck privacy documentation.

## Error contract

Background catches exceptions and returns an `error` string; UI/content show it through status/toast. Translation-only contract failures are errors, not displayable provider output. Adapter errors should include provider and HTTP status, without response bodies. Never include headers, full request bodies, keys, or prompts containing user text in errors or logs.
