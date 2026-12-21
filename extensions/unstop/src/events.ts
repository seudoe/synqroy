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

export function eventsFor(j: Joined): ProvidedEvent[] {
  const common = {
    semanticType: 'event' as const,
    url: j.url,
    tags: ['unstop', j.kind],
    description: [NAMES[j.kind].replace(/s$/, ''), j.org, j.city]
      .filter((t) => t !== '')
      .join(' · '),
  };
  const events: ProvidedEvent[] = [
    {
      ...common,
      id: `${j.kind}:${String(j.id)}:reg`,
      title: cut(`${j.title} — registration closes`),
      temporal: at(j.closes),
    },
  ];
  for (const s of j.stages) {
    const id = `${j.kind}:${String(j.id)}:${s.id}`;
    const length = s.end - s.start;
    // Round 1 of many hackathons simply runs until registration closes: that is one event already.
    if (length > LONG && Math.abs(s.end - j.closes) < 60) continue;
    if (length <= 0) {
      events.push({ ...common, id, title: cut(`${j.title} — ${s.title}`), temporal: at(s.start) });
    } else if (length <= LONG) {
      events.push({
        ...common,
        id,
        title: cut(`${j.title} — ${s.title}`),
        temporal: time.interval(
          time.fromEpochSeconds(s.start),
          time.fromEpochSeconds(s.end),
          time.zone(),
        ),
      });
    } else {
      events.push({
        ...common,
        id,
        title: cut(`${j.title} — ${s.title} ends`),
        temporal: at(s.end),
      });
    }
  }
  return events;
}
