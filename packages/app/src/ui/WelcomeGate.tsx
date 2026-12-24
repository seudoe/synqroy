import { useState, type ReactNode } from 'react';
import { Button, InlineMessage, TextField } from '@synqroy/ui-kit';
import { attempt } from './actions.js';
import { api, unwrap } from './api.js';
import { Choose, useAccount } from './AccountSection.js';
import { t } from './i18n.js';

/**
 * Desktop only: shown until the person has picked a local or a remote account. It cannot be closed
 * and nothing else can be used meanwhile.
 */
export function WelcomeGate(): ReactNode {
  const account = useAccount();
  const [server, setServer] = useState('');
  if (account?.device?.mode !== 'none') return null;
  const waiting = account.phase === 'signingIn';
  const choosing = account.phase === 'choose';
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('gate.title')}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        display: 'grid',
        placeItems: 'center',
        background: 'var(--color-bg, #111)',
      }}
    >
      <div style={{ display: 'grid', gap: 12, width: 'min(460px, 92vw)' }}>
        <h1 style={{ margin: 0, fontSize: 20 }}>{t('gate.title')}</h1>
        {account.error !== null && <InlineMessage tone="warning">{account.error}</InlineMessage>}
        {choosing ? (
          <Choose account={account} />
        ) : waiting ? (
          <>
            <p style={{ margin: 0 }}>{t('account.waiting')}</p>
            <p style={{ margin: 0, fontSize: 12, opacity: 0.75 }}>{t('account.waitingHelp')}</p>
            <div>
              <Button onPress={() => void attempt(() => unwrap(api.account.cancelSignIn({})))}>
                {t('editor.cancel')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p style={{ margin: 0, opacity: 0.85 }}>
              {account.device.localExists ? t('gate.introCopy') : t('gate.intro')}
            </p>
            <TextField
              label={t('account.server')}
              value={server === '' ? account.server : server}
              onChange={setServer}
            />
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button
                variant="primary"
                onPress={() =>
                  void attempt(() =>
                    unwrap(api.account.signIn({ server: server === '' ? account.server : server })),
                  )
                }
              >
                {t('gate.remote')}
              </Button>
              <Button
                onPress={() => void attempt(() => unwrap(api.account.device({ op: 'useLocal' })))}
              >
                {account.device.localExists ? t('gate.localBack') : t('gate.local')}
              </Button>
            </div>
            <p style={{ margin: 0, fontSize: 12, opacity: 0.75 }}>{t('gate.help')}</p>
          </>
        )}
      </div>
    </div>
  );
}
