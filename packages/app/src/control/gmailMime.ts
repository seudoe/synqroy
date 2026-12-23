/**
 * Reading one Gmail message: who sent it, what it says, and the parts of it that a computer already
 * understands (a calendar invite, or the event markup that booking mails carry). Nothing here
 * touches the network or the calendar, so it is the same in the app and in the browser.
 */

export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id: string;
  threadId?: string;
  labelIds?: string[];
  /** Epoch milliseconds, as text. */
  internalDate?: string;
  payload?: GmailPart;
}

/** The time of something as written, before it is read in a time zone. */
export interface When {
  /** YYYY-MM-DD. */
  date: string;
  /** HH:mm; missing for a whole day. */
  time?: string;
  /** `UTC`, a zone name, or missing for the time zone of the person. */
  zone?: string;
}

/** Something a message states outright, so that no AI is needed to read it. */
export interface Structured {
  /** Same thing in a later message: the invite's own id, or the booking's name and day. */
  key: string;
  source: 'invite' | 'markup';
  /** The message says it is called off. */
  cancel: boolean;
  /** In the shape a capture's model answer has, which the calendar already knows how to read. */
  candidate: Record<string, unknown>;
}

export interface ParsedMail {
  id: string;
  threadId: string;
  from: string;
  /** The address alone, in lower case. */
  address: string;
  subject: string;
  /** When it was received, epoch milliseconds. */
  received: number;
  labels: readonly string[];
  /** Sent to many people at once: a list, a newsletter or an advert. */
  bulk: boolean;
  text: string;
  /** Calendar files that came with the message itself. */
  inviteText: string[];
  /** Calendar files that have to be fetched, by attachment id. */
  inviteAttachments: string[];
  /** Event markup found in the page of the message. */
  markup: unknown[];
}

const TEXT_LIMIT = 6000;

export function decodeBase64Url(data: string): string {
  const std = data.replace(/-/g, '+').replace(/_/g, '/');
  const padded = std + '='.repeat((4 - (std.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return '';
  }
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}

const ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  '#39': "'",
};

/** A page of HTML as the text a person would read. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
      const known = ENTITIES[name.toLowerCase()];
      if (known !== undefined) return known;
      const code = /^#x/i.test(name)
        ? Number.parseInt(name.slice(2), 16)
        : /^#\d+$/.test(name)
          ? Number.parseInt(name.slice(1), 10)
          : Number.NaN;
      return Number.isFinite(code) && code > 0 && code < 0x110000
        ? String.fromCodePoint(code)
        : whole;
    })
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const header = (part: GmailPart | undefined, name: string): string => {
  const wanted = name.toLowerCase();
  return part?.headers?.find((h) => h.name.toLowerCase() === wanted)?.value ?? '';
};

const LD_BLOCK = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

/** The events and reservations described in a page's own markup. */
export function ldNodes(html: string): unknown[] {
  const out: unknown[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
      return;
    }
    const node = value as Record<string, unknown>;
    if (Array.isArray(node['@graph'])) walk(node['@graph'], depth + 1);
    if (node['@type'] !== undefined) out.push(node);
  };
  for (const m of html.matchAll(LD_BLOCK)) {
    try {
      walk(JSON.parse((m[1] ?? '').trim()), 0);
    } catch {
      /* markup that is not valid JSON is skipped */
    }
  }
  return out;
}

