import { memo } from 'react';
import type { KeyboardEvent, ReactNode, Ref } from 'react';
import { useI18n } from '../i18n/I18nProvider.js';
import { cx } from '../utils/props.js';
import styles from './calendar.module.css';
import { EntryGlyphs, SpokenDetails, entryColorStyle, entryStateAttributes } from './EntryParts.js';
import { entryTitle, formatEntryTime } from './format.js';
import type { CalendarEntry } from './model.js';
import { useCalendarSettings } from './settings.js';
import { useHoverDetails } from './useHoverDetails.js';

export interface EventRowProps {
  readonly entry: CalendarEntry;
  readonly isSelected?: boolean | undefined;
  /** Already over: drawn muted (setting "dim past items"), still ≥ 4.5:1. */
  readonly isPast?: boolean | undefined;
  readonly tabIndex?: number | undefined;
  /** `data-key` for roving focus in the views. */
  readonly focusKey?: string | undefined;
  readonly className?: string | undefined;
  readonly onPress?: ((entry: CalendarEntry) => void) | undefined;
  readonly onKeyDown?: ((e: KeyboardEvent<HTMLButtonElement>) => void) | undefined;
  readonly ref?: Ref<HTMLButtonElement> | undefined;
}

/**
 * A schedule (agenda) row (prompt 03 §5.1): time, colour bar, title, directory and state
 * glyphs. The schedule list is the accessible alternative to every spatial view, so the row's
 * name reads in full: "Standup, 9:00 – 9:15, Work, Repeats".
 */
export const EventRow = memo(function EventRow({
  entry,
  isSelected = false,
  isPast = false,
  tabIndex,
  focusKey,
  className,
  onPress,
  onKeyDown,
  ref,
}: EventRowProps): ReactNode {
  const { t, locale } = useI18n();
  const settings = useCalendarSettings();
  const hover = useHoverDetails(entry);
  const time = formatEntryTime(
    entry,
    { locale, zone: settings.zone, hourCycle: settings.hourCycle },
    t,
  );
  const spokenTime = t('list.separator') + time;
  return (
    <>
      <button
        {...hover.handlers}
        ref={ref}
        type="button"
        className={cx(styles.row, className)}
        data-key={focusKey}
        data-entry-id={entry.id}
        data-selected={isSelected || undefined}
        data-past={isPast || undefined}
        {...entryStateAttributes(entry)}
        style={entryColorStyle(entry)}
        {...(tabIndex !== undefined && { tabIndex })}
        onClick={() => onPress?.(entry)}
        onKeyDown={onKeyDown}
      >
        <span className={styles.rowTime} aria-hidden>
          {time}
        </span>
        <span className={styles.rowBar} aria-hidden />
        <span className={styles.rowMain}>
          <span className={styles.rowTitle}>{entryTitle(entry, t)}</span>
          <span className="synqroy-visually-hidden">{spokenTime}</span>
          {entry.directory !== undefined && !entry.isPrivate && (
            <span className={styles.rowDirectory} aria-hidden>
              {entry.directory}
            </span>
          )}
        </span>
        <EntryGlyphs entry={entry} />
        <SpokenDetails entry={entry} t={t} />
      </button>
      {hover.card}
    </>
  );
});
