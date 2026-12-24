/**
 * An extension’s page in the main view (prompt 15 §7), laid out like VS Code’s: who it is and every
 * action on top, then Details (its read me), Features, Changelog and Permissions.
 */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, InlineMessage, Tabs } from '@synqroy/ui-kit';
import {
  aboutOf,
  CAPABILITY_INFO,
  ManifestSchema,
  type Capability,
  type ExtensionAbout,
} from '@synqroy/protocol';
import type { MarketDetail } from '@synqroy/api-client';
import type { ExtensionInfoDto } from '../ipc/index.js';
import { api, unwrap } from './api.js';
import { attempt, notify } from './actions.js';
import { useExtensionLogos } from './extensionLogos.js';
import { Reviews } from './ExploreView.js';
import { ExtensionSettings } from './extensionUi.js';
import { incompatibility } from '../extensions/compat.js';
import { KEY, PermissionsPanel, refresh, UninstallButton } from './ExtensionsView.js';
import { t } from './i18n.js';
import { askConsent } from './installFlow.js';
import { Markdown } from './Markdown.js';

const row = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } as const;
const faint = { opacity: 0.7 } as const;
const STAR = '★';

const storeAbout = (detail: MarketDetail | undefined): ExtensionAbout | undefined => {
  const parsed = ManifestSchema.safeParse(detail?.manifest);
  return parsed.success ? aboutOf(parsed.data) : undefined;
};

const day = (at: number): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(at);

function Rating(props: { readonly average: number | null; readonly count: number }): ReactNode {
  const { count } = props;
  const stars = props.average === null ? 0 : Math.round(props.average);
  return (
    <span role="img" aria-label={t('ext.rated', { stars, count })} style={row}>
      <span aria-hidden style={{ letterSpacing: 2 }}>
        {[1, 2, 3, 4, 5].map((n) => (
          <span
            key={n}
            style={{ color: n <= stars ? '#f5a623' : 'inherit', opacity: n <= stars ? 1 : 0.3 }}
          >
            {STAR}
          </span>
        ))}
      </span>
      <span aria-hidden>{t('ext.ratingCount', { count })}</span>
    </span>
  );
}

function Actions(props: {
  readonly ext: ExtensionInfoDto | undefined;
  readonly detail: MarketDetail | undefined;
}): ReactNode {
  const { ext, detail } = props;
  const act = (run: () => Promise<unknown>): void => {
    void attempt(async () => {
      await run();
      refresh();
    }, t('ext.failed'));
  };
  const get = (id: string): void => {
    act(async () => {
      askConsent((await unwrap(api.extensions.storeInstall({ id }))).pending);
    });
  };
  if (ext === undefined) {
    return detail === undefined ? null : (
      <div style={row}>
        <Button
          isDisabled={incompatibility(detail.engines) !== null}
          onPress={() => {
            get(detail.id);
          }}
        >
          {t('ext.install')}
        </Button>
      </div>
    );
  }
  const on = ext.status === 'active';
  return (
    <div style={row}>
      {detail !== undefined && detail.version !== ext.version && (
        <Button
          isDisabled={incompatibility(detail.engines) !== null}
          onPress={() => {
            get(ext.id);
          }}
        >
          {t('store.update', { version: detail.version })}
        </Button>
      )}
      <Button
        variant="secondary"
        isDisabled={!on && ext.incompatible !== null}
        onPress={() => {
          act(() => unwrap(api.extensions.setEnabled({ id: ext.id, enabled: !on })));
        }}
      >
        {on ? t('ext.disable') : t('ext.enable')}
      </Button>
      <UninstallButton ext={ext} />
      {ext.previousVersion !== null && (
        <Button
          variant="secondary"
          onPress={() => {
            act(() => unwrap(api.extensions.rollback({ id: ext.id })));
          }}
        >
          {t('ext.rollback', { version: ext.previousVersion })}
        </Button>
      )}
      {on &&
        ext.contributes.commands.map((c) => (
          <Button
            key={c.id}
            variant="secondary"
            onPress={() => {
              act(async () => {
                const r = await unwrap(api.extensions.runCommand({ id: ext.id, command: c.id }));
                if (!r.ran) notify({ title: t('ext.notRun') });
              });
            }}
          >
            {t('ext.run', { title: c.title })}
          </Button>
        ))}
    </div>
  );
}

function Fact({ name, value }: { readonly name: string; readonly value: string }): ReactNode {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '7rem minmax(0, 1fr)', gap: 8 }}>
      <dt style={faint}>{name}</dt>
      <dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{value}</dd>
    </div>
  );
}

function Group({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section style={{ borderBlockEnd: '1px solid #8883', paddingBlockEnd: 12 }}>
      <h2 style={{ fontSize: 15, marginBlock: '0 8px' }}>{title}</h2>
      {children}
    </section>
  );
}