/** Everything useful in one message. */
export function readMessage(message: GmailMessage): ParsedMail {
  const root = message.payload;
  const plain: string[] = [];
  const html: string[] = [];
  const inviteText: string[] = [];
  const inviteAttachments: string[] = [];

  const walk = (part: GmailPart, depth: number): void => {
    if (depth > 8) return;
    const type = (part.mimeType ?? '').toLowerCase();
    const data = part.body?.data;
    const isInvite =
      type === 'text/calendar' || type === 'application/ics' || /\.ics$/i.test(part.filename ?? '');
    if (isInvite) {
      if (data !== undefined) inviteText.push(decodeBase64Url(data));
      else if (part.body?.attachmentId !== undefined) {
        inviteAttachments.push(part.body.attachmentId);
      }
    } else if (data !== undefined && (part.filename ?? '') === '') {
      if (type === 'text/plain') plain.push(decodeBase64Url(data));
      else if (type === 'text/html') html.push(decodeBase64Url(data));
    }
    for (const child of part.parts ?? []) walk(child, depth + 1);
  };
  if (root !== undefined) walk(root, 0);

  const from = header(root, 'From');
  const address = (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
  const text = (plain.length > 0 ? plain.join('\n') : html.map(htmlToText).join('\n'))
    .replace(/\r/g, '')
    .trim();
  const list = header(root, 'List-Unsubscribe') !== '' || header(root, 'List-Id') !== '';
  const precedence = /^(bulk|list|junk)$/i.test(header(root, 'Precedence').trim());
  return {
    id: message.id,
    threadId: message.threadId ?? message.id,
    from,
    address,
    subject: header(root, 'Subject'),
    received: Number(message.internalDate ?? '0') || 0,
    labels: message.labelIds ?? [],
    bulk: list || precedence,
    text: text.slice(0, TEXT_LIMIT),
    inviteText,
    inviteAttachments,
    markup: html.flatMap(ldNodes),
  };
}

// ---- calendar invites ----------------------------------------------------------------------------

interface IcsEvent {
  uid: string;
  recurrenceId: string;
  method: string;
  status: string;
  summary: string;
  location: string;
  description: string;
  url: string;
  start?: When & { allDay: boolean };
  end?: When & { allDay: boolean };
  repeats: boolean;
}

const unescapeIcs = (v: string): string =>
  v
    .replace(/\\n/gi, '\n')
    .replace(/\\([,;\\])/g, '$1')
    .trim();

/** `20261230T100000Z`, `20261230T100000` or `20261230`, with the parameters of its line. */
function readIcsTime(value: string, params: string): (When & { allDay: boolean }) | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
  if (m === null) return undefined;
  const date = `${m[1] ?? ''}-${m[2] ?? ''}-${m[3] ?? ''}`;
  if (m[4] === undefined) return { date, allDay: true };
  const tzid = /TZID=([^;:]+)/i.exec(params)?.[1]?.replace(/^"|"$/g, '');
  const zone = m[7] === 'Z' ? 'UTC' : tzid;
  return {
    date,
    time: `${m[4]}:${m[5] ?? '00'}`,
    allDay: false,
    ...(zone === undefined ? {} : { zone }),
  };
}

const dayBefore = (date: string): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

/** The events of a calendar file. */
export function readIcs(text: string): IcsEvent[] {
  const lines = text
    .replace(/\r/g, '')
    .replace(/\n[ \t]/g, '')
    .split('\n');
  let method = '';
  const events: IcsEvent[] = [];
  let current: IcsEvent | undefined;
  for (const line of lines) {
    if (/^METHOD:/i.test(line)) method = line.slice(7).trim().toUpperCase();
    if (/^BEGIN:VEVENT/i.test(line)) {
      current = {
        uid: '',
        recurrenceId: '',
        method,
        status: '',
        summary: '',
        location: '',
        description: '',
        url: '',
        repeats: false,
      };
      continue;
    }
    if (/^END:VEVENT/i.test(line)) {
      if (current !== undefined) events.push(current);
      current = undefined;
      continue;
    }
    if (current === undefined) continue;
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const head = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const semi = head.indexOf(';');
    const name = (semi < 0 ? head : head.slice(0, semi)).toUpperCase();
    const params = semi < 0 ? '' : head.slice(semi + 1);
    switch (name) {
      case 'UID':
        current.uid = value.trim();
        break;
      case 'RECURRENCE-ID':
        current.recurrenceId = value.trim();
        break;
      case 'STATUS':
        current.status = value.trim().toUpperCase();
        break;
      case 'SUMMARY':
        current.summary = unescapeIcs(value);
        break;
      case 'LOCATION':
        current.location = unescapeIcs(value);
        break;
      case 'DESCRIPTION':
        current.description = unescapeIcs(value);
        break;
      case 'URL':
        current.url = value.trim();
        break;
      case 'DTSTART': {
        const t = readIcsTime(value, params);
        if (t !== undefined) current.start = t;
        break;
      }
      case 'DTEND': {
        const t = readIcsTime(value, params);
        if (t !== undefined) current.end = t;
        break;
      }
      case 'RRULE':
        current.repeats = true;
        break;
      default:
    }
  }
  return events;
}

