import { memo } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode, Ref } from 'react';
import { useI18n } from '../i18n/I18nProvider.js';
import { Icon } from '../icons/Icon.js';
import { cx } from '../utils/props.js';
import styles from './calendar.module.css';
import { EntryGlyphs, SpokenDetails, entryColorStyle, entryStateAttributes } from './EntryParts.js';
import { entryTitle, formatEntryTime, formatTime } from './format.js';
import type { CalendarEntry } from './model.js';
import { useCalendarSettings } from './settings.js';
import { useHoverDetails } from './useHoverDetails.js';

export interface EventChipProps {
  readonly entry: CalendarEntry;
  readonly continuesBefore?: boolean | undefined;
  readonly continuesAfter?: boolean | undefined;
  readonly isSelected?: boolean | undefined;
  readonly tabIndex?: number | undefined;
  /** `data-key` for roving focus in the views. */
  readonly focusKey?: string | undefined;
  readonly style?: CSSProperties | undefined;
  readonly className?: string | undefined;
  readonly onPress?: ((entry: CalendarEntry) => void) | undefined;
  readonly onKeyDown?: ((e: KeyboardEvent<HTMLButtonElement>) => void) | undefined;
  readonly ref?: Ref<HTMLButtonElement> | undefined;
}

/**
 * A one-line entry for month cells and the all-day lane (prompt 03 §5.1). All-day entries are
 * filled bars with continuation arrows across week edges; timed ones show a colour dot and the
 * start time before the title. The spoken name carries the full time range and details.
 */
export const EventChip = memo(function EventChip({
  entry,
  continuesBefore = false,
  continuesAfter = false,
  isSelected = false,
  tabIndex,
  focusKey,
  style,
  className,
  onPress,
  onKeyDown,
  ref,
}: EventChipProps): ReactNode {
  const { t, locale } = useI18n();
  const settings = useCalendarSettings();
  const hover = useHoverDetails(entry);
  const ctx = { locale, zone: settings.zone, hourCycle: settings.hourCycle };
  const filled = entry.kind === 'allDay';
  const spokenTime = t('list.separator') + formatEntryTime(entry, ctx, t);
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
        className={cx(styles.chip, className)}
        data-filled={filled || undefined}
        data-key={focusKey}
        data-entry-id={entry.id}
        data-selected={isSelected || undefined}
        data-continues-before={continuesBefore || undefined}
        data-continues-after={continuesAfter || undefined}
        {...entryStateAttributes(entry)}
        style={{ ...entryColorStyle(entry), ...style }}
        {...(tabIndex !== undefined && { tabIndex })}
        onClick={() => onPress?.(entry)}
        onKeyDown={onKeyDown}
      >
        {continuesBefore && (
          <Icon name="chevron-left" size="xs" className={styles.continuationInline} />
        )}
        {!filled && <span className={styles.dot} aria-hidden />}
        {!filled && (
          <span className={styles.chipTime} aria-hidden>
            {formatTime(entry.startMs, ctx)}
          </span>
        )}
        <span className={styles.chipTitle}>{entryTitle(entry, t)}</span>
        <span className="synqroy-visually-hidden">{spokenTime}</span>
        <EntryGlyphs entry={entry} />
        <SpokenDetails entry={entry} t={t} extra={continuation} />
        {continuesAfter && (
          <Icon name="chevron-right" size="xs" className={styles.continuationInline} />
        )}
      </button>
      {hover.card}
    </>
  );
});
