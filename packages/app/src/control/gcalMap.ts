/**
 * What an item of the calendar is as an event of Google Calendar, and back (the built-in sync). Pure:
 * nothing here talks to Google or to the data store.
 *
 * Kept on both sides: title, notes, place, when (a time span, a moment, or whole days), how often it
 * repeats (a rule, or every N days or weeks), and whether the time is free. Not carried: links, tags,
 * colours, alerts, guests, video calls, and what was changed for one day of a repeating event.
 */
import { SEMANTIC_TYPES, limits, parseRRule, type Item } from '@synqroy/core';

/** The fields of an event the sync reads or writes. */
export interface GoogleEvent {
  id?: string;
  etag?: string;
  status?: string;
  updated?: string;
  summary?: string;
  description?: string | null;
  location?: string | null;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  recurrence?: string[] | null;
  recurringEventId?: string;
  eventType?: string;
  transparency?: string;
  extendedProperties?: { private?: Record<string, string> };
}

/** The part of an item the sync looks at. */
export type SyncItem = Pick<
  Item,
  | 'id'
  | 'title'
  | 'description'
  | 'location'
  | 'semanticType'
  | 'temporal'
  | 'recurrence'
  | 'availability'
>;

/** What a person's own item is made of when it comes from Google. */
export interface Imported {
  title: string;
  description?: string;
  location?: string;
  semanticType: Item['semanticType'];
  temporal: Item['temporal'];
  recurrence?: NonNullable<Item['recurrence']>;
  availability: 'free' | 'busy';
}

/** A moment has no length; Google events do. */
const MOMENT_MINUTES = 15;

