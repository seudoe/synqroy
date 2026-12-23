import { describe, expect, it } from 'vitest';
import {
  decodeBase64Url,
  forAi,
  fromInvites,
  fromMarkup,
  htmlToText,
  ldNodes,
  readMessage,
  worthReading,
  type GmailMessage,
} from './gmailMime.js';

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');

const ICS = (extra = '', method = 'REQUEST') =>
  [
    'BEGIN:VCALENDAR',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    'UID:abc-1@example.com',
    'SUMMARY:Project review',
    'DTSTART:20261230T100000Z',
    'DTEND:20261230T110000Z',
    'LOCATION:Room 4\\, Floor 2',
    extra,
    'END:VEVENT',
    'END:VCALENDAR',
  ]
    .filter((l) => l !== '')
    .join('\r\n');

describe('reading a message', () => {
  const message: GmailMessage = {
    id: 'm1',
    threadId: 't1',
    labelIds: ['INBOX', 'CATEGORY_UPDATES'],
    internalDate: '1798000000000',
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'Ann Lee <Ann@Example.com>' },
        { name: 'Subject', value: 'Dinner Friday' },
      ],
      parts: [
        { mimeType: 'text/plain', body: { data: b64('See you at 7 pm.') } },
        { mimeType: 'text/calendar', body: { data: b64(ICS()) } },
        { mimeType: 'application/ics', filename: 'x.ics', body: { attachmentId: 'att-1' } },
      ],
    },
  };

  it('finds the sender, the text and the invite parts', () => {
    const mail = readMessage(message);
    expect(mail.address).toBe('ann@example.com');
    expect(mail.subject).toBe('Dinner Friday');
    expect(mail.text).toBe('See you at 7 pm.');
    expect(mail.inviteText).toHaveLength(1);
    expect(mail.inviteAttachments).toEqual(['att-1']);
    expect(mail.bulk).toBe(false);
    expect(mail.threadId).toBe('t1');
  });

  it('marks mailing lists as bulk', () => {
    const list = structuredClone(message);
    list.payload?.headers?.push({ name: 'List-Unsubscribe', value: '<mailto:x@y.z>' });
    expect(readMessage(list).bulk).toBe(true);
  });

  it('falls back to the text of the HTML part and keeps its markup', () => {
    const html = `<html><head><style>p{}</style></head><body><p>Hello&nbsp;there</p><script type="application/ld+json">{"@type":"Event","name":"Show","startDate":"2026-12-30T19:00:00+01:00"}</script></body></html>`;
    const mail = readMessage({
      id: 'm2',
      payload: { mimeType: 'text/html', body: { data: b64(html) } },
    });
    expect(mail.text).toBe('Hello there');
    expect(mail.markup).toHaveLength(1);
  });

  it('decodes text that is not plain ASCII', () => {
    expect(decodeBase64Url(b64('Café 7 pm'))).toBe('Café 7 pm');
  });
});

describe('htmlToText', () => {
  it('drops tags, scripts and entities', () => {
    expect(htmlToText('<div>A &amp; B</div><script>x()</script><p>C&#33;</p>')).toBe('A & B\nC!');
  });
});

describe('calendar invites', () => {
  it('turns an invite into something to add', () => {
    const [one] = fromInvites([ICS()]);
    expect(one).toMatchObject({ key: 'ics:abc-1@example.com', cancel: false, source: 'invite' });
    expect(one?.candidate).toMatchObject({
      title: 'Project review',
      location: 'Room 4, Floor 2',
      when: { date: '2026-12-30', startTime: '10:00', endTime: '11:00', zoneText: 'UTC' },
    });
  });

  it('reads a whole-day event and ends it on its last day', () => {
    const text = ICS()
      .replace('DTSTART:20261230T100000Z', 'DTSTART;VALUE=DATE:20261230')
      .replace('DTEND:20261230T110000Z', 'DTEND;VALUE=DATE:20270101');
    const [one] = fromInvites([text]);
    expect(one?.candidate).toMatchObject({ when: { date: '2026-12-30', endDate: '2026-12-31' } });
    expect((one?.candidate as { when: Record<string, string> }).when.startTime).toBeUndefined();
  });

  it('keeps a named time zone', () => {
    const text = ICS().replace(
      'DTSTART:20261230T100000Z',
      'DTSTART;TZID=Asia/Kolkata:20261230T100000',
    );
    expect(fromInvites([text])[0]?.candidate).toMatchObject({
      when: { zoneText: 'Asia/Kolkata', startTime: '10:00' },
    });
  });

  it('knows a cancellation', () => {
    expect(fromInvites([ICS('', 'CANCEL')])[0]?.cancel).toBe(true);
    expect(fromInvites([ICS('STATUS:CANCELLED')])[0]?.cancel).toBe(true);
  });

  it('tells one occurrence of a series from the series', () => {
    const [one] = fromInvites([ICS('RECURRENCE-ID:20261230T100000Z')]);
    expect(one?.key).toBe('ics:abc-1@example.com:20261230T100000Z');
  });

  it('skips an event with no id or no start', () => {
    expect(fromInvites([ICS().replace('UID:abc-1@example.com', '')])).toEqual([]);
    expect(fromInvites([ICS().replace('DTSTART:20261230T100000Z\r\n', '')])).toEqual([]);
  });
});

