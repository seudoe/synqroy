import { memo } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode, Ref } from 'react';
import { useI18n } from '../i18n/I18nProvider.js';
import { Icon } from '../icons/Icon.js';
import { cx } from '../utils/props.js';
import styles from './calendar.module.css';
import { EntryGlyphs, SpokenDetails, entryColorStyle, entryStateAttributes } from './EntryParts.js';
import { entryTitle, formatEntryTime } from './format.js';
import type { CalendarEntry } from './model.js';
import { useCalendarSettings } from './settings.js';
import { useHoverDetails } from './useHoverDetails.js';

export interface EventBlockProps {
  readonly entry: CalendarEntry;
  /** `tiny` (< 30 min): one line; `short`: title and time on one line; `regular`: stacked. */
  readonly size?: 'tiny' | 'short' | 'regular' | undefined;
  readonly continuesBefore?: boolean | undefined;
  readonly continuesAfter?: boolean | undefined;
  readonly isSelected?: boolean | undefined;
  /** Being dragged: drawn as a ghost while the preview shows the proposed time. */
  readonly isDragging?: boolean | undefined;
  readonly tabIndex?: number | undefined;
  /** `data-key` for roving focus in the views. */
  readonly focusKey?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly className?: string | undefined;
  readonly onPress?: ((entry: CalendarEntry) => void) | undefined;
  readonly onKeyDown?: ((e: KeyboardEvent<HTMLButtonElement>) => void) | undefined;
  readonly onPointerDown?: ((e: PointerEvent<HTMLButtonElement>) => void) | undefined;
  readonly ref?: Ref<HTMLButtonElement> | undefined;
}

/**
 * An entry in the time grid (prompt 03 §5.1). Title first, then the key time (UI guide §25.3),
 * state glyphs, and continuation arrows for entries crossing midnight. Its name is the visible
 * text plus hidden details: "Technical interview, 4:00 – 5:00 PM, Career / Internships, High
 * priority, Tentative". Short blocks keep a ≥ 24 px target (the layout's minimum height).
 */
export const EventBlock = memo(function EventBlock({
  entry,
  size = 'regular',
  continuesBefore = false,
  continuesAfter = false,
  isSelected = false,
  isDragging = false,
  tabIndex,
  focusKey,
  style,
  className,
  onPress,
  onKeyDown,
  onPointerDown,
  ref,
}: EventBlockProps): ReactNode {
  const { t, locale } = useI18n();
  const settings = useCalendarSettings();
  const hover = useHoverDetails(entry);
  const time = formatEntryTime(
    entry,
    { locale, zone: settings.zone, hourCycle: settings.hourCycle },
    t,
  );
  const continuation = [
    ...(continuesBefore ? [t('calendar.continuesBefore')] : []),
    ...(continuesAfter ? [t('calendar.continuesAfter')] : []),
  ];
  return (
    <>
      <button
        {...hover.handlers}
        ref={ref}
        type="button"
        className={cx(styles.block, className)}
        data-size={size}
        data-key={focusKey}
        data-entry-id={entry.id}
        data-selected={isSelected || undefined}
        data-dragging={isDragging || undefined}
        data-continues-before={continuesBefore || undefined}
        data-continues-after={continuesAfter || undefined}
        {...entryStateAttributes(entry)}
        style={{ ...entryColorStyle(entry), ...style }}
        {...(tabIndex !== undefined && { tabIndex })}
        onClick={() => onPress?.(entry)}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
      >
        {continuesBefore && <Icon name="chevron-up" size="xs" className={styles.continuation} />}
        <span className={styles.blockTitle}>{entryTitle(entry, t)}</span>
        <span className={styles.blockTime}>
          {/* A comma for screen readers between title and time (hidden: layout shows the gap). */}
          <span className="synqroy-visually-hidden">{t('list.separator')}</span>
          {time}
        </span>
        <EntryGlyphs entry={entry} />
        <SpokenDetails entry={entry} t={t} extra={continuation} />
        {continuesAfter && (
          <Icon name="chevron-down" size="xs" className={styles.continuationEnd} />
        )}
      </button>
      {hover.card}
    </>
  );
});
