/** When to speak up: shortly before the next cycle is expected, and when it is later than that. */
import { whereIs, type Prediction } from './cycle.js';

export interface Reminder {
  /** Said once: the key is remembered. */
  readonly key: string;
  readonly text: string;
}

export interface RemindSettings {
  /** Days before the earliest expected day (0 = never). */
  readonly days: number;
  /** Whether to ask you to log it when it is later than expected. */
  readonly log: boolean;
}

/** After this many days late, it stops asking: something else is going on. */
const ASK_FOR = 5;

const short = (date: string): string =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });

export function dueReminders(
  prediction: Prediction | undefined,
  today: string,
  settings: RemindSettings,
  said: readonly string[],
): Reminder[] {
  if (prediction === undefined) return [];
  const where = whereIs(prediction, today);
  const out: Reminder[] = [];
  if (
    settings.days > 0 &&
    (where.kind === 'within' || (where.kind === 'before' && where.days <= settings.days))
  ) {
    out.push({
      key: `soon:${prediction.last}`,
      text: `Cycle: your next cycle is expected around ${short(prediction.expected)}.`,
    });
  }
  if (settings.log && where.kind === 'late' && where.days <= ASK_FOR) {
    out.push({
      key: `late:${today}`,
      text: 'Cycle: it is later than expected. If it has started, log it in Cycle.',
    });
  }
  return out.filter((r) => !said.includes(r.key));
}
