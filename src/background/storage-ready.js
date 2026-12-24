/**
 * Single storage-initialization promise for this service-worker lifetime.
 * Every handler that reads settings must `await storageReady` first.
 */

import { initializeStorage } from '../storage/index.js';

export const storageReady = initializeStorage().catch(() => {
  throw new Error('Secure profile storage is unavailable. Reload the extension.');
});
// Startup may fail before the first event. Callers still await the rejected promise.
storageReady.catch(() => {});
