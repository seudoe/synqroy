/** What the cycle puts on the calendar: the periods you logged, and the estimate of the next one. */
import { time, type ProvidedEvent } from 'synqroy/sdk';
import { addDays, between, type Period, type Prediction } from './cycle.js';

/** Periods older than this leave the calendar. */
const KEEP_DAYS = 180;
/** An estimate stays on the calendar this long after its last possible day, so a late one is seen. */
const LINGER_DAYS = 14;

const NOT_MEDICAL = 'An estimate from what you logged; not medical advice.';

const short = (date: string): string =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

/** Titles stay neutral: other extensions that may read events could see them. */
export function eventsFor(
  periods: readonly Period[],
  prediction: Prediction | undefined,
  today: string,
): ProvidedEvent[] {
  const events: ProvidedEvent[] = [];
  for (const p of periods) {
    if (between(p.start, today) > KEEP_DAYS) continue;
    const length = p.end === undefined ? 1 : between(p.start, p.end) + 1;
    events.push({
      id: `start:${p.start}`,
      title: length > 1 ? `Cycle days 1–${String(length)}` : 'Cycle day 1',
      temporal: time.allDay(p.start, length > 1 ? addDays(p.start, length) : undefined),
    });
  }
  if (prediction !== undefined && between(prediction.latest, today) <= LINGER_DAYS) {
    const range = prediction.earliest !== prediction.latest;
    events.push({
      id: 'next',
      title: 'Cycle day 1 (expected)',
      description: `Around ${short(prediction.expected)}${
        range ? `, between ${short(prediction.earliest)} and ${short(prediction.latest)}` : ''
      }, from ${String(prediction.cycles)} of your cycles. ${NOT_MEDICAL}`,
      temporal: time.allDay(prediction.earliest, range ? addDays(prediction.latest, 1) : undefined),
    });
    if (prediction.window !== undefined && prediction.window.end >= addDays(today, -LINGER_DAYS)) {
      events.push({
        id: 'window',
        title: 'Cycle · window (estimate)',
        description: NOT_MEDICAL,
        temporal: time.allDay(prediction.window.start, addDays(prediction.window.end, 1)),
      });
    }
  }
  return events;
}
