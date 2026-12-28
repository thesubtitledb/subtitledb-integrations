/** Puts the bar on a film that spot.ts saw playing: what the popup does when it is opened. */
import { localeLanguages } from '@subtitledb/core';
import { tagRequests } from './api.js';
import { loadMessages, locale, messages, pickLocale } from './i18n.js';
import { KEY_LANG, KEY_SETTINGS, readSettings, type Setup } from './shared.js';

chrome.runtime.onMessage.addListener((m, from) => {
  const sender = from as { tab?: { id?: number }; frameId?: number };
  const tabId = sender.tab?.id;
  if ((m as { type?: unknown } | null)?.type === 'tsdb-film' && tabId !== undefined)
    void offer({ tabId, frameIds: [sender.frameId ?? 0] }).catch((err) =>
      console.warn('SubtitleDB: no bar on the video', err),
    );
  return false;
});

async function offer(target: { tabId: number; frameIds: number[] }): Promise<void> {
  void tagRequests();
  const saved = await chrome.storage.sync.get([KEY_LANG, KEY_SETTINGS]);
  const { ui, quality, spoken } = readSettings(saved[KEY_SETTINGS]);
  await loadMessages(ui || pickLocale(chrome.i18n.getUILanguage()));
  const lang = saved[KEY_LANG];
  const setup: Omit<Setup, 'vid'> = {
    locale: locale(),
    words: messages(),
    languages: [typeof lang === 'string' ? lang : (localeLanguages()[0] ?? 'en')],
    quality,
    spoken,
  };
  await chrome.scripting.executeScript({ target, files: ['content.js', 'ai.js'] });
  await chrome.scripting.executeScript({
    target,
    func: (s: Omit<Setup, 'vid'>) => globalThis.__tsdb?.film(s),
    args: [setup],
  });
}
