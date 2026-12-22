import { describe, expect, it } from 'vitest';
import {
  contentKey,
  fromGoogle,
  notImported,
  toGoogle,
  type GoogleEvent,
  type SyncItem,
} from './gcalMap.js';

const base = {
  id: 'item-1',
  title: 'Team lunch',
  semanticType: 'event',
  availability: 'busy',
} as const;

const span = {
  shape: 'interval',
  start: '2026-12-22T10:00:00Z',
  startZone: 'Asia/Kolkata',
  end: '2026-12-22T11:30:00Z',
  endZone: 'Asia/Kolkata',
} as const;

const item = (extra: Partial<SyncItem> = {}): SyncItem =>
  ({ ...base, temporal: span, ...extra }) as unknown as SyncItem;

describe('an item as an event of Google Calendar', () => {
  it('sends a time span with its zones, and remembers which item it is', () => {
    const ev = toGoogle(item({ description: 'Bring the slides', location: 'Cafe' }), 'insert');
    expect(ev).toMatchObject({
      summary: 'Team lunch',
      description: 'Bring the slides',
      location: 'Cafe',
      start: { dateTime: '2026-12-22T10:00:00Z', timeZone: 'Asia/Kolkata' },
      end: { dateTime: '2026-12-22T11:30:00Z', timeZone: 'Asia/Kolkata' },
      transparency: 'opaque',
    });
    expect(ev.extendedProperties?.private).toEqual({ synqroyId: 'item-1', synqroyType: 'event' });
    expect(ev).not.toHaveProperty('recurrence');
  });

  it('sends whole days as dates, and a moment as a short event it can recognise', () => {
    const days = toGoogle(
      item({
        temporal: {
          shape: 'calendar_period',
          startDate: '2026-12-24',
          endDate: '2026-12-26',
          granularity: 'day',
        },
      } as unknown as Partial<SyncItem>),
      'insert',
    );
    expect(days.start).toEqual({ date: '2026-12-24' });
    expect(days.end).toEqual({ date: '2026-12-26' });

    const moment = toGoogle(
      item({
        semanticType: 'deadline',
        temporal: { shape: 'moment', at: '2026-12-22T09:00:00Z', zone: 'UTC' },
      } as unknown as Partial<SyncItem>),
      'insert',
    );
    expect(moment.end?.dateTime).toBe('2026-12-22T09:15:00Z');
    expect(moment.extendedProperties?.private?.synqroyShape).toBe('moment');
  });

  it('turns rules and every-N-days into a rule Google knows', () => {
    const rule = toGoogle(
      item({ recurrence: { kind: 'rule', rrule: 'FREQ=WEEKLY;BYDAY=MO' } }),
      'insert',
    );
    expect(rule.recurrence).toEqual(['RRULE:FREQ=WEEKLY;BYDAY=MO']);
    const every = toGoogle(
      item({ recurrence: { kind: 'interval', every: 'P2W', count: 4 } } as Partial<SyncItem>),
      'insert',
    );
    expect(every.recurrence).toEqual(['RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=4']);
    const hours = toGoogle(
      item({ recurrence: { kind: 'interval', every: 'PT36H' } } as Partial<SyncItem>),
      'insert',
    );
    expect(hours).not.toHaveProperty('recurrence');
  });

  it('says what was taken away only when changing an event', () => {
    expect(toGoogle(item(), 'patch')).toMatchObject({
      description: null,
      location: null,
      recurrence: null,
    });
    expect(toGoogle(item(), 'insert')).not.toHaveProperty('description');
  });

  it('notices a change in what is sent, and not one in what is not', () => {
    expect(contentKey(item())).toBe(contentKey(item()));
    expect(contentKey(item())).not.toBe(contentKey(item({ title: 'Lunch' })));
    // Colour and tags are not in the key at all.
    expect(contentKey({ ...item(), tags: ['x'] } as SyncItem)).toBe(contentKey(item()));
    expect(contentKey(item({ availability: 'free' }))).not.toBe(contentKey(item()));
  });
});

