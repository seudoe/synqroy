/**
 * Capabilities with the plain-language text the consent dialogs show (prompt 06 §3.1). The ids
 * come from core (`CAPABILITIES`), because the ACL engine uses them as its ceiling.
 */
import { CAPABILITIES, type Capability } from '@synqroy/core';

export { CAPABILITIES, type Capability };

export type RiskLevel = 'low' | 'medium' | 'high';

export interface CapabilityInfo {
  readonly title: string;
  readonly description: string;
  readonly risk: RiskLevel;
  /** One sentence for the install dialog ("This extension can …"). */
  readonly consent: string;
}

export const CAPABILITY_INFO: Readonly<Record<Capability, CapabilityInfo>> = {
  'items.discover': {
    title: 'Know that items exist',
    description: 'See that items exist in folders you grant, without any details.',
    risk: 'low',
    consent: 'know that items exist (no details)',
  },
  'items.availability': {
    title: 'See when you are busy',
    description: 'See the times of your items and whether they block your time, not their titles.',
    risk: 'medium',
    consent: 'see when you are busy, without titles',
  },
  'items.read.basic': {
    title: 'Read item titles and times',
    description: 'Read titles, times, type, status and priority of items in folders you grant.',
    risk: 'high',
    consent: 'read the titles and times of items in folders you choose',
  },
  'items.read.full': {
    title: 'Read everything in items',
    description: 'Read every field of items in folders you grant, including notes and locations.',
    risk: 'high',
    consent: 'read every detail of items in folders you choose',
  },
  'items.create': {
    title: 'Create items',
    description: 'Add new items to folders you grant.',
    risk: 'medium',
    consent: 'add new items',
  },
  'items.update': {
    title: 'Edit items',
    description: 'Change items it can read in folders you grant.',
    risk: 'high',
    consent: 'edit items it can read',
  },
  'items.delete': {
    title: 'Delete items',
    description: 'Move items it can read to the Trash.',
    risk: 'high',
    consent: 'move items to the Trash',
  },
  'items.move': {
    title: 'Move items',
    description: 'Move items between folders you grant.',
    risk: 'medium',
    consent: 'move items between folders',
  },
  'items.lock': {
    title: 'Lock its own events',
    description:
      'Stop you from editing the time and details of events it creates, so they stay correct. You can still delete them, set reminders or make a copy.',
    risk: 'medium',
    consent: 'prevent you from editing events it creates',
  },
  'items.provide': {
    title: 'Provide events',
    description:
      'Show its own events in your calendar. They stay on this device, only it can edit them, and they go when you uninstall it.',
    risk: 'medium',
    consent: 'show events of its own, kept on this device, that only it can edit',
  },
  'directories.manage': {
    title: 'Manage folders',
    description: 'Create, rename and move folders inside its own folder or folders you grant.',
    risk: 'medium',
    consent: 'create and organise folders',
  },
  'alerts.manage': {
    title: 'Manage alerts',
    description: 'Add and change alerts on items it can edit.',
    risk: 'medium',
    consent: 'add alerts to items',
  },
  'notifications.show': {
    title: 'Show notifications',
    description: 'Show system notifications, limited to one per minute.',
    risk: 'low',
    consent: 'show notifications',
  },
  network: {
    title: 'Use the internet',
    description: 'Contact only the websites listed in its manifest, and only the ones you approve.',
    risk: 'high',
    consent: 'contact the websites listed below',
  },
  'scheduler.background': {
    title: 'Run in the background',
    description: 'Run on a schedule while Synqroy is in the tray.',
    risk: 'low',
    consent: 'run in the background on a schedule',
  },
  storage: {
    title: 'Store its own data',
    description:
      'Keep a small amount of its own data: a cache on this device, and notes about you (like what you joined) that stay with your account.',
    risk: 'low',
    consent: 'store its own settings',
  },
  secrets: {
    title: 'Keep secrets',
    description: 'Keep tokens and keys encrypted on this device.',
    risk: 'medium',
    consent: 'keep encrypted tokens on this device',
  },
  'auth.oauth': {
    title: 'Sign in to services',
    description:
      'Ask you to sign in to an online service. The extension, not Synqroy, receives access.',
    risk: 'high',
    consent: 'ask you to sign in to an online service',
  },
  'views.main': {
    title: 'Show a main view',
    description: 'Show its own page in the main area.',
    risk: 'low',
    consent: 'show its own page in the main area',
  },
  'views.sidebar': {
    title: 'Show a sidebar panel',
    description: 'Show its own panel in the sidebar.',
    risk: 'low',
    consent: 'show its own panel in the sidebar',
  },
  commands: {
    title: 'Add commands',
    description: 'Add commands to the palette and menus.',
    risk: 'low',
    consent: 'add commands to the palette',
  },
  'attachments.read': {
    title: 'Read attachments',
    description: 'Read files attached to items it can read in full. Reserved: not available yet.',
    risk: 'high',
    consent: 'read attachments',
  },
  'ai.invoke': {
    title: 'Use the AI assistant',
    description: 'Send text to the AI service. It counts against your AI allowance.',
    risk: 'high',
    consent: 'send text to the AI service',
  },
};

/** Capabilities a v1 host does not offer yet. Manifests may declare them only as optional. */
export const RESERVED_CAPABILITIES: readonly Capability[] = ['attachments.read'];
