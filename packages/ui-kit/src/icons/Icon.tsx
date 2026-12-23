import type { Availability, Priority, SemanticType } from '@synqroy/core';
import {
  AlarmClock,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  Calendar,
  CalendarClock,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  Clock,
  CloudOff,
  Copy,
  CopyMinus,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  Filter,
  Flag,
  Folder,
  FolderOpen,
  GripVertical,
  Info,
  Keyboard,
  LayoutGrid,
  List,
  ListChecks,
  LoaderCircle,
  Lock,
  type LucideIcon,
  Minus,
  Moon,
  MoreHorizontal,
  Move,
  NotebookPen,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  Palette,
  Puzzle,
  RefreshCw,
  Repeat,
  Route,
  Search,
  Settings,
  Sparkles,
  Sun,
  Trash2,
  TriangleAlert,
  Undo2,
  User,
  X,
  Menu,
  Mic,
  Pin,
  Square,
} from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';
import {
  AvailabilityBusy,
  AvailabilityFree,
  AvailabilityTentative,
  AvailabilityUnavailable,
  type GlyphProps,
  PriorityCritical,
  PriorityHigh,
  PriorityLow,
  PriorityNormal,
  ShapeInterval,
  ShapeMoment,
  ShapePeriod,
  FolderFilled,
  FolderOpenFilled,
  Gmail,
  GoogleCalendar,
} from './glyphs.js';
import styles from './icon.module.css';

/** General-purpose icons (Lucide, ISC licence). */
const UI_ICONS = {
  'alarm-clock': AlarmClock,
  'arrow-down': ArrowDown,
  'arrow-left': ArrowLeft,
  'arrow-right': ArrowRight,
  'arrow-up': ArrowUp,
  bell: Bell,
  calendar: Calendar,
  'calendar-days': CalendarDays,
  check: Check,
  'chevron-down': ChevronDown,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevron-up': ChevronUp,
  'circle-alert': CircleAlert,
  'circle-check': CircleCheck,
  clock: Clock,
  'cloud-off': CloudOff,
  'collapse-all': CopyMinus,
  copy: Copy,
  'external-link': ExternalLink,
  eye: Eye,
  'eye-off': EyeOff,
  file: File,
  filter: Filter,
  folder: Folder,
  'folder-open': FolderOpen,
  grip: GripVertical,
  info: Info,
  keyboard: Keyboard,
  'layout-grid': LayoutGrid,
  menu: Menu,
  mic: Mic,
  list: List,
  loader: LoaderCircle,
  lock: Lock,
  minus: Minus,
  moon: Moon,
  more: MoreHorizontal,
  move: Move,
  'panel-bottom': PanelBottom,
  'panel-left': PanelLeft,
  'panel-right': PanelRight,
  pencil: Pencil,
  pin: Pin,
  plus: Plus,
  palette: Palette,
  puzzle: Puzzle,
  refresh: RefreshCw,
  repeat: Repeat,
  search: Search,
  send: ArrowUp,
  settings: Settings,
  sparkles: Sparkles,
  stop: Square,
  sun: Sun,
  trash: Trash2,
  'triangle-alert': TriangleAlert,
  undo: Undo2,
  user: User,
  x: X,
} as const satisfies Record<string, LucideIcon>;

/** Domain glyphs: one per semantic type, temporal shape, availability and priority level. */
const DOMAIN_GLYPHS = {
  'type-event': CalendarClock,
  'type-deadline': Flag,
  'type-task': CircleCheck,
  'type-tracker': Route,
  'type-log': NotebookPen,
  'type-reminder': Bell,
  'shape-moment': ShapeMoment,
  'shape-interval': ShapeInterval,
  'shape-period': ShapePeriod,
  'availability-busy': AvailabilityBusy,
  'availability-free': AvailabilityFree,
  'availability-tentative': AvailabilityTentative,
  'availability-unavailable': AvailabilityUnavailable,
  'priority-1': PriorityLow,
  'priority-2': PriorityNormal,
  'priority-3': PriorityHigh,
  'priority-4': PriorityCritical,
  'list-checks': ListChecks,
  'folder-filled': FolderFilled,
  'folder-open-filled': FolderOpenFilled,
  gmail: Gmail,
  'google-calendar': GoogleCalendar,
} as const satisfies Record<string, ComponentType<GlyphProps>>;

const ICONS: Readonly<Record<IconName, ComponentType<GlyphProps>>> = {
  ...UI_ICONS,
  ...DOMAIN_GLYPHS,
};

export type IconName = keyof typeof UI_ICONS | keyof typeof DOMAIN_GLYPHS;
export const ICON_NAMES = Object.keys(ICONS) as readonly IconName[];

/** Fixed size scale (rem, so icons follow zoom and text scaling). */
export type IconSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export interface IconProps {
  readonly name: IconName;
  readonly size?: IconSize | undefined;
  /**
   * Accessible name. Without it the icon is decorative (`aria-hidden`), which is right whenever
   * text next to it already says the same thing.
   */
  readonly label?: string | undefined;
  readonly className?: string | undefined;
}

/** The one icon component of the kit. */
export function Icon({ name, size = 'md', label, className }: IconProps): ReactNode {
  const Glyph = ICONS[name];
  const cls = [styles.icon, styles[size], className].filter(Boolean).join(' ');
  return label === undefined ? (
    <Glyph className={cls} aria-hidden focusable={false} />
  ) : (
    <Glyph className={cls} role="img" aria-label={label} focusable={false} />
  );
}

/** Glyph name of a semantic type. */
export const typeGlyph = (t: SemanticType): IconName => `type-${t}`;

/** Glyph name of an availability. */
export const availabilityGlyph = (a: Availability): IconName => `availability-${a}`;

const DOMAIN_PRIORITY = {
  1: 'priority-1',
  2: 'priority-2',
  3: 'priority-3',
  4: 'priority-4',
} as const satisfies Record<Exclude<Priority, 0>, IconName>;

/** Glyph name of a priority, or undefined for 0 (none: nothing is drawn). */
export const priorityGlyph = (p: Priority): IconName | undefined =>
  p === 0 ? undefined : DOMAIN_PRIORITY[p];

/** Glyph name of a temporal shape. */
export const shapeGlyph = (s: 'moment' | 'interval' | 'calendar_period'): IconName =>
  s === 'calendar_period' ? 'shape-period' : `shape-${s}`;