const whenToCandidate = (
  start: When & { allDay: boolean },
  end: (When & { allDay: boolean }) | undefined,
): Record<string, string> => {
  const out: Record<string, string> = { date: start.date };
  if (start.time !== undefined) out.startTime = start.time;
  if (start.zone !== undefined) out.zoneText = start.zone;
  if (end !== undefined) {
    // A whole-day end is the day after the last one.
    const endDate = end.allDay ? dayBefore(end.date) : end.date;
    if (endDate > start.date || start.time !== undefined) out.endDate = endDate;
    if (end.time !== undefined) out.endTime = end.time;
    if (end.zone !== undefined && start.zone === undefined) out.zoneText = end.zone;
  }
  return out;
};

/** What a calendar file says to put in the calendar, or to take out of it. */
export function fromInvites(texts: readonly string[]): Structured[] {
  const out: Structured[] = [];
  for (const text of texts) {
    for (const e of readIcs(text)) {
      if (e.uid === '') continue;
      const cancel = e.method === 'CANCEL' || e.status === 'CANCELLED';
      const key = `ics:${e.uid}${e.recurrenceId === '' ? '' : `:${e.recurrenceId}`}`;
      if (e.start === undefined && !cancel) continue;
      const candidate: Record<string, unknown> = {
        title: e.summary === '' ? 'Calendar invite' : e.summary,
        semanticType: 'event',
        when: e.start === undefined ? {} : whenToCandidate(e.start, e.end),
        ...(e.location === '' ? {} : { location: e.location }),
        ...(e.url === '' ? {} : { url: e.url }),
        ...(e.description === '' ? {} : { description: e.description.slice(0, 600) }),
        ambiguities: e.repeats ? ['This invite repeats; only its first day was added'] : [],
        sourceText: e.summary,
      };
      out.push({ key, source: 'invite', cancel, candidate });
    }
  }
  return out;
}

// ---- event markup --------------------------------------------------------------------------------

type Node = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const obj = (v: unknown): Node => {
  const first: unknown = Array.isArray(v) ? v[0] : v;
  return first !== null && typeof first === 'object' ? (first as Node) : {};
};
const named = (v: unknown): string => {
  const o = obj(v);
  return str(o.name) !== '' ? str(o.name) : str(v);
};
const place = (v: unknown): string => {
  const o = obj(v);
  const address = o.address;
  const parts = [
    str(o.name),
    typeof address === 'string'
      ? address.trim()
      : [str(obj(address).streetAddress), str(obj(address).addressLocality)]
          .filter((p) => p !== '')
          .join(', '),
  ].filter((p) => p !== '');
  return parts.join(', ').slice(0, 200);
};

/** A time written in ISO 8601, as a moment in UTC when it has an offset. */
function isoWhen(value: unknown): (When & { allDay: boolean }) | undefined {
  const text = str(value);
  const date = /^(\d{4}-\d{2}-\d{2})$/.exec(text);
  if (date !== null) return { date: date[1] ?? '', allDay: true };
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
    text,
  );
  if (m === null) return undefined;
  if (m[3] === undefined) return { date: m[1] ?? '', time: m[2] ?? '', allDay: false };
  const utc = new Date(text);
  if (Number.isNaN(utc.getTime())) return undefined;
  const iso = utc.toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16), zone: 'UTC', allDay: false };
}

const typesOf = (n: Node): string[] => {
  const t = n['@type'];
  return (Array.isArray(t) ? t : [t]).filter((x): x is string => typeof x === 'string');
};

