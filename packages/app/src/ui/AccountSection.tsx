import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Button, Dialog, InlineMessage, TextField } from '@synqroy/ui-kit';
import type { AccountDevices, AccountState, OtherExtension, SyncProblems } from '../ipc/account.js';
import { attempt } from './actions.js';
import { api, unwrap } from './api.js';
import { t } from './i18n.js';

const row = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } as const;
const quiet = { margin: 0, fontSize: 12, opacity: 0.75 } as const;

const when = (at: number | string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(at),
  );
const shown = (value: unknown): string => {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
};

export function useAccount(): AccountState | undefined {
  const [state, setState] = useState<AccountState>();
  useEffect(() => {
    const off = api.onEvent((e) => {
      if (e.type === 'account') setState(e.payload as AccountState);
    });
    void attempt(async () => {
      setState(await unwrap(api.account.state({})));
    });
    return off;
  }, []);
  return state;
}

function SignIn({ account }: { readonly account: AccountState }): ReactNode {
  const [server, setServer] = useState(account.server);
  if (account.phase === 'signingIn') {
    return (
      <>
        <p style={{ margin: 0 }}>{t('account.waiting')}</p>
        <p style={quiet}>{t('account.waitingHelp')}</p>
        <div style={row}>
          <Button onPress={() => void attempt(() => unwrap(api.account.cancelSignIn({})))}>
            {t('editor.cancel')}
          </Button>
        </div>
      </>
    );
  }
  return (
    <>
      <p style={quiet}>{t('account.intro')}</p>
      {/* The web app is served by its account server, so there is nothing to choose. */}
      {api.platform !== 'web' && (
        <TextField label={t('account.server')} value={server} onChange={setServer} />
      )}
      <div style={row}>
        <Button
          variant="primary"
          onPress={() => void attempt(() => unwrap(api.account.signIn({ server })))}
        >
          {t('account.signIn')}
        </Button>
      </div>
    </>
  );
}

export function Choose({ account }: { readonly account: AccountState }): ReactNode {
  const choose = (mode: 'merge' | 'replace' | 'overwrite' | 'later') =>
    void attempt(() => unwrap(api.account.choose({ mode })));
  // The account has nothing yet: the choice is whether to copy this device's data into it.
  const empty = account.device?.remoteEmpty === true;
  return (
    <>
      <p style={{ margin: 0 }}>
        {empty
          ? t('account.chooseNew', { email: account.email ?? '' })
          : t('account.choose', { email: account.email ?? '' })}
      </p>
      <div style={row}>
        <Button
          variant="primary"
          onPress={() => {
            choose('merge');
          }}
        >
          {empty ? t('account.copyData') : t('account.merge')}
        </Button>
        <Button
          onPress={() => {
            choose('replace');
          }}
        >
          {empty ? t('account.startNew') : t('account.replace')}
        </Button>
        {!empty && account.device !== undefined && (
          <Button
            variant="danger"
            onPress={() => {
              choose('overwrite');
            }}
          >
            {t('account.overwrite')}
          </Button>
        )}
        <Button
          onPress={() => {
            choose('later');
          }}
        >
          {t('account.later')}
        </Button>
      </div>
      <p style={quiet}>{t('account.chooseHelp')}</p>
    </>
  );
}