/** The column beside the read me. */
function Facts(props: {
  readonly id: string;
  readonly version: string;
  readonly detail: MarketDetail | undefined;
  readonly about: ExtensionAbout | undefined;
}): ReactNode {
  const { detail, about } = props;
  const list = { margin: 0, display: 'grid', gap: 4, fontSize: 13 } as const;
  return (
    <aside style={{ display: 'grid', gap: 12, alignContent: 'start', flex: '0 1 17rem' }}>
      <Group title={t('ext.info.installation')}>
        <dl style={list}>
          <Fact name={t('ext.info.identifier')} value={props.id} />
          <Fact name={t('ext.info.version')} value={props.version} />
          {detail?.size !== undefined && (
            <Fact
              name={t('ext.info.size')}
              value={t('ext.sizeKb', { size: Math.max(1, Math.round(detail.size / 1024)) })}
            />
          )}
        </dl>
      </Group>
      {detail !== undefined && (
        <Group title={t('ext.info.marketplace')}>
          <dl style={list}>
            {detail.publishedAt !== undefined && (
              <Fact name={t('ext.info.published')} value={day(detail.publishedAt)} />
            )}
            <Fact name={t('ext.info.updated')} value={day(detail.updatedAt)} />
          </dl>
        </Group>
      )}
      {about !== undefined && about.categories.length > 0 && (
        <Group title={t('ext.info.categories')}>
          <div style={row}>
            {about.categories.map((c) => (
              <span
                key={c}
                style={{ border: '1px solid #8886', borderRadius: 4, padding: '2px 8px' }}
              >
                {c}
              </span>
            ))}
          </div>
        </Group>
      )}
      {about !== undefined && (about.repository !== null || about.license !== null) && (
        <Group title={t('ext.info.resources')}>
          <dl style={list}>
            {about.repository !== null && /^https:/i.test(about.repository) && (
              <div>
                <a href={about.repository} target="_blank" rel="noreferrer noopener">
                  {t('ext.info.repository')}
                </a>
              </div>
            )}
            {about.license !== null && <Fact name={t('ext.info.license')} value={about.license} />}
          </dl>
        </Group>
      )}
    </aside>
  );
}

