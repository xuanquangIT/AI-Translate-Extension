/**
 * MV3 service worker entry. Only wires browser events to modules; keep logic
 * out of this file. Listeners must be registered synchronously at top level.
 */

import { handleContextMenuClick, setupContextMenu, menus } from './context-menu.js';
import { dispatchMessage } from './router.js';
import { injectIntoOpenTabs } from './tab-jobs.js';
import { storageReady } from './storage-ready.js';
import { invalidateRevokedPageJobs, removeRevokedSites } from './access.js';

chrome.runtime.onInstalled?.addListener(async () => {
  try {
    await storageReady;
  } catch {
    return;
  }
  setupContextMenu();
  await injectIntoOpenTabs();
});

chrome.runtime.onStartup?.addListener(() => setupContextMenu());

chrome.permissions?.onAdded?.addListener(() => injectIntoOpenTabs());
chrome.permissions?.onRemoved?.addListener(async () => {
  // Drop revoked site enrollments and their old jobs, so re-granting requires a fresh page job.
  // Provider permission is checked again on every provider request.
  await removeRevokedSites().catch(() => {});
  await invalidateRevokedPageJobs();
});
function forgetPage(tabId) {
  chrome.storage.session.remove(['pageOptions_' + tabId]).catch(() => {});
}
chrome.tabs?.onRemoved?.addListener(forgetPage);
chrome.tabs?.onUpdated?.addListener((id, change) => {
  if (change.status === 'loading') forgetPage(id);
});

menus?.onClicked?.addListener((info, tab) => {
  handleContextMenuClick(info, tab);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  dispatchMessage(message, sender)
    .then(sendResponse)
    .catch(() => {}); // The initiating tab may have closed.
  return true; // Keep the channel open for the async response.
});
