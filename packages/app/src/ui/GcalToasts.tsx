/** A small toast after each Google Calendar sync, saying whether it worked. */
import { useEffect } from 'react';
import type { GcalNotice, GcalState } from '../ipc/gcal.js';
import { notify } from './actions.js';
import { api, unwrap } from './api.js';
import { t } from './i18n.js';

/** A notice older than this was already missed, like one from before the window opened. */
const FRESH_MS = 60_000;

let shown = 0;

function show(notice: GcalNotice | null): void {
  if (notice === null || notice.id <= shown) return;
  shown = notice.id;
  if (Date.now() - notice.at > FRESH_MS) return;
  if (notice.ok) notify({ title: t('gcal.toastOk'), tone: 'success' });
  else {
    notify({
      title: t('gcal.toastFailed'),
      ...(notice.text === '' ? {} : { description: notice.text }),
      tone: 'danger',
    });
  }
}

export function useGcalToasts(): void {
  useEffect(() => {
    const off = api.onEvent((e) => {
      if (e.type === 'gcal') show((e.payload as GcalState).notice);
    });
    // A sync that finished while the window was still opening.
    void unwrap(api.gcal.state({})).then(
      (s) => {
        show(s.notice);
      },
      () => undefined,
    );
    return off;
  }, []);
}
