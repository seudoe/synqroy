/**
 * Sends the sign-in codes: by the Gmail API or the mail service in the settings, else as the server
 * can. The Gmail API goes over HTTPS, so it works on hosts that block the SMTP ports.
 */
import nodemailer from 'nodemailer';
import type { Config } from './config.js';
import { consoleMailer, type Mailer } from './auth.js';
import { log } from './log.js';

export interface Message {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}
export interface Transport {
  sendMail(message: Message): Promise<unknown>;
}

const SUBJECTS = {
  'sign-in': 'Your Synqroy code',
  admin: 'Your Synqroy admin code',
} as const;

const GMAIL_SETTINGS = [
  'SYNQROY_GMAIL_REFRESH_TOKEN',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'SYNQROY_MAIL_FROM',
] as const;

const gmailMissing = (config: Config): string[] =>
  GMAIL_SETTINGS.filter((name) => config[name] === undefined);

const hasGmail = (config: Config): boolean => gmailMissing(config).length === 0;

const hasSmtp = (config: Config): boolean =>
  config.SYNQROY_SMTP_HOST !== undefined &&
  config.SYNQROY_SMTP_USER !== undefined &&
  config.SYNQROY_SMTP_PASSWORD !== undefined;

/** Whether the settings name a way to send mail. */
export const hasMailService = (config: Config): boolean => hasGmail(config) || hasSmtp(config);

/** The way mail goes out, for the server's start-up lines. */
export const mailServiceName = (config: Config): string =>
  hasGmail(config) ? 'the Gmail API' : (config.SYNQROY_SMTP_HOST ?? '');

/** What Google answers: { error: 'invalid_grant' } or { error: { message } } on refusal. */
interface Reply {
  readonly access_token?: string;
  readonly error?: string | { readonly message?: string };
}

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

async function post(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Reply> {
  const response = await fetcher(url, {
    ...init,
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await response.json().catch(() => ({}))) as Reply;
  if (!response.ok) {
    const { error } = body;
    const why = typeof error === 'string' ? error : error?.message;
    throw new Error(`Google refused the mail (${String(response.status)} ${why ?? ''})`);
  }
  return body;
}

function gmailTransport(config: Config, fetcher: typeof fetch): Transport {
  // Only builds the message; nothing is sent over SMTP.
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true });
  return {
    async sendMail(message) {
      const token = await post(fetcher, GOOGLE_TOKEN_URL, {
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: config.GOOGLE_CLIENT_ID ?? '',
          client_secret: config.GOOGLE_CLIENT_SECRET ?? '',
          refresh_token: config.SYNQROY_GMAIL_REFRESH_TOKEN ?? '',
        }),
      });
      const built = await composer.sendMail(message);
      await post(fetcher, GMAIL_SEND_URL, {
        headers: {
          authorization: `Bearer ${token.access_token ?? ''}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ raw: (built.message as Buffer).toString('base64url') }),
      });
    },
  };
}

function smtpTransport(config: Config): Transport {
  const port = config.SYNQROY_SMTP_PORT;
  return nodemailer.createTransport({
    host: config.SYNQROY_SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: config.SYNQROY_SMTP_USER, pass: config.SYNQROY_SMTP_PASSWORD },
    // The library waits two minutes by default, with the person staring at a loading page.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

/** Why an admin's code was not sent, in words fit to show on the page. */
export class MailError extends Error {
  override readonly name = 'MailError';
}

const BLOCKED = ' This host may block mail ports: Render’s free plan blocks 465 and 587.';

function reason(error: unknown, config: Config): string {
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : String(error);
  const unreachable = ['ETIMEDOUT', 'ECONNECTION', 'ESOCKET'].includes(String(code));
  if (!unreachable && !/timeout/i.test(message)) return message;
  const missing = gmailMissing(config);
  // Say why SMTP was tried at all: one absent setting turns the Gmail API off.
  const gmail =
    missing.length === 0 ? '' : ` The Gmail API is off: this server has no ${missing.join(', ')}.`;
  return `${message}.${BLOCKED}${gmail}`;
}

/**
 * With a mail service: sends the code. Without one, on a server for this computer: prints it in
 * the server's window. Without one on a public server: says so and sends nothing, so a code is
 * never shown to anyone but its owner.
 */
export function mailerFor(
  config: Config,
  transport?: Transport,
  fetcher: typeof fetch = fetch,
): Mailer {
  if (!hasMailService(config)) {
    if (config.localOnly) return consoleMailer;
    return (_email, _code, purpose) => {
      const missing =
        'No mail service is set (SYNQROY_GMAIL_REFRESH_TOKEN and SYNQROY_MAIL_FROM, or SYNQROY_SMTP_*)';
      log(`${missing}: a sign-in code was not sent.`);
      if (purpose === 'admin') throw new MailError(`${missing}.`);
    };
  }
  const sender: Transport =
    transport ?? (hasGmail(config) ? gmailTransport(config, fetcher) : smtpTransport(config));
  const from = config.SYNQROY_MAIL_FROM ?? config.SYNQROY_SMTP_USER ?? '';
  return async (email, code, purpose = 'sign-in') => {
    try {
      await sender.sendMail({
        from,
        to: email,
        subject: SUBJECTS[purpose],
        text: `Your code is ${code}. It works for 10 minutes.\n\nIf you did not ask for it, ignore this message.`,
      });
    } catch (error) {
      log('A sign-in mail could not be sent:', error instanceof Error ? error.message : error);
      // People and developers get the same reply either way; an admin is told why.
      if (purpose === 'admin') throw new MailError(reason(error, config));
    }
  };
}
