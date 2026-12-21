/** What a joined opportunity puts on the calendar: when registration closes, then each round. */
import { time, type ProvidedEvent } from 'synqroy/sdk';
import { NAMES, type Listing, type Stage } from './unstop.js';

/** An opportunity you joined, with the dates last read for it. */
export interface Joined extends Listing {
  readonly stages: readonly Stage[];
}

const DAY = 86_400;

/** A round that runs longer than this is shown by the day it ends, not as one long bar. */
const LONG = 3 * DAY;

const cut = (text: string): string => (text.length > 200 ? `${text.slice(0, 199)}…` : text);

const at = (epoch: number) => time.moment(time.fromEpochSeconds(epoch), time.zone());

/** The last day anything on this opportunity happens. */
export const lastDate = (j: Joined): number => Math.max(j.closes, ...j.stages.map((s) => s.end));

/** One thing on the calendar: a moment (`end === start`) or a stretch of time. */
export interface Planned {
  readonly id: string;
  /** The calendar title: the label, then the opportunity. */
  readonly title: string;
  /** Just the step, for a page that already says which opportunity it is about. */
  readonly label: string;
  readonly start: number;
  readonly end: number;
}

/** What joining puts on the calendar, in order: the same list the page shows before you join. */
export function plan(j: Joined): Planned[] {
  const planned: Planned[] = [
    {
      id: `${j.kind}:${String(j.id)}:reg`,
      title: cut(`Registration closes: ${j.title}`),
      label: 'Registration closes',
      start: j.closes,
      end: j.closes,
    },
  ];
  for (const s of j.stages) {
    const id = `${j.kind}:${String(j.id)}:${s.id}`;
    const length = s.end - s.start;
    // Round 1 of many hackathons simply runs until registration closes: that is one event already.
    if (length > LONG && Math.abs(s.end - j.closes) < 60) continue;
    if (length <= 0) {
      planned.push({
        id,
        title: cut(`${s.title}: ${j.title}`),
        label: s.title,
        start: s.start,
        end: s.start,
      });
    } else if (length <= LONG) {
      planned.push({
        id,
        title: cut(`${s.title}: ${j.title}`),
        label: s.title,
        start: s.start,
        end: s.end,
      });
    } else {
      planned.push({
        id,
        title: cut(`${s.title} ends: ${j.title}`),
        label: `${s.title} ends`,
        start: s.end,
        end: s.end,
      });
    }
  }
  return planned;
}

export function eventsFor(j: Joined): ProvidedEvent[] {
  const planned = plan(j);
  const label = NAMES[j.kind].replace(/s$/, '');
  // Shown in the calendar's own Details panel, which can only show text.
  const summary = `${String(planned.length)} event${planned.length === 1 ? '' : 's'} from this ${label.toLowerCase()} on your calendar: ${[
    'registration closes',
    ...j.stages.filter((s) => planned.some((p) => p.id.endsWith(`:${s.id}`))).map((s) => s.title),
  ].join(', ')}.`;
  const common = {
    semanticType: 'event' as const,
    url: j.url,
    tags: ['unstop', j.kind],
    description: [[label, j.org, j.city].filter((t) => t !== '').join(' · '), summary]
      .join('\n')
      .slice(0, 900),
  };
  return planned.map((p) => ({
    ...common,
    id: p.id,
    title: p.title,
    temporal:
      p.end > p.start
        ? time.interval(time.fromEpochSeconds(p.start), time.fromEpochSeconds(p.end), time.zone())
        : at(p.start),
  }));
}
