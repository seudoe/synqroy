/**
 * The Extensions tab (prompt 15 §7): a search box over the installed extensions and the store.
 * Choosing one opens its page in the main view; the sidebar stays as it is.
 */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, IconButton, InlineMessage, TextField } from '@synqroy/ui-kit';
import { api, unwrap } from './api.js';
import { attempt, notify } from './actions.js';
import { useExtensionLogos } from './extensionLogos.js';
import { KEY, refresh } from './ExtensionsView.js';
import { incompatibility } from '../extensions/compat.js';
import { pickPackage } from './installFlow.js';
import { t } from './i18n.js';
import { openPage } from './layoutActions.js';
import { ViewBox } from './viewBox.js';

const groupTitle = {
  margin: 0,
  padding: '8px 12px 4px',
  font: 'var(--font-section)',
  textTransform: 'uppercase',
  letterSpacing: '0.06em',
  opacity: 0.8,
} as const;
const entry = {
  all: 'unset',
  cursor: 'pointer',
  display: 'grid',
  gap: 2,
  padding: '6px 12px',
  inlineSize: '100%',
  boxSizing: 'border-box',
} as const;
const faint = { opacity: 0.7, fontSize: 12 } as const;
const divide = (last: boolean) =>
  last ? {} : ({ borderBlockEnd: '1px solid var(--divider-subtle)' } as const);
const OPEN_KEY = 'synqroy.extensions.explore.open';

/** Whether the Explore list was left open; open the first time. */
function readOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== '0';
  } catch {
    return true;
  }
}
/** The publisher's name is the first part of an extension's id. */
const publisherOf = (id: string): string => id.split('.')[0] ?? id;

/** An extension's logo, or its first letter until it has one. */
function Logo({ logo, name }: { readonly logo: string | null | undefined; readonly name: string }) {
  const box = { inlineSize: 28, blockSize: 28, borderRadius: 6, flex: '0 0 auto' } as const;
  return logo === undefined || logo === null ? (
    <span
      aria-hidden
      style={{
        ...box,
        display: 'grid',
        placeItems: 'center',
        fontWeight: 600,
        background: 'color-mix(in oklab, currentColor 10%, transparent)',
      }}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  ) : (
    <img src={logo} alt="" style={{ ...box, objectFit: 'contain' }} />
  );
}

