/**
 * The groups of the settings screen. A column beside the screen lists them; the screen shows them
 * one after another: choosing a name scrolls there, and scrolling marks the name you are reading.
 */
import type { ReactNode } from 'react';
import { create } from 'zustand';
import { api } from './api.js';
import { SidebarNav } from './SidebarNav.js';
import { t, type AppMessageKey } from './i18n.js';

export type SettingsGroup =
  | 'account'
  | 'assistant'
  | 'capture'
  | 'general'
  | 'appearance'
  | 'calendar'
  | 'alerts'
  | 'extensions'
  | 'shortcuts';

const TITLES: Readonly<Record<SettingsGroup, AppMessageKey>> = {
  account: 'account.title',
  assistant: 'ai.settings',
  capture: 'capture.settings',
  general: 'settings.general',
  appearance: 'settings.appearance',
  calendar: 'settings.calendar',
  alerts: 'settings.alerts',
  extensions: 'settings.extensions',
  shortcuts: 'settings.shortcuts',
};

/** In the order they appear on the screen. The browser cannot capture the screen. */
export const settingsGroups = (platform: string): readonly SettingsGroup[] =>
  (Object.keys(TITLES) as SettingsGroup[]).filter((g) => g !== 'capture' || platform !== 'web');

export const useSettingsGroup = create<{ current: SettingsGroup }>(() => ({ current: 'account' }));

export const groupId = (group: SettingsGroup): string => `settings-${group}`;

/** How far below the top of the screen a group counts as the one being read. */
const READING_LINE = 96;

/** Marks the last group whose heading has passed the reading line. */
export function followScroll(screen: HTMLElement): void {
  const line = screen.getBoundingClientRect().top + READING_LINE;
  let current: SettingsGroup = 'account';
  for (const group of settingsGroups(api.platform)) {
    const top = document.getElementById(groupId(group))?.getBoundingClientRect().top;
    if (top !== undefined && top <= line) current = group;
  }
  useSettingsGroup.setState({ current });
}

function show(group: SettingsGroup): void {
  useSettingsGroup.setState({ current: group });
  const section = document.getElementById(groupId(group));
  const screen = section?.parentElement;
  if (!section || !screen) return;
  // Only the screen scrolls; scrollIntoView would drag the whole window along.
  const by = section.getBoundingClientRect().top - screen.getBoundingClientRect().top;
  screen.scrollTo({ top: screen.scrollTop + by - 16, behavior: 'smooth' });
}

export function SettingsNav(): ReactNode {
  const current = useSettingsGroup((s) => s.current);
  return (
    <SidebarNav
      title={t('nav.settings')}
      entries={settingsGroups(api.platform).map((id) => ({ id, label: t(TITLES[id]) }))}
      current={current}
      onSelect={show}
    />
  );
}