describe('an event of Google Calendar as an item', () => {
  const event = (extra: GoogleEvent = {}): GoogleEvent => ({
    id: 'g1',
    summary: 'Dentist',
    start: { dateTime: '2026-12-23T09:30:00+05:30', timeZone: 'Asia/Kolkata' },
    end: { dateTime: '2026-12-23T10:15:00+05:30' },
    ...extra,
  });

  it('reads a timed event in UTC with the zone it was set in', () => {
    expect(fromGoogle(event(), 'UTC')).toMatchObject({
      title: 'Dentist',
      semanticType: 'event',
      availability: 'busy',
      temporal: {
        shape: 'interval',
        start: '2026-12-23T04:00:00Z',
        startZone: 'Asia/Kolkata',
        end: '2026-12-23T04:45:00Z',
        endZone: 'Asia/Kolkata',
      },
    });
  });

  it('uses the calendar zone when the event names none', () => {
    const t = fromGoogle(
      event({
        start: { dateTime: '2026-12-23T09:30:00Z' },
        end: { dateTime: '2026-12-23T10:30:00Z' },
      }),
      'Europe/Paris',
    );
    expect(t?.temporal).toMatchObject({ startZone: 'Europe/Paris' });
  });

  it('reads whole days, and makes an empty end one day long', () => {
    expect(fromGoogle({ id: 'g', start: { date: '2026-12-25' } }, 'UTC')?.temporal).toEqual({
      shape: 'calendar_period',
      startDate: '2026-12-25',
      endDate: '2026-12-26',
      granularity: 'day',
    });
  });

  it('gets back what it sent: type, moment, and a free time', () => {
    const sent = toGoogle(
      item({
        semanticType: 'deadline',
        availability: 'free',
        temporal: { shape: 'moment', at: '2026-12-22T09:00:00Z', zone: 'UTC' },
      } as unknown as Partial<SyncItem>),
      'insert',
    );
    expect(fromGoogle(sent, 'UTC')).toMatchObject({
      semanticType: 'deadline',
      availability: 'free',
      temporal: { shape: 'moment', at: '2026-12-22T09:00:00Z', zone: 'UTC' },
    });
  });

  it('treats an event with no length as a moment', () => {
    const t = fromGoogle(
      event({ end: { dateTime: '2026-12-23T09:30:00+05:30' } }),
      'UTC',
    )?.temporal;
    expect(t?.shape).toBe('moment');
  });

  it('keeps a repeating rule it understands and drops one it does not', () => {
    expect(
      fromGoogle(event({ recurrence: ['EXDATE:20261230', 'RRULE:FREQ=DAILY;COUNT=3'] }), 'UTC')
        ?.recurrence,
    ).toEqual({ kind: 'rule', rrule: 'FREQ=DAILY;COUNT=3' });
    expect(fromGoogle(event({ recurrence: ['RRULE:NONSENSE'] }), 'UTC')).not.toHaveProperty(
      'recurrence',
    );
  });

  it('cleans titles and turns simple HTML notes into text', () => {
    const got = fromGoogle(
      event({
        summary: ' Line\none\u0007 ',
        description: '<p>Hello &amp; welcome</p><br>Bring <b>ID</b>',
        location: 'Room\n5',
      }),
      'UTC',
    );
    expect(got?.title).toBe('Line one');
    expect(got?.description).toBe('Hello & welcome\n\nBring ID');
    expect(got?.location).toBe('Room 5');
    expect(fromGoogle(event({ summary: '' }), 'UTC')?.title).toBe('Untitled');
  });

  it('leaves out what it cannot make an item of', () => {
    expect(notImported(event({ recurringEventId: 'x' }))).toMatch(/repeating/);
    expect(notImported(event({ eventType: 'workingLocation' }))).toMatch(/workingLocation/);
    expect(notImported({ id: 'x' })).toMatch(/no start/);
    expect(fromGoogle(event({ eventType: 'birthday' }), 'UTC')).toBeUndefined();
    expect(fromGoogle(event({ start: { dateTime: 'not a date' } }), 'UTC')).toBeUndefined();
  });
});