export function ExtensionsSidebar(): ReactNode {
  const [q, setQ] = useState('');
  const [exploreOpen, setExploreOpen] = useState(readOpen);
  const toggleExplore = (): void => {
    const next = !exploreOpen;
    setExploreOpen(next);
    try {
      localStorage.setItem(OPEN_KEY, next ? '1' : '0');
    } catch {
      // Not saved; it still works for this visit.
    }
  };
  const installed = useQuery({
    queryKey: KEY,
    queryFn: () => unwrap(api.extensions.list({})),
    refetchInterval: 3000,
  });
  const store = useQuery({
    queryKey: [...KEY, 'store-status'],
    queryFn: () => unwrap(api.extensions.storeStatus({})),
    refetchInterval: 5000,
  });
  const found = useQuery({
    queryKey: ['store', 'search', q],
    queryFn: () => unwrap(api.extensions.storeSearch({ q, category: '', sort: 'relevance' })),
    retry: false,
    placeholderData: (previous) => previous,
  });
  const needle = q.trim().toLowerCase();
  const mine = (installed.data ?? []).filter(
    (e) => needle === '' || e.name.toLowerCase().includes(needle) || e.id.includes(needle),
  );
  const logos = useExtensionLogos(mine.map((e) => e.id));
  const have = new Set((installed.data ?? []).map((e) => e.id));
  const market = (found.data?.extensions ?? []).filter((x) => !have.has(x.id));

  const check = (): void => {
    void attempt(async () => {
      await unwrap(api.extensions.storeStatus({ check: true }));
      refresh();
      notify({ title: t('store.checked') });
    }, t('ext.failed'));
  };
  const stopAll = (): void => {
    void attempt(async () => {
      for (const e of (installed.data ?? []).filter((x) => x.status === 'active')) {
        await unwrap(api.extensions.setEnabled({ id: e.id, enabled: false }));
      }
      await installed.refetch();
    }, t('ext.failed'));
  };

  return (
    <ViewBox
      title={t('ext.title')}
      actions={
        <>
          <IconButton
            icon="plus"
            label={t('ext.installZip')}
            onPress={() => {
              pickPackage('zip');
            }}
          />
          {store.data?.signedIn === true && (
            <IconButton icon="refresh" label={t('store.check')} onPress={check} />
          )}
        </>
      }
    >
      <div style={{ padding: '4px 12px 8px', display: 'grid', gap: 8 }}>
        <TextField
          label={t('ext.search')}
          value={q}
          onChange={setQ}
          maxLength={100}
          placeholder={t('ext.searchPlaceholder')}
        />
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {api.platform !== 'web' && (
            <Button
              variant="secondary"
              onPress={() => {
                pickPackage('folder');
              }}
            >
              {t('ext.installFolder')}
            </Button>
          )}
          {(installed.data ?? []).some((e) => e.status === 'active') && (
            <Button variant="secondary" onPress={stopAll}>
              {t('ext.stopAll')}
            </Button>
          )}
        </div>
      </div>
      <h3 style={groupTitle}>{t('ext.tabInstalled')}</h3>
      {mine.length === 0 && <p style={{ ...faint, padding: '0 12px' }}>{t('ext.none')}</p>}
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {mine.map((e, i) => (
          <li key={e.id} style={divide(i === mine.length - 1)}>
            <button
              type="button"
              style={{
                ...entry,
                gridTemplateColumns: 'auto 1fr',
                columnGap: 10,
                alignItems: 'center',
              }}
              onClick={() => {
                openPage(`extension:${e.id}`);
              }}
            >
              <Logo logo={logos.get(e.id)?.logo} name={e.name} />
              <span style={{ display: 'grid', gap: 2, minInlineSize: 0 }}>
                <strong>{e.name}</strong>
                <span style={faint}>
                  {t('ext.versionStatus', {
                    version: e.version,
                    status: t(`ext.status.${e.status}`),
                  })}
                  {!e.dev && ` · ${t('ext.by', { publisher: publisherOf(e.id) })}`}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <h3
        style={{
          ...groupTitle,
          borderBlockStart: '1px solid var(--divider-subtle)',
          marginBlockStart: 8,
        }}
      >
        <button
          type="button"
          aria-expanded={exploreOpen}
          onClick={toggleExplore}
          style={{
            all: 'unset',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            inlineSize: '100%',
            textTransform: 'inherit',
            letterSpacing: 'inherit',
          }}
        >
          <span aria-hidden>{exploreOpen ? '▾' : '▸'}</span>
          <span style={{ flex: 1 }}>{t('ext.tabExplore')}</span>
          {found.error === null && found.isSuccess && (
            <span style={{ ...faint, textTransform: 'none' }}>{String(market.length)}</span>
          )}
        </button>
      </h3>
      {exploreOpen && found.error !== null && (
        <div style={{ padding: '0 12px' }}>
          <InlineMessage tone="warning">{found.error.message}</InlineMessage>
        </div>
      )}
      {exploreOpen && found.error === null && found.isSuccess && market.length === 0 && (
        <p style={{ ...faint, padding: '0 12px' }}>{t('store.none')}</p>
      )}
      {exploreOpen && (
        <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {found.error === null &&
            market.map((x, i) => (
              <li key={x.id} style={divide(i === market.length - 1)}>
                <button
                  type="button"
                  style={entry}
                  onClick={() => {
                    openPage(`extension:${x.id}`);
                  }}
                >
                  <strong>{x.name}</strong>
                  <span style={faint}>{x.description}</span>
                  <span style={faint}>
                    {t('ext.byInstalls', { publisher: x.publisher, count: x.installs })}
                  </span>
                  {incompatibility(x.engines) !== null && (
                    <span style={faint}>{t('ext.needsNewer')}</span>
                  )}
                </button>
              </li>
            ))}
        </ul>
      )}
    </ViewBox>
  );
}
