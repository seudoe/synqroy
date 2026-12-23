/** The Gmail tab: sign in, choose what kinds of mail to read, and review what was found. */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Button, Checkbox, InlineMessage, Select, Switch, TextField } from '@synqroy/ui-kit';
import type { GmailSettings, GmailState, GmailSuggestion } from '../ipc/gmail.js';
import { attempt } from './actions.js';
import { api, unwrap } from './api.js';
import { t } from './i18n.js';

const quiet = { margin: 0, fontSize: 12, opacity: 0.75 } as const;
const stack = { display: 'grid', gap: 10, padding: 12 } as const;
const row = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } as const;
const rule = {
  border: 0,
  borderTop: '1px solid var(--synqroy-border, rgba(128,128,128,0.25))',
  margin: 0,
} as const;

const when = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  );

const TABS = ['primary', 'updates', 'forums', 'social', 'promotions'] as const;
const KINDS = ['invites', 'bookings', 'ai'] as const;

function useGmail(): readonly [GmailState | undefined, (s: GmailState) => void] {
  const [state, setState] = useState<GmailState>();
  useEffect(() => {
    const off = api.onEvent((e) => {
      if (e.type === 'gmail') setState(e.payload as GmailState);
    });
    void attempt(async () => {
      setState(await unwrap(api.gmail.state({})));
    });
    return off;
  }, []);
  return [state, setState];
}

function Suggestions({
  waiting,
  run,
}: {
  readonly waiting: number;
  readonly run: (call: () => Promise<GmailState>) => void;
}): ReactNode {
  const [list, setList] = useState<readonly GmailSuggestion[]>([]);
  const load = useCallback(() => {
    void attempt(async () => {
      setList(await unwrap(api.gmail.suggestions({})));
    });
  }, []);
  // Reloaded whenever the number waiting changes: a check found more, or one was answered.
  useEffect(load, [load, waiting]);
  if (list.length === 0) return <p style={quiet}>{t('gmail.noSuggestions')}</p>;
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={row}>
        <Button
          variant="primary"
          onPress={() => {
            run(() => unwrap(api.gmail.accept({})));
          }}
        >
          {t('gmail.addAll')}
        </Button>
        <Button
          onPress={() => {
            run(() => unwrap(api.gmail.dismiss({})));
          }}
        >
          {t('gmail.dismissAll')}
        </Button>
      </div>
      {list.map((s) => (
        <div key={s.key} style={{ display: 'grid', gap: 4 }}>
          <hr style={rule} />
          <strong style={{ fontSize: 13 }}>{s.title}</strong>
          <span style={{ fontSize: 12 }}>{s.when}</span>
          <span style={quiet}>{t('gmail.from', { from: s.from, subject: s.subject })}</span>
          {s.notes.map((n) => (
            <span key={n} style={quiet}>
              {n}
            </span>
          ))}
          <div style={row}>
            <Button
              variant="primary"
              onPress={() => {
                run(() => unwrap(api.gmail.accept({ keys: [s.key] })));
              }}
            >
              {t('gmail.add')}
            </Button>
            <Button
              onPress={() => {
                run(() => unwrap(api.gmail.dismiss({ keys: [s.key] })));
              }}
            >
              {t('gmail.notEvent')}
            </Button>
            <a href={s.link} target="_blank" rel="noreferrer noopener" style={{ fontSize: 12 }}>
              {t('gmail.open')}
            </a>
          </div>
        </div>
      ))}
    </div>
  );
}

function Blocked({
  state,
  change,
}: {
  readonly state: GmailState;
  readonly change: (patch: GmailSettings) => void;
}): ReactNode {
  const [draft, setDraft] = useState('');
  const add = (): void => {
    const next = draft.trim();
    if (next === '') return;
    change({ blocked: [...state.blocked, next] });
    setDraft('');
  };
  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <TextField
        label={t('gmail.blocked')}
        value={draft}
        onChange={setDraft}
        onKeyDown={(e) => {
          if (e.key === 'Enter') add();
        }}
      />
      <p style={quiet}>{t('gmail.blockedHelp')}</p>
      <div>
        <Button onPress={add} isDisabled={draft.trim() === ''}>
          {t('gmail.block')}
        </Button>
      </div>
      {state.blocked.map((b) => (
        <div key={b} style={row}>
          <span style={{ fontSize: 13 }}>{b}</span>
          <Button
            onPress={() => {
              change({ blocked: state.blocked.filter((x) => x !== b) });
            }}
          >
            {t('gmail.unblock')}
          </Button>
        </div>
      ))}
    </div>
  );
}

