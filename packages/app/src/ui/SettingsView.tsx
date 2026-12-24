import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Button, InlineMessage, JsonSchemaForm, TextField, type JsonObject } from '@synqroy/ui-kit';
import { AccountSection } from './AccountSection.js';
import { api } from './api.js';
import { AssistantSettings } from './AssistantSettings.js';
import { CaptureSettings } from './CaptureSettings.js';
import { ExtensionPlacesSettings } from './ExtensionPlacesSettings.js';
import { attempt } from './actions.js';
import { COMMANDS, conflicts, shortcutOverrides } from './commands.js';
import { t } from './i18n.js';
import { saveSetting, useSettings } from './queries.js';
import { fromForm, settingsSchema, toForm, validZone } from './settingsModel.js';
import {
  followScroll,
  groupId,
  SettingsNav,
  settingsGroups,
  useSettingsGroup,
  type SettingsGroup,
} from './SettingsNav.js';

function Shortcuts(): ReactNode {
  const flat = useSettings().data ?? {};
  const overrides = shortcutOverrides(flat);
  const [filter, setFilter] = useState('');
  const rows = COMMANDS.filter((c) => c.label.toLowerCase().includes(filter.toLowerCase()));
  const save = (id: string, value: string): void => {
    const next = Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== id));
    if (value.trim() !== '') next[id] = value.trim();
    void attempt(() => saveSetting('keybindings', next), t('settings.saveFailed'));
  };
  return (
    <section style={{ display: 'grid', gap: 8 }}>
      <h2 style={{ fontSize: 15, margin: 0 }}>{t('settings.shortcuts')}</h2>
      <TextField label={t('settings.shortcutsFilter')} value={filter} onChange={setFilter} />
      <p style={{ margin: 0, fontSize: 12, opacity: 0.75 }}>{t('settings.shortcutsHelp')}</p>
      {rows.map((c) => {
        const current = overrides[c.id] ?? c.shortcut ?? '';
        const clash = current === '' ? [] : conflicts(c.id, current, overrides);
        return (
          <div
            key={c.id}
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 180px',
              gap: 8,
              alignItems: 'start',
            }}
          >
            <span>{c.label}</span>
            <div>
              <TextField
                label={c.label}
                value={current}
                onChange={(v) => {
                  save(c.id, v === (c.shortcut ?? '') ? '' : v);
                }}
              />
              {clash.length > 0 && (
                <InlineMessage tone="warning">
                  {t('settings.shortcutClash', { with: clash.join(', ') })}
                </InlineMessage>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}

export function SettingsView(): ReactNode {
  const flat = useSettings().data;
  const schema = useMemo(() => settingsSchema(), []);
  const value = useMemo(() => toForm(flat ?? {}), [flat]);
  const zone = (value.general as JsonObject).zone;
  const badZone = typeof zone === 'string' && zone !== '' && !validZone(zone);

  const onChange = (next: unknown): void => {
    const changes = fromForm(next as JsonObject);
    void attempt(async () => {
      for (const [key, v] of Object.entries(changes)) {
        if (JSON.stringify(v) === JSON.stringify(flat?.[key])) continue;
        await saveSetting(key, v);
      }
    }, t('settings.saveFailed'));
  };

  /** One group of the generated form, saving into the whole value. */
  const form = (key: string): ReactNode => {
    const property = schema.properties?.[key];
    if (property === undefined) return null;
    return (
      <JsonSchemaForm
        schema={{ type: 'object', properties: { [key]: property } }}
        value={{ [key]: value[key] ?? {} }}
        onChange={(next) => {
          onChange({ ...value, ...(next as JsonObject) });
        }}
      />
    );
  };

  const groups: Readonly<Record<SettingsGroup, () => ReactNode>> = {
    account: () => <AccountSection />,
    assistant: () => <AssistantSettings />,
    capture: () => <CaptureSettings />,
    general: () => (
      <>
        {form('general')}
        {badZone && <InlineMessage tone="danger">{t('settings.zoneInvalid')}</InlineMessage>}
      </>
    ),
    appearance: () => form('appearance'),
    calendar: () => form('calendar'),
    alerts: () => form('alerts'),
    extensions: () => <ExtensionPlacesSettings />,
    shortcuts: () => (
      <>
        <Shortcuts />
        <div>
          <Button
            variant="secondary"
            onPress={() => {
              void attempt(async () => {
                await saveSetting('keybindings', {});
              });
            }}
          >
            {t('settings.resetShortcuts')}
          </Button>
        </div>
      </>
    ),
  };

  // The screen opens at the top, whatever was marked last time.
  useEffect(() => {
    useSettingsGroup.setState({ current: 'account' });
  }, []);

  return (
    <div style={{ display: 'flex', blockSize: '100%', minBlockSize: 0 }}>
      <div
        style={{
          flex: '0 0 200px',
          overflow: 'auto',
          borderInlineEnd: '1px solid color-mix(in srgb, currentColor 12%, transparent)',
        }}
      >
        <SettingsNav />
      </div>
      <div
        onScroll={(e) => {
          followScroll(e.currentTarget);
        }}
        style={{
          padding: 24,
          // Room under the last group, so it too can be scrolled up to the top.
          paddingBlockEnd: '60vh',
          display: 'grid',
          alignContent: 'start',
          gap: 32,
          // Hidden form inputs are positioned absolutely; without this they stretch the window.
          position: 'relative',
          overflow: 'auto',
          flex: 1,
          minInlineSize: 0,
          blockSize: '100%',
          boxSizing: 'border-box',
        }}
      >
        <h1 style={{ fontSize: 18, margin: 0 }}>{t('nav.settings')}</h1>
        {settingsGroups(api.platform).map((group) => (
          <div
            key={group}
            id={groupId(group)}
            style={{ display: 'grid', gap: 8, maxInlineSize: 592 }}
          >
            {groups[group]()}
          </div>
        ))}
      </div>
    </div>
  );
}