/** The event a reservation or event node describes, as far as it says. */
function fromNode(
  n: Node,
): { title: string; start?: unknown; end?: unknown; place: string } | undefined {
  const types = typesOf(n);
  const is = (re: RegExp): boolean => types.some((t) => re.test(t));
  const subject = obj(n.reservationFor);
  if (is(/Event$/)) {
    return { title: str(n.name), start: n.startDate, end: n.endDate, place: place(n.location) };
  }
  if (is(/^FlightReservation$/)) {
    const code =
      `${str(obj(subject.airline).iataCode) || named(subject.airline)} ${str(subject.flightNumber)}`.trim();
    const from = str(obj(subject.departureAirport).iataCode) || named(subject.departureAirport);
    const to = str(obj(subject.arrivalAirport).iataCode) || named(subject.arrivalAirport);
    return {
      title: `Flight ${code}${from === '' || to === '' ? '' : `, ${from} to ${to}`}`.trim(),
      start: subject.departureTime,
      end: subject.arrivalTime,
      place: from,
    };
  }
  if (is(/^(Train|Bus)Reservation$/)) {
    const from = named(subject.departureStation ?? subject.departureBusStop);
    const to = named(subject.arrivalStation ?? subject.arrivalBusStop);
    return {
      title: `${is(/^Train/) ? 'Train' : 'Bus'}${from === '' || to === '' ? '' : `: ${from} to ${to}`}`,
      start: subject.departureTime,
      end: subject.arrivalTime,
      place: from,
    };
  }
  if (is(/^LodgingReservation$/)) {
    return {
      title: `Stay at ${named(n.reservationFor)}`.trim(),
      start: n.checkinTime ?? n.checkinDate,
      end: n.checkoutTime ?? n.checkoutDate,
      place: place(n.reservationFor),
    };
  }
  if (is(/^(EventReservation|FoodEstablishmentReservation)$/)) {
    const food = is(/^FoodEstablishmentReservation$/);
    return {
      title: food ? `Table at ${named(n.reservationFor)}` : named(n.reservationFor),
      start: n.startTime ?? subject.startDate,
      end: n.endTime ?? subject.endDate,
      place: place(subject.location ?? n.reservationFor),
    };
  }
  return undefined;
}

/** What a message's own event markup says to put in the calendar. */
export function fromMarkup(nodes: readonly unknown[]): Structured[] {
  const out: Structured[] = [];
  for (const raw of nodes) {
    const n = raw as Node;
    const got = fromNode(n);
    if (got === undefined || got.title === '') continue;
    const start = isoWhen(got.start);
    if (start === undefined) continue;
    const end = isoWhen(got.end);
    const cancelled = /Cancel/i.test(str(n.reservationStatus) + str(n.eventStatus));
    out.push({
      key: `ld:${got.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 60)}:${start.date}`,
      source: 'markup',
      cancel: cancelled,
      candidate: {
        title: got.title.slice(0, 200),
        semanticType: 'event',
        when: whenToCandidate(start, end),
        ...(got.place === '' ? {} : { location: got.place }),
        ambiguities: [],
        sourceText: got.title,
      },
    });
  }
  return out;
}

// ---- worth asking the AI -------------------------------------------------------------------------

const EVENT_WORDS =
  /\b(invit\w*|meeting|appointment|interview|reservation|booking|booked|itinerary|flight|check-?in|webinar|conference|deadline|due|rsvp|scheduled?|tickets?|event|class|lecture|exam|hackathon|submit|register|registration|reminder|call|demo|session|workshop|deliver\w*)\b/i;
const DATE_WORDS =
  /(\b\d{1,2}[:.]\d{2}\b|\b\d{1,2}\s?(am|pm)\b|\b(mon|tues?|wednes?|thurs?|fri|satur|sun)day\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}(st|nd|rd|th)?\s+(of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b(tomorrow|tonight|today)\b)/i;

/** Cheap checks first: most mail has no date a person must keep, and the AI has a daily allowance. */
export function worthReading(mail: ParsedMail): boolean {
  if (mail.text.length < 20) return false;
  const all = `${mail.subject}\n${mail.text}`;
  return EVENT_WORDS.test(all) && DATE_WORDS.test(all);
}

/** The words of one message as the AI gets them. */
export function forAi(mail: ParsedMail): string {
  const sent = mail.received === 0 ? '' : new Date(mail.received).toISOString();
  return [
    `From: ${mail.from.slice(0, 200)}`,
    `Subject: ${mail.subject.slice(0, 300)}`,
    ...(sent === '' ? [] : [`Received: ${sent}`]),
    '',
    mail.text,
  ].join('\n');
}
