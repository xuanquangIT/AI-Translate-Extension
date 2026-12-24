/** "Translate with LingoFlux" selection context menu. */

import { extensionCall } from '../shared/extension-call.js';
import { CONTENT_MESSAGES, CONTEXT_MENU_ID } from '../shared/messages.js';
import { ensureContentScript, getSelectionFromTab, showToastInTab, sendTab } from './tab-jobs.js';
import { translateSingleText } from './translation-service.js';

export const menus = chrome.contextMenus ?? globalThis.browser?.menus;
export async function setupContextMenu() {
  if (!menus) return;
  const item = { id: CONTEXT_MENU_ID, title: 'Translate with LingoFlux', contexts: ['selection'] };
  try {
    if (menus === chrome.contextMenus) {
      await extensionCall(chrome.runtime, menus, 'removeAll');
      await extensionCall(chrome.runtime, menus, 'create', item);
    } else {
      await menus.removeAll();
      await menus.create(item);
    }
  } catch {
    // Menu support is optional. Keep runtime messaging available.
  }
}

export async function handleContextMenuClick(info, tab) {
  if (info.menuItemId !== CONTEXT_MENU_ID || !tab?.id) return;
  try {
    if (!(await ensureContentScript(tab.id))) return;
    const selection = await getSelectionFromTab(tab.id, info.selectionText);
    const translation = await translateSingleText({ text: selection.text });
    await sendTab(tab.id, {
      type: CONTENT_MESSAGES.INSERT_TRANSLATION,
      translation,
      selectionId: selection.selectionId
    });
  } catch {
    await showToastInTab(tab.id, 'Translation failed. Check site access and provider settings.', 'error');
  }
}
