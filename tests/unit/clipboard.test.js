import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyOutput } from '../../src/pages/shared/clipboard.js';

test('copy uses modern clipboard, then selection fallback with manual copy on denial', async (t) => {
  const output = { textContent: 'Sample translation' };
  const original = { cloneRange: () => original };
  let ranges = [original];
  const range = { selectNodeContents: (node) => assert.equal(node, output) };
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let modern = true;
  let legacy = true;
  let calls = 0;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText(text) {
          calls++;
          assert.equal(text, output.textContent);
          if (!modern) return Promise.reject(new Error('denied'));
          return Promise.resolve();
        }
      }
    }
  });
  globalThis.window = {
    getSelection: () => ({
      get rangeCount() {
        return ranges.length;
      },
      getRangeAt: (index) => ranges[index],
      addRange: (item) => ranges.push(item),
      removeAllRanges: () => {
        ranges = [];
      }
    })
  };
  globalThis.document = {
    createRange: () => range,
    execCommand(cmd) {
      assert.equal(cmd, 'copy');
      assert.deepEqual(ranges, [range]);
      return legacy;
    }
  };
  t.after(() => {
    Object.defineProperty(globalThis, 'navigator', previousNavigator);
    delete globalThis.window;
    delete globalThis.document;
  });
  assert.equal(await copyOutput(output), true);
  modern = false;
  assert.equal(await copyOutput(output), true);
  assert.deepEqual(ranges, [original]);
  legacy = false;
  assert.equal(await copyOutput(output), false);
  assert.deepEqual(ranges, [range]);
  assert.equal(calls, 3);
});
