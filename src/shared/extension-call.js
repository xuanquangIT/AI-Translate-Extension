/** Call once. Some extension APIs complete through a callback, others return
 * a Promise. Retrying with another signature could duplicate a paid request. */
export function extensionCall(runtime, receiver, method, ...args) {
  return new Promise((resolve, reject) => {
    const done = (value) => {
      if (runtime.lastError) reject(new Error('Extension request failed. Check site access or reload the tab.'));
      else resolve(value);
    };
    const result = receiver[method](...args, done);
    if (typeof result?.then === 'function') result.then(resolve, reject);
  });
}
