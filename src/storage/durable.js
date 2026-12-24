/** Safari content scripts can access storage.local. Keep the entire durable
 * profile (including endpoint bindings) in the worker's extension origin. */
const STORE = 'profile';
const VERSION = 'vaultVersion';
let database;

export function isWebKit() {
  return !chrome.runtime.getURL('/').startsWith('chrome-extension://');
}

function openVault() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('lingoflux', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = request.onblocked = () => reject(new Error('Profile storage unavailable.'));
    request.onsuccess = () => resolve(request.result);
  });
}

// Resolve only after transaction commit, including quota and abort checks.
function transaction(mode, work) {
  return new Promise((resolve, reject) => {
    const tx = database.transaction(STORE, mode);
    const result = {};
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(new Error('Profile storage transaction failed.'));
    try {
      work(tx.objectStore(STORE), result);
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

const vault = {
  get(keys) {
    return transaction('readonly', (store, result) => {
      for (const key of keys) {
        const request = store.get(key);
        request.onsuccess = () => {
          if (request.result !== undefined) result[key] = request.result;
        };
      }
    });
  },
  set(values) {
    return transaction('readwrite', (store) => {
      for (const [key, value] of Object.entries(values)) store.put(value, key);
    });
  },
  remove(keys) {
    return transaction('readwrite', (store) => keys.forEach((key) => store.delete(key)));
  }
};

export function durable() {
  return isWebKit() ? vault : chrome.storage.local;
}

/** One atomic import. A restart between commit and cleanup must never
 * overwrite newer vault data or silently discard a conflicting old profile. */
export async function importProfile(source, destination, keys) {
  const old = await source.get(keys);
  const stored = await destination.get([VERSION, ...keys]);
  if (!Object.hasOwn(stored, VERSION)) {
    if (Object.keys(stored).length) throw new Error('Incomplete profile import.');
    await destination.set({ ...old, [VERSION]: 1 });
  }
  const copied = await destination.get([VERSION, ...Object.keys(old)]);
  if (
    copied[VERSION] !== 1 ||
    Object.keys(old).some((key) => JSON.stringify(old[key]) !== JSON.stringify(copied[key]))
  ) {
    throw new Error('Profile import could not be verified.');
  }
  if (Object.keys(old).length) await source.remove(Object.keys(old));
}

export async function prepareStorage(keys) {
  if (isWebKit()) {
    database ??= await openVault();
    await importProfile(chrome.storage.local, vault, keys);
  } else {
    // Never continue on a browser that cannot enforce the Chromium boundary.
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  }
}