function Issues({ account }: { readonly account: AccountState }): ReactNode {
  const [issues, setIssues] = useState<SyncProblems>();
  const load = useCallback(() => {
    void attempt(async () => {
      setIssues(await unwrap(api.account.issues({})));
    });
  }, []);
  useEffect(load, [load, account.conflicts, account.problems]);
  const dismiss = (id: string) =>
    void attempt(async () => {
      await unwrap(api.account.dismiss({ id }));
      load();
    });
  if (issues === undefined) return null;
  return (
    <>
      {issues.conflicts.length > 0 && (
        <div style={{ ...row, justifyContent: 'space-between' }}>
          <h3 style={{ fontSize: 13, margin: 0 }}>{t('account.conflicts')}</h3>
          <Button
            onPress={() => {
              void attempt(async () => {
                await unwrap(api.account.dismissAll({}));
                load();
              });
            }}
          >
            {t('account.dismissAll')}
          </Button>
        </div>
      )}
      {issues.conflicts.map((c) => (
        <div key={c.id} style={{ ...row, justifyContent: 'space-between' }}>
          <span>
            {t('account.conflictLine', {
              title: c.title === '' ? c.type : c.title,
              field: c.field,
              kept: shown(c.kept),
              lost: shown(c.lost),
              at: when(c.at),
            })}
          </span>
          <Button
            onPress={() => {
              dismiss(c.id);
            }}
          >
            {t('account.dismiss')}
          </Button>
        </div>
      ))}
      {issues.problems.length > 0 && (
        <h3 style={{ fontSize: 13, margin: 0 }}>{t('account.problems')}</h3>
      )}
      {issues.problems.map((p) => (
        <div key={p.id} style={{ ...row, justifyContent: 'space-between' }}>
          <span>
            {t('account.problemLine', { kind: p.kind, at: when(p.at), message: p.message })}
          </span>
          <Button
            onPress={() => {
              dismiss(p.id);
            }}
          >
            {t('account.dismiss')}
          </Button>
        </div>
      ))}
    </>
  );
}

function Devices(): ReactNode {
  const [list, setList] = useState<AccountDevices>();
  const [removing, setRemoving] = useState<{ id: string; name: string }>();
  const load = useCallback(() => {
    void attempt(async () => {
      setList(await unwrap(api.account.devices({})));
    });
  }, []);
  useEffect(load, [load]);
  const remove = (wipe: boolean) =>
    void attempt(async () => {
      if (removing === undefined) return;
      await unwrap(api.account.removeDevice({ id: removing.id, wipe }));
      setRemoving(undefined);
      load();
    });
  return (
    <>
      <h3 style={{ fontSize: 13, margin: 0 }}>{t('account.devices')}</h3>
      {list?.devices.map((d) => (
        <div key={d.id} style={{ ...row, justifyContent: 'space-between' }}>
          <span>
            {d.name}
            <span style={{ ...quiet, marginInlineStart: 8 }}>
              {d.id === list.current
                ? t('account.thisDevice')
                : t('account.lastSeen', { at: when(d.lastSeenAt) })}
            </span>
          </span>
          {d.id !== list.current && (
            <Button
              onPress={() => {
                setRemoving(d);
              }}
            >
              {t('account.remove')}
            </Button>
          )}
        </div>
      ))}
      <Dialog
        title={t('account.removeTitle', { name: removing?.name ?? '' })}
        isOpen={removing !== undefined}
        onOpenChange={(open) => {
          if (!open) setRemoving(undefined);
        }}
        actions={
          <>
            <Button
              onPress={() => {
                setRemoving(undefined);
              }}
            >
              {t('editor.cancel')}
            </Button>
            <Button
              onPress={() => {
                remove(false);
              }}
            >
              {t('account.removeKeep')}
            </Button>
            <Button
              variant="danger"
              onPress={() => {
                remove(true);
              }}
            >
              {t('account.removeErase')}
            </Button>
          </>
        }
      >
        <p style={{ margin: 0 }}>{t('account.removeHelp')}</p>
      </Dialog>
    </>
  );
}

/** Installed on another device but not on this one. Installing is still up to the person. */
function OtherExtensions(): ReactNode {
  const [list, setList] = useState<readonly OtherExtension[]>([]);
  useEffect(() => {
    void attempt(async () => {
      setList(await unwrap(api.account.extensions({})));
    });
  }, []);
  if (list.length === 0) return null;
  return (
    <>
      <h3 style={{ fontSize: 13, margin: 0 }}>{t('account.elsewhere')}</h3>
      {list.map((e) => (
        <span key={e.id}>{t('account.elsewhereLine', { name: e.name, version: e.version })}</span>
      ))}
    </>
  );
}

