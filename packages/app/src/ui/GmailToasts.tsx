/** A small toast after a Gmail check that found something or failed. Quiet checks say nothing. */
import { useEffect } from 'react';
import type { GmailNotice, GmailState } from '../ipc/gmail.js';
import { notify } from './actions.js';
import { api, unwrap } from './api.js';
import { t } from './i18n.js';

/** A notice older than this was already missed, like one from before the window opened. */
const FRESH_MS = 60_000;

let shown = 0;

function show(notice: GmailNotice | null): void {
  if (notice === null || notice.id <= shown) return;
  shown = notice.id;
  if (Date.now() - notice.at > FRESH_MS) return;
  if (notice.ok) notify({ title: t('gmail.toastOk'), description: notice.text, tone: 'success' });
  else {
    notify({
      title: t('gmail.toastFailed'),
      ...(notice.text === '' ? {} : { description: notice.text }),
      tone: 'danger',
    });
  }
}

export function useGmailToasts(): void {
  useEffect(() => {
    const off = api.onEvent((e) => {
      if (e.type === 'gmail') show((e.payload as GmailState).notice);
    });
    void unwrap(api.gmail.state({})).then(
      (s) => {
        show(s.notice);
      },
      () => undefined,
    );
    return off;
  }, []);
}