function Features(props: {
  readonly about: ExtensionAbout | undefined;
  readonly installed: ExtensionInfoDto | undefined;
}): ReactNode {
  const about = props.about;
  const nothing =
    about === undefined ||
    (about.commands.length === 0 &&
      about.views.length === 0 &&
      about.statusItems === 0 &&
      about.settings.length === 0);
  if (nothing) return <p style={faint}>{t('ext.noFeatures')}</p>;
  const heading = { fontSize: 15, marginBlockEnd: 4 } as const;
  return (
    <div>
      {about.views.length > 0 && (
        <>
          <h2 style={heading}>{t('ext.featureViews')}</h2>
          <ul>
            {about.views.map((v, i) => (
              <li key={i}>{[v.title, t(`ext.place.${v.location}`)].join(' · ')}</li>
            ))}
          </ul>
        </>
      )}
      {about.commands.length > 0 && (
        <>
          <h2 style={heading}>{t('ext.featureCommands')}</h2>
          <ul>
            {about.commands.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </>
      )}
      {about.statusItems > 0 && <p>{t('ext.featureStatus', { count: about.statusItems })}</p>}
      {/* Once installed, the settings have a tab of their own. */}
      {about.settings.length > 0 && props.installed === undefined && (
        <>
          <h2 style={heading}>{t('ext.settings')}</h2>
          <ul>
            {about.settings.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** Before installing: what it will ask for. */
function Asked({ about }: { readonly about: ExtensionAbout | undefined }): ReactNode {
  if (about === undefined) return null;
  if (about.required.length + about.optional.length + about.origins.length === 0) {
    return <p style={faint}>{t('ext.noPermissions')}</p>;
  }
  const group = (title: string, caps: readonly string[]): ReactNode =>
    caps.length === 0 ? null : (
      <>
        <h2 style={{ fontSize: 15 }}>{title}</h2>
        <ul>
          {caps.map((c) => (
            <li key={c}>
              <strong>{CAPABILITY_INFO[c as Capability].title}</strong>
              <div style={faint}>{CAPABILITY_INFO[c as Capability].description}</div>
            </li>
          ))}
        </ul>
      </>
    );
  return (
    <div>
      {group(t('ext.required'), about.required)}
      {group(t('ext.optional'), about.optional)}
      {about.origins.length > 0 && (
        <>
          <h2 style={{ fontSize: 15 }}>{t('ext.websites')}</h2>
          <ul>
            {about.origins.map((o) => (
              <li key={o}>{o}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function ExtensionPage({ id }: { readonly id: string }): ReactNode {
  const list = useQuery({
    queryKey: KEY,
    queryFn: () => unwrap(api.extensions.list({})),
    refetchInterval: 3000,
  });
  const status = useQuery({
    queryKey: [...KEY, 'store-status'],
    queryFn: () => unwrap(api.extensions.storeStatus({})),
    refetchInterval: 5000,
  });
  const store = useQuery({
    queryKey: ['store', id],
    queryFn: () => unwrap(api.extensions.storeDetail({ id })),
    retry: false,
  });
  const ext = list.data?.find((e) => e.id === id);
  const docs = useQuery({
    queryKey: [...KEY, id, 'docs', ext?.version],
    queryFn: () => unwrap(api.extensions.docs({ id })),
    enabled: ext !== undefined,
  });
  const [tab, setTab] = useState('details');
  const logo = useExtensionLogos([ext === undefined ? undefined : id]).get(id)?.logo;
  const detail = store.data;
  const name = ext?.name ?? detail?.name;
  if (name === undefined) {
    return store.error === null ? null : (
      <div style={{ padding: 16 }}>
        <InlineMessage tone="danger">{store.error.message}</InlineMessage>
      </div>
    );
  }
  const about = ext?.about ?? storeAbout(detail);
  const version = ext?.version ?? detail?.version ?? '';
  const readme = (ext === undefined ? detail?.readme : docs.data?.readme) ?? '';
  const changelog = (ext === undefined ? detail?.changelog : docs.data?.changelog) ?? '';
  const revoked = status.data?.revoked.find((r) => r.id === id)?.reason;
  const waiting = status.data?.waiting.find((w) => w.id === id)?.version;
  return (
    <div style={{ padding: 24, display: 'grid', gap: 16, alignContent: 'start' }}>
      <header style={{ display: 'flex', gap: 24 }}>
        <div
          aria-hidden
          style={{
            flex: '0 0 auto',
            inlineSize: 96,
            blockSize: 96,
            borderRadius: 16,
            display: 'grid',
            placeItems: 'center',
            fontSize: 44,
            background: 'color-mix(in oklab, currentColor 10%, transparent)',
          }}
        >
          {logo === undefined || logo === null ? (
            name.slice(0, 1).toUpperCase()
          ) : (
            <img
              src={logo}
              alt=""
              style={{ inlineSize: 64, blockSize: 64, objectFit: 'contain' }}
            />
          )}
        </div>
        <div style={{ display: 'grid', gap: 8, minInlineSize: 0 }}>
          <h1 style={{ margin: 0, fontSize: 26 }}>{name}</h1>
          <div style={{ ...row, gap: 16 }}>
            <strong>{id.split('.')[0]}</strong>
            {detail !== undefined && (
              <>
                <span>{t('ext.downloads', { count: detail.installs })}</span>
                <Rating average={detail.rating} count={detail.reviews} />
              </>
            )}
            {ext !== undefined && <span style={faint}>{t(`ext.status.${ext.status}`)}</span>}
          </div>
          <p style={{ margin: 0 }}>{ext?.description ?? detail?.description}</p>
          <Actions ext={ext} detail={detail} />
        </div>
      </header>
      {revoked !== undefined && (
        <InlineMessage tone="danger">{t('store.revoked', { reason: revoked })}</InlineMessage>
      )}
      {(ext?.incompatible ?? incompatibility(detail?.engines)) !== null && (
        <InlineMessage tone="warning">
          {t(
            (ext?.incompatible ?? incompatibility(detail?.engines)) === 'older-extension'
              ? 'ext.tooOld'
              : 'ext.needsNewerLong',
          )}
        </InlineMessage>
      )}
      {waiting !== undefined && (
        <InlineMessage tone="warning">{t('store.waiting', { version: waiting })}</InlineMessage>
      )}
      <Tabs
        label={t('ext.tabs')}
        selectedId={tab}
        onSelectionChange={setTab}
        tabs={[
          {
            id: 'details',
            label: t('ext.tab.details'),
            content: (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 32, paddingBlock: 16 }}>
                <div style={{ flex: '1 1 24rem', minInlineSize: 0, display: 'grid', gap: 24 }}>
                  {readme === '' ? (
                    <p style={faint}>{t('ext.noReadme')}</p>
                  ) : (
                    <Markdown source={readme} />
                  )}
                  {detail !== undefined && <Reviews detail={detail} />}
                </div>
                <Facts id={id} version={version} detail={detail} about={about} />
              </div>
            ),
          },
          ...(ext !== undefined && about !== undefined && about.settings.length > 0
            ? [
                {
                  id: 'settings',
                  label: t('ext.settings'),
                  content: <ExtensionSettings id={ext.id} />,
                },
              ]
            : []),
          {
            id: 'features',
            label: t('ext.tab.features'),
            content: <Features about={about} installed={ext} />,
          },
          {
            id: 'changelog',
            label: t('ext.tab.changelog'),
            content:
              changelog === '' ? (
                <p style={faint}>{t('ext.noChangelog')}</p>
              ) : (
                <Markdown source={changelog} />
              ),
          },
          {
            id: 'permissions',
            label: t('ext.permissions'),
            content:
              ext === undefined ? (
                <Asked about={about} />
              ) : (
                <PermissionsPanel key={ext.id} ext={ext} />
              ),
          },
        ]}
      />
    </div>
  );
}
