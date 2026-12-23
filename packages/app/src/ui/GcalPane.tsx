/** The Google Calendar tab: sign in, switch syncing on, and choose what is shared. */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button, Checkbox, InlineMessage, Select, Switch } from '@synqroy/ui-kit';
import type { GcalSettings, GcalState } from '../ipc/gcal.js';
import { attempt } from './actions.js';
import { api, unwrap } from './api.js';
import { t } from './i18n.js';
import { useDirectories } from './queries.js';

const quiet = { margin: 0, fontSize: 12, opacity: 0.75 } as const;
const stack = { display: 'grid', gap: 10, padding: 12 } as const;

const when = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );

function useGcal(): readonly [GcalState | undefined, (s: GcalState) => void] {
  const [state, setState] = useState<GcalState>();
  useEffect(() => {
    const off = api.onEvent((e) => {
      if (e.type === 'gcal') setState(e.payload as GcalState);
    });
    void attempt(async () => {
      setState(await unwrap(api.gcal.state({})));
    });
    return off;
  }, []);
  return [state, setState];
}

function Folders({
  state,
  change,
}: {
  readonly state: GcalState;
  readonly change: (patch: GcalSettings) => void;
}): ReactNode {
  const { data } = useDirectories();
  const chosen = useMemo(() => new Set(state.folders), [state.folders]);
  const rows = useMemo(() => {
    const all = (data ?? []).filter((d) => d.deletedAt === undefined && d.kind === 'normal');
    const children = new Map<string | null, typeof all>();
    for (const d of all) children.set(d.parentId, [...(children.get(d.parentId) ?? []), d]);
    const out: { id: string; name: string; depth: number; inherited: boolean }[] = [];
    const walk = (parent: string | null, depth: number, inherited: boolean): void => {
      for (const d of (children.get(parent) ?? []).sort((a, b) =>
        a.sortKey.localeCompare(b.sortKey),
      )) {
        out.push({ id: d.id, name: d.name, depth, inherited });
        walk(d.id, depth + 1, inherited || chosen.has(d.id));
      }
    };
    walk(null, 0, false);
    return out;
  }, [data, chosen]);

  if (rows.length === 0) return <p style={quiet}>{t('gcal.noFolders')}</p>;
  return (
    <div style={{ display: 'grid', gap: 2 }} role="group" aria-label={t('gcal.what')}>
      {rows.map((r) => (
        <div
          key={r.id}
          style={{ paddingLeft: r.depth * 16 }}
          title={r.inherited ? t('gcal.inherited') : undefined}
        >
          <Checkbox
            isSelected={r.inherited || chosen.has(r.id)}
            isDisabled={r.inherited}
            onChange={(on) => {
              const next = new Set(chosen);
              if (on) next.add(r.id);
              else next.delete(r.id);
              change({ folders: [...next] });
            }}
          >
            {r.name}
          </Checkbox>
        </div>
      ))}
    </div>
  );
}

function Duplicates({ lastSync }: { readonly lastSync: string }): ReactNode {
  const [count, setCount] = useState(0);
  const load = useCallback(() => {
    void attempt(async () => {
      setCount((await unwrap(api.gcal.duplicates({}))).count);
    });
  }, []);
  // Looked at again after each check, which is when copies appear.
  useEffect(load, [load, lastSync]);
  if (count === 0) return null;
  return (
    <InlineMessage tone="warning">
      <div style={{ display: 'grid', gap: 6 }}>
        <span>{t('gcal.duplicates', { count })}</span>
        <div>
          <Button
            onPress={() => {
              void attempt(async () => {
                await unwrap(api.gcal.removeDuplicates({}));
                load();
              });
            }}
          >
            {t('gcal.removeDuplicates', { count })}
          </Button>
        </div>
      </div>
    </InlineMessage>
  );
}

export function GcalPane(): ReactNode {
  const [state, setState] = useGcal();
  if (state === undefined) return null;

  const run = (call: () => Promise<GcalState>): void => {
    void attempt(async () => {
      setState(await call());
    });
  };
  const change = (patch: GcalSettings): void => {
    run(() => unwrap(api.gcal.configure({ patch })));
  };

  if (!state.connected) {
    return (
      <div style={stack}>
        {state.connecting ? (
          <>
            <p style={{ margin: 0 }}>{t('gcal.waiting')}</p>
            <p style={quiet}>{t('gcal.waitingHelp')}</p>
            <div>
              <Button onPress={() => void attempt(() => unwrap(api.gcal.cancelConnect({})))}>
                {t('editor.cancel')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p style={quiet}>{t('gcal.intro')}</p>
            <div>
              <Button
                variant="primary"
                onPress={() => {
                  run(() => unwrap(api.gcal.connect({})));
                }}
              >
                {t('gcal.connect')}
              </Button>
            </div>
          </>
        )}
        {state.lastError !== '' && <InlineMessage tone="warning">{state.lastError}</InlineMessage>}
        <p style={quiet}>{t('gcal.limits')}</p>
      </div>
    );
  }

  return (
    <div style={stack}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 13 }}>
          {t('gcal.connectedAs', { account: state.account })}
        </strong>
        <Button
          onPress={() => {
            run(() => unwrap(api.gcal.disconnect({})));
          }}
        >
          {t('gcal.disconnect')}
        </Button>
      </div>
      <p style={quiet}>{t('gcal.disconnectNote')}</p>

      <Switch
        isSelected={state.enabled}
        onChange={(on) => {
          change({ enabled: on });
        }}
      >
        {t('gcal.enable')}
      </Switch>
      {!state.enabled && <p style={quiet}>{t('gcal.enableHelp')}</p>}

      {state.calendars.length > 1 && (
        <Select
          label={t('gcal.calendar')}
          options={state.calendars.map((c) => ({ id: c.id, label: c.name }))}
          value={state.calendarId}
          onChange={(id) => {
            if (id !== null) change({ calendarId: String(id) });
          }}
        />
      )}

      <Select
        label={t('gcal.what')}
        options={[
          { id: 'all', label: t('gcal.whatAll') },
          { id: 'only', label: t('gcal.whatOnly') },
        ]}
        value={state.mode}
        onChange={(mode) => {
          if (mode !== null) change({ mode: mode === 'only' ? 'only' : 'all' });
        }}
      />
      {state.mode === 'only' && (
        <>
          <p style={quiet}>{t('gcal.foldersHelp')}</p>
          <Folders state={state} change={change} />
        </>
      )}

      {state.enabled && (
        <>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Button
              isDisabled={state.syncing}
              onPress={() => {
                run(() => unwrap(api.gcal.syncNow({})));
              }}
            >
              {state.syncing ? t('gcal.syncing') : t('gcal.syncNow')}
            </Button>
            <span style={quiet}>
              {state.lastSync === ''
                ? t('gcal.neverSynced')
                : t('gcal.lastSync', { when: when(state.lastSync) })}
            </span>
          </div>
          <p style={quiet}>
            {t('gcal.counts', { linked: state.linked, waiting: state.toSend + state.toRemove })}
          </p>
        </>
      )}
      {state.lastError !== '' && <InlineMessage tone="warning">{state.lastError}</InlineMessage>}
      <Duplicates lastSync={state.lastSync} />
      <p style={quiet}>{t('gcal.limits')}</p>
    </div>
  );
}