export function GmailPane(): ReactNode {
  const [state, setState] = useGmail();
  if (state === undefined) return null;

  const run = (call: () => Promise<GmailState>): void => {
    void attempt(async () => {
      setState(await call());
    });
  };
  const change = (patch: GmailSettings): void => {
    run(() => unwrap(api.gmail.configure({ patch })));
  };

  if (!state.connected) {
    return (
      <div style={stack}>
        {state.connecting ? (
          <>
            <p style={{ margin: 0 }}>{t('gmail.waiting')}</p>
            <p style={quiet}>{t('gmail.waitingHelp')}</p>
            <div>
              <Button onPress={() => void attempt(() => unwrap(api.gmail.cancelConnect({})))}>
                {t('editor.cancel')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p style={quiet}>{t('gmail.intro')}</p>
            <p style={quiet}>{t('gmail.privacy')}</p>
            <div>
              <Button
                variant="primary"
                onPress={() => {
                  run(() => unwrap(api.gmail.connect({})));
                }}
              >
                {t('gmail.connect')}
              </Button>
            </div>
          </>
        )}
        {state.lastError !== '' && <InlineMessage tone="warning">{state.lastError}</InlineMessage>}
        <p style={quiet}>{t('gmail.limits')}</p>
      </div>
    );
  }

  return (
    <div style={stack}>
      <div style={row}>
        <strong style={{ fontSize: 13 }}>
          {t('gmail.connectedAs', { account: state.account })}
        </strong>
        <Button
          onPress={() => {
            run(() => unwrap(api.gmail.disconnect({})));
          }}
        >
          {t('gmail.disconnect')}
        </Button>
      </div>
      <p style={quiet}>{t('gmail.disconnectNote')}</p>

      <Switch
        isSelected={state.enabled}
        onChange={(on) => {
          change({ enabled: on });
        }}
      >
        {t('gmail.enable')}
      </Switch>
      {!state.enabled && <p style={quiet}>{t('gmail.enableHelp')}</p>}

      <hr style={rule} />
      <strong style={{ fontSize: 13 }}>{t('gmail.whichTabs')}</strong>
      <p style={quiet}>{t('gmail.whichTabsHelp')}</p>
      <div style={{ display: 'grid', gap: 2 }} role="group" aria-label={t('gmail.whichTabs')}>
        {TABS.map((c) => (
          <Checkbox
            key={c}
            isSelected={state.categories[c]}
            onChange={(on) => {
              change({ categories: { [c]: on } });
            }}
          >
            {t(`gmail.tab.${c}`)}
          </Checkbox>
        ))}
      </div>

      <strong style={{ fontSize: 13 }}>{t('gmail.whichKinds')}</strong>
      <div style={{ display: 'grid', gap: 2 }} role="group" aria-label={t('gmail.whichKinds')}>
        {KINDS.map((k) => (
          <div key={k}>
            <Checkbox
              isSelected={state.read[k]}
              onChange={(on) => {
                change({ read: { [k]: on } });
              }}
            >
              {t(`gmail.kind.${k}`)}
            </Checkbox>
            <p style={{ ...quiet, marginLeft: 26 }}>{t(`gmail.kindHelp.${k}`)}</p>
          </div>
        ))}
      </div>
      {state.read.ai && state.needsAccount && (
        <InlineMessage tone="warning">{t('gmail.needsAccount')}</InlineMessage>
      )}

      <Select
        label={t('gmail.approval')}
        options={[
          { id: 'ai', label: t('gmail.approvalAi') },
          { id: 'all', label: t('gmail.approvalAll') },
          { id: 'none', label: t('gmail.approvalNone') },
        ]}
        value={state.approval}
        onChange={(id) => {
          if (id === 'ai' || id === 'all' || id === 'none') change({ approval: id });
        }}
      />
      <Select
        label={t('gmail.back')}
        options={[
          { id: '0', label: t('gmail.back0') },
          { id: '7', label: t('gmail.back7') },
          { id: '30', label: t('gmail.back30') },
        ]}
        value={String(state.backDays)}
        onChange={(id) => {
          if (id === '0') change({ backDays: 0 });
          else if (id === '7') change({ backDays: 7 });
          else if (id === '30') change({ backDays: 30 });
        }}
      />
      <p style={quiet}>{t('gmail.backHelp')}</p>
      <Blocked state={state} change={change} />

      {state.enabled && (
        <>
          <hr style={rule} />
          <div style={row}>
            <Button
              isDisabled={state.syncing}
              onPress={() => {
                run(() => unwrap(api.gmail.syncNow({})));
              }}
            >
              {state.syncing ? t('gmail.checking') : t('gmail.checkNow')}
            </Button>
            <span style={quiet}>
              {state.lastSync === ''
                ? t('gmail.neverChecked')
                : t('gmail.lastCheck', { when: when(state.lastSync) })}
            </span>
          </div>
          <p style={quiet}>{t('gmail.counts', { added: state.added })}</p>
        </>
      )}
      {state.lastError !== '' && <InlineMessage tone="warning">{state.lastError}</InlineMessage>}

      <hr style={rule} />
      <strong style={{ fontSize: 13 }}>{t('gmail.suggested', { count: state.waiting })}</strong>
      <Suggestions waiting={state.waiting} run={run} />
      <p style={quiet}>{t('gmail.privacy')}</p>
    </div>
  );
}