describe('event markup', () => {
  const html = (node: object): string =>
    `<script type="application/ld+json">${JSON.stringify(node)}</script>`;

  it('reads an event', () => {
    const [one] = fromMarkup(
      ldNodes(
        html({
          '@type': 'Event',
          name: 'Jazz night',
          startDate: '2026-12-30T19:00:00+01:00',
          location: {
            name: 'Blue Hall',
            address: { streetAddress: '1 Main St', addressLocality: 'Lyon' },
          },
        }),
      ),
    );
    expect(one?.candidate).toMatchObject({
      title: 'Jazz night',
      location: 'Blue Hall, 1 Main St, Lyon',
      when: { date: '2026-12-30', startTime: '18:00', zoneText: 'UTC' },
    });
  });

  it('reads a flight reservation inside a graph', () => {
    const nodes = ldNodes(
      html({
        '@graph': [
          {
            '@type': 'FlightReservation',
            reservationFor: {
              '@type': 'Flight',
              flightNumber: '123',
              airline: { name: 'Air Test', iataCode: 'AT' },
              departureAirport: { iataCode: 'LYS' },
              arrivalAirport: { iataCode: 'DEL' },
              departureTime: '2026-12-30T08:15:00Z',
              arrivalTime: '2026-12-30T20:00:00Z',
            },
          },
        ],
      }),
    );
    const [one] = fromMarkup(nodes);
    expect(one?.candidate).toMatchObject({ title: 'Flight AT 123, LYS to DEL' });
  });

  it('ignores broken markup and things that are not events', () => {
    expect(ldNodes('<script type="application/ld+json">{nope</script>')).toEqual([]);
    expect(fromMarkup(ldNodes(html({ '@type': 'Organization', name: 'X' })))).toEqual([]);
  });

  it('marks a cancelled reservation', () => {
    const [one] = fromMarkup(
      ldNodes(
        html({
          '@type': 'Event',
          name: 'Show',
          startDate: '2026-12-30T19:00:00Z',
          eventStatus: 'https://schema.org/EventCancelled',
        }),
      ),
    );
    expect(one?.cancel).toBe(true);
  });
});

describe('worth asking the AI', () => {
  const mail = (subject: string, text: string) =>
    readMessage({
      id: 'x',
      payload: {
        mimeType: 'text/plain',
        headers: [
          { name: 'From', value: 'a@b.c' },
          { name: 'Subject', value: subject },
        ],
        body: { data: b64(text) },
      },
    });

  it('wants a plan with a date', () => {
    expect(worthReading(mail('Interview', 'Your interview is on Friday at 3 pm in room 2.'))).toBe(
      true,
    );
  });
  it('skips text with no date or no plan', () => {
    expect(
      worthReading(mail('Hello', 'Just saying hello to you, long time no see my friend.')),
    ).toBe(false);
    expect(worthReading(mail('Hi', 'Short'))).toBe(false);
  });
  it('gives the AI the sender, subject, arrival time and text', () => {
    const m = mail('Interview', 'Friday at 3 pm in the main office, please be on time.');
    expect(forAi({ ...m, received: Date.parse('2026-12-20T10:00:00Z') })).toContain(
      'Received: 2026-12-20T10:00:00.000Z',
    );
  });
});
