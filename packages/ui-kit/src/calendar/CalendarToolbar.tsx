import type { PlainDate } from '@synqroy/core';
import type { ReactNode } from 'react';
import { Button, IconButton } from '../forms/Button.js';
import { SegmentedControl } from '../forms/Choices.js';
import { NumberField } from '../forms/TextField.js';
import { useI18n } from '../i18n/I18nProvider.js';
import type { MessageKey } from '../i18n/translator.js';
import { useCalendarSettings } from './settings.js';
import styles from './toolbar.module.css';
import { CALENDAR_VIEWS, type CalendarView, clampNDays, rangeTitle, stepDate } from './views.js';

export interface CalendarToolbarProps {
  readonly view: CalendarView;
  readonly onViewChange: (view: CalendarView) => void;
  /** The selected date: kept when the view changes (UI guide §25.2). */
  readonly date: PlainDate;
  readonly onDateChange: (date: PlainDate) => void;
  /** Today in the viewer zone: the Today button's target. */
  readonly today: PlainDate;
  readonly nDays?: number | undefined;
  readonly onNDaysChange?: ((days: number) => void) | undefined;
  /** The explicit Create action (UI guide §25.4); clicking a slot is only a shortcut. */
  readonly onCreate?: (() => void) | undefined;
  /** Views offered by the switcher (default: all). */
  readonly views?: readonly CalendarView[] | undefined;
  /** Slots: saved-view switcher, search and filters. */
  readonly savedViews?: ReactNode;
  readonly search?: ReactNode;
  /** After the Create button, e.g. a reload button. */
  readonly trailing?: ReactNode;
}

const VIEW_LABEL: Record<CalendarView, MessageKey> = {
  day: 'calendar.view.day',
  week: 'calendar.view.week',
  nday: 'calendar.view.nday',
  month: 'calendar.view.month',
  year: 'calendar.view.year',
  schedule: 'calendar.view.schedule',
};
const PREVIOUS: Record<CalendarView, MessageKey> = {
  day: 'calendar.previous.day',
  week: 'calendar.previous.week',
  nday: 'calendar.previous.nday',
  month: 'calendar.previous.month',
  year: 'calendar.previous.year',
  schedule: 'calendar.previous.week',
};
const NEXT: Record<CalendarView, MessageKey> = {
  day: 'calendar.next.day',
  week: 'calendar.next.week',
  nday: 'calendar.next.nday',
  month: 'calendar.next.month',
  year: 'calendar.next.year',
  schedule: 'calendar.next.week',
};

/**
 * The calendar's toolbar (prompt 03 §5.2): Today, previous/next by the view's unit, the range
 * title (a polite live region, so paging is announced), the view switcher, the N-day stepper,
 * slots for saved views and search, and Create. Changing views keeps the selected date.
 */
export function CalendarToolbar({
  view,
  onViewChange,
  date,
  onDateChange,
  today,
  nDays = 3,
  onNDaysChange,
  onCreate,
  views = CALENDAR_VIEWS,
  savedViews,
  search,
  trailing,
}: CalendarToolbarProps): ReactNode {
  const { t, locale } = useI18n();
  const settings = useCalendarSettings();
  const days = clampNDays(nDays);
  const title = rangeTitle(view, date, settings.weekStart, { locale }, t, days);
  return (
    <div role="group" aria-label={t('calendar.toolbar')} className={styles.toolbar}>
      <div className={styles.navigation}>
        <Button
          variant="secondary"
          onPress={() => {
            onDateChange(today);
          }}
        >
          {t('calendar.today')}
        </Button>
        <IconButton
          icon="chevron-left"
          label={t(PREVIOUS[view], { count: days })}
          onPress={() => {
            onDateChange(stepDate(view, date, -1, days));
          }}
        />
        <IconButton
          icon="chevron-right"
          label={t(NEXT[view], { count: days })}
          onPress={() => {
            onDateChange(stepDate(view, date, 1, days));
          }}
        />
        <h2 className={styles.title} aria-live="polite" aria-atomic>
          {title}
        </h2>
      </div>
      <div className={styles.actions}>
        {savedViews}
        {search}
        {onCreate && (
          <Button variant="primary" icon="plus" onPress={onCreate}>
            {t('calendar.create')}
          </Button>
        )}
        {trailing}
      </div>
      <div className={styles.views}>
        <SegmentedControl
          label={t('calendar.view')}
          segments={views.map((v) => ({ id: v, label: t(VIEW_LABEL[v]) }))}
          value={view}
          onChange={onViewChange}
        />
        {view === 'nday' && onNDaysChange && (
          <NumberField
            label={t('calendar.days')}
            className={styles.days}
            minValue={2}
            maxValue={14}
            value={days}
            onChange={(n) => {
              if (Number.isFinite(n)) onNDaysChange(clampNDays(n));
            }}
          />
        )}
      </div>
    </div>
  );
}