const addMinutes = (iso: string, minutes: number): string =>
  new Date(Date.parse(iso) + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** `YYYYMMDDTHHMMSSZ`, as RRULE wants an end. */
const compact = (iso: string): string => iso.replace(/[-:]/g, '');

/** Every N days or weeks, as a rule; other lengths have no plain rule. */
function intervalRule(rec: {
  every: string;
  count?: number | undefined;
  until?: string | undefined;
}): string | undefined {
  const m = /^P(\d+)([DW])$/.exec(rec.every);
  if (m === null) return undefined;
  const parts = [`FREQ=${m[2] === 'D' ? 'DAILY' : 'WEEKLY'}`, `INTERVAL=${String(Number(m[1]))}`];
  if (rec.count !== undefined) parts.push(`COUNT=${String(rec.count)}`);
  if (rec.until !== undefined) parts.push(`UNTIL=${compact(rec.until)}`);
  return parts.join(';');
}

function ruleOf(rec: SyncItem['recurrence']): string | undefined {
  if (rec === undefined) return undefined;
  if (rec.kind === 'rule') return rec.rrule.replace(/^RRULE:/i, '');
  return intervalRule(rec);
}

/**
 * The event for an item. `patch` also says what was taken away (null), so a note removed here is
 * removed there; a new event just leaves it out.
 */
export function toGoogle(item: SyncItem, mode: 'insert' | 'patch'): GoogleEvent {
  const t = item.temporal;
  const when: Pick<GoogleEvent, 'start' | 'end'> =
    t.shape === 'calendar_period'
      ? { start: { date: t.startDate }, end: { date: t.endDate } }
      : t.shape === 'interval'
        ? {
            start: { dateTime: t.start, timeZone: t.startZone },
            end: { dateTime: t.end, timeZone: t.endZone },
          }
        : {
            start: { dateTime: t.at, timeZone: t.zone },
            end: { dateTime: addMinutes(t.at, MOMENT_MINUTES), timeZone: t.zone },
          };
  const rule = ruleOf(item.recurrence);
  const optional = (value: string | undefined, key: 'description' | 'location') =>
    value !== undefined && value !== ''
      ? { [key]: value }
      : mode === 'patch'
        ? { [key]: null }
        : {};
  return {
    summary: item.title,
    ...optional(item.description, 'description'),
    ...optional(item.location, 'location'),
    ...when,
    ...(rule === undefined
      ? mode === 'patch'
        ? { recurrence: null }
        : {}
      : { recurrence: [`RRULE:${rule}`] }),
    transparency: item.availability === 'free' ? 'transparent' : 'opaque',
    extendedProperties: {
      private: {
        synqroyId: item.id,
        synqroyType: item.semanticType,
        ...(t.shape === 'moment' ? { synqroyShape: 'moment' } : {}),
      },
    },
  };
}

/** What the event says, to tell whether a change here needs sending at all. */
export const contentKey = (item: SyncItem): string => JSON.stringify(toGoogle(item, 'patch'));

/** Without control characters: on one line they become a space; in notes only new lines stay. */
function clean(text: string, notes: boolean): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x20 && !(c >= 0x7f && c <= 0x9f)) out += ch;
    else if (notes) out += c === 0x0a || c === 0x09 ? ch : '';
    else out += ' ';
  }
  return notes ? out : out.replace(/ {2,}/g, ' ');
}
const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/** Google notes may hold simple HTML; the calendar's notes are plain text. */
function plain(text: string): string {
  if (!/<[a-z/][^>]*>/i.test(text)) return text;
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const toInstant = (text: string): string | undefined => {
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
};

/** Why an event of Google's is not brought in; undefined when it is. */
export function notImported(ev: GoogleEvent): string | undefined {
  if (ev.recurringEventId !== undefined) return 'one day of a repeating event';
  if (ev.eventType !== undefined && ev.eventType !== 'default') return `a ${ev.eventType} entry`;
  if (ev.start?.date === undefined && ev.start?.dateTime === undefined) return 'it has no start';
  return undefined;
}

/** The item an event of Google's becomes, or undefined when it cannot be one. */
export function fromGoogle(ev: GoogleEvent, calendarZone: string): Imported | undefined {
  if (notImported(ev) !== undefined) return undefined;
  const marked = ev.extendedProperties?.private;
  const type = marked?.synqroyType;
  const semanticType = (SEMANTIC_TYPES as readonly string[]).includes(type ?? '')
    ? (type as Item['semanticType'])
    : 'event';

  let temporal: Item['temporal'];
  const startDate = ev.start?.date;
  if (startDate !== undefined) {
    const wanted = ev.end?.date ?? addDays(startDate, 1);
    temporal = {
      shape: 'calendar_period',
      startDate: startDate as never,
      endDate: (wanted > startDate ? wanted : addDays(startDate, 1)) as never,
      granularity: 'day',
    };
  } else {
    const start = toInstant(ev.start?.dateTime ?? '');
    if (start === undefined) return undefined;
    const startZone = ev.start?.timeZone ?? calendarZone;
    const end = toInstant(ev.end?.dateTime ?? '');
    if (marked?.synqroyShape === 'moment' || end === undefined || end <= start) {
      temporal = { shape: 'moment', at: start as never, zone: startZone as never };
    } else {
      temporal = {
        shape: 'interval',
        start: start as never,
        startZone: startZone as never,
        end: end as never,
        endZone: (ev.end?.timeZone ?? startZone) as never,
      };
    }
  }

  const title = clean(plain(ev.summary ?? ''), false)
    .trim()
    .slice(0, limits.titleMaxLength);
  const notes = clean(plain(ev.description ?? ''), true)
    .trim()
    .slice(0, limits.descriptionMaxLength);
  const place = clean(ev.location ?? '', false)
    .trim()
    .slice(0, limits.locationMaxLength);

  const line = ev.recurrence?.find((r) => /^RRULE:/i.test(r));
  const rrule = line?.replace(/^RRULE:/i, '');
  return {
    title: title === '' ? 'Untitled' : title,
    ...(notes === '' ? {} : { description: notes }),
    ...(place === '' ? {} : { location: place }),
    semanticType,
    temporal,
    ...(rrule !== undefined && parseRRule(rrule).ok ? { recurrence: { kind: 'rule', rrule } } : {}),
    availability: ev.transparency === 'transparent' ? 'free' : 'busy',
  };
}