function Danger({ account }: { readonly account: AccountState }): ReactNode {
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [email, setEmail] = useState('');
  const device = (op: 'removeRemote' | 'remoteToLocal') =>
    void attempt(() => unwrap(api.account.device({ op })));
  return (
    <div style={row}>
      <Button
        onPress={() => {
          if (account.device === undefined) void attempt(() => unwrap(api.account.signOut({})));
          else setLeaving(true);
        }}
      >
        {t('account.signOut')}
      </Button>
      <Dialog
        title={t('account.leaveTitle')}
        isOpen={leaving}
        onOpenChange={setLeaving}
        actions={
          <>
            <Button
              onPress={() => {
                setLeaving(false);
              }}
            >
              {t('editor.cancel')}
            </Button>
            <Button
              onPress={() => {
                device('removeRemote');
              }}
            >
              {t('account.leaveRemove')}
            </Button>
            <Button
              variant="primary"
              onPress={() => {
                device('remoteToLocal');
              }}
            >
              {t('account.leaveLocal')}
            </Button>
          </>
        }
      >
        <p style={{ marginBlockStart: 0 }}>{t('account.leaveHelp')}</p>
      </Dialog>
      <Button onPress={() => void attempt(() => unwrap(api.account.exportData({})))}>
        {t('account.export')}
      </Button>
      <Button
        variant="danger"
        onPress={() => {
          setEmail('');
          setOpen(true);
        }}
      >
        {t('account.delete')}
      </Button>
      <Dialog
        title={t('account.delete')}
        isOpen={open}
        onOpenChange={setOpen}
        actions={
          <>
            <Button
              onPress={() => {
                setOpen(false);
              }}
            >
              {t('editor.cancel')}
            </Button>
            <Button
              variant="danger"
              isDisabled={email !== account.email}
              onPress={() => {
                void attempt(async () => {
                  await unwrap(api.account.deleteAccount({ confirmEmail: email }));
                  setOpen(false);
                });
              }}
            >
              {t('account.delete')}
            </Button>
          </>
        }
      >
        <p style={{ marginBlockStart: 0 }}>
          {t('account.deleteHelp', { email: account.email ?? '' })}
        </p>
        <TextField label={t('account.deleteConfirm')} value={email} onChange={setEmail} />
      </Dialog>
    </div>
  );
}

function SignedIn({ account }: { readonly account: AccountState }): ReactNode {
  return (
    <>
      <p style={{ margin: 0 }}>{t('account.signedInAs', { email: account.email ?? '' })}</p>
      <div style={row}>
        <span style={quiet}>
          {account.syncing
            ? t('account.syncing')
            : account.lastSyncAt === null
              ? t('account.notSynced')
              : t('account.syncedAt', { at: when(account.lastSyncAt) })}
          {account.pending > 0 && ` · ${t('account.pending', { count: account.pending })}`}
        </span>
        <Button onPress={() => void attempt(() => unwrap(api.account.syncNow({})))}>
          {t('account.syncNow')}
        </Button>
      </div>
      <Issues account={account} />
      <Devices />
      <OtherExtensions />
      <Danger account={account} />
    </>
  );
}

function LocalAccount(): ReactNode {
  return (
    <>
      <p style={{ margin: 0 }}>{t('account.localNow')}</p>
      <p style={quiet}>{t('account.localHelp')}</p>
      <div style={row}>
        <Button
          variant="primary"
          onPress={() => void attempt(() => unwrap(api.account.device({ op: 'localToGate' })))}
        >
          {t('account.moveRemote')}
        </Button>
      </div>
    </>
  );
}

export function AccountSection(): ReactNode {
  const account = useAccount();
  if (account === undefined) return null;
  if (account.device?.mode === 'local') {
    return (
      <section style={{ display: 'grid', gap: 8 }}>
        <h2 style={{ fontSize: 15, margin: 0 }}>{t('account.title')}</h2>
        <LocalAccount />
      </section>
    );
  }
  return (
    <section style={{ display: 'grid', gap: 8 }}>
      <h2 style={{ fontSize: 15, margin: 0 }}>{t('account.title')}</h2>
      {account.error !== null && <InlineMessage tone="warning">{account.error}</InlineMessage>}
      {account.phase === 'signedIn' ? (
        <SignedIn account={account} />
      ) : account.phase === 'choose' ? (
        <Choose account={account} />
      ) : (
        <SignIn account={account} />
      )}
    </section>
  );
}
