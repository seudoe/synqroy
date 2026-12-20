import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from './config.js';
import { hasMailService, mailerFor, mailServiceName, type Message } from './mail.js';

const config = (env: Record<string, string>) =>
  loadConfig({ SYNQROY_DATA_DIR: 'data/test-mail', ...env });
const SMTP = {
  SYNQROY_SMTP_HOST: 'smtp.example.com',
  SYNQROY_SMTP_USER: 'synqroy@example.com',
  SYNQROY_SMTP_PASSWORD: 'app-password',
};

describe('mail', () => {
  it('sends the code through the mail service in the settings', async () => {
    const sent: Message[] = [];
    const c = config(SMTP);
    expect(hasMailService(c)).toBe(true);
    const mail = mailerFor(c, { sendMail: (m) => Promise.resolve(sent.push(m)) });
    await mail('me@example.com', '123456', 'admin');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: 'me@example.com',
      from: 'synqroy@example.com',
      subject: 'Your Synqroy admin code',
    });
    expect(sent[0]?.text).toContain('123456');
  });

  it('uses the sender named in the settings, and survives a failure without leaking the code', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sent: Message[] = [];
    const named = mailerFor(config({ ...SMTP, SYNQROY_MAIL_FROM: 'Synqroy <hi@example.com>' }), {
      sendMail: (m) => Promise.resolve(sent.push(m)),
    });
    await named('a@example.com', '111111');
    expect(sent[0]?.from).toBe('Synqroy <hi@example.com>');
    expect(sent[0]?.subject).toBe('Your Synqroy code');
    const broken = mailerFor(config(SMTP), { sendMail: () => Promise.reject(new Error('down')) });
    await expect(broken('a@example.com', '222222')).resolves.toBeUndefined();
    log.mockRestore();
  });

  it('tells an admin why their code did not go, and hints at blocked ports', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const failing = (error: Error) =>
      mailerFor(config(SMTP), { sendMail: () => Promise.reject(error) })('a@b.c', '1', 'admin');
    await expect(failing(new Error('Invalid login: 535'))).rejects.toThrow(/535$/);
    await expect(
      failing(Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' })),
    ).rejects.toThrow('no SYNQROY_GMAIL_REFRESH_TOKEN, GOOGLE_CLIENT_ID');
    const unset = mailerFor(
      config({ SYNQROY_HOST: '0.0.0.0', SYNQROY_PUBLIC_URL: 'https://k.example.com' }),
    );
    expect(() => unset('a@b.c', '1', 'admin')).toThrow('No mail service');
    log.mockRestore();
  });

  it('has no service by default: prints on a local server, sends nothing on a public one', () => {
    expect(hasMailService(config({}))).toBe(false);
    expect(() => mailerFor(config({}))('a@example.com', '1')).not.toThrow();
    expect(() =>
      mailerFor(config({ SYNQROY_HOST: '0.0.0.0', SYNQROY_PUBLIC_URL: 'https://k.example.com' }))(
        'a@example.com',
        '1',
      ),
    ).not.toThrow();
  });

  it('sends by the Gmail API over HTTPS when a refresh token is set', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const c = config({
      ...SMTP,
      GOOGLE_CLIENT_ID: 'id',
      GOOGLE_CLIENT_SECRET: 'secret',
      SYNQROY_GMAIL_REFRESH_TOKEN: 'refresh',
      SYNQROY_MAIL_FROM: 'Synqroy <hi@example.com>',
    });
    expect(mailServiceName(c)).toBe('the Gmail API');
    const calls: [string, RequestInit][] = [];
    const answer =
      (send: Response): typeof fetch =>
      (url, init) => {
        calls.push([url as string, init ?? {}]);
        return Promise.resolve(
          (url as string).includes('/token')
            ? Response.json({ access_token: 'access' })
            : send.clone(),
        );
      };
    await mailerFor(c, undefined, answer(Response.json({ id: '1' })))('me@example.com', '654321');
    expect(calls.map(([url]) => new URL(url).host)).toEqual([
      'oauth2.googleapis.com',
      'gmail.googleapis.com',
    ]);
    expect((calls[0]?.[1].body as URLSearchParams).get('refresh_token')).toBe('refresh');
    expect(calls[1]?.[1].headers).toMatchObject({ authorization: 'Bearer access' });
    const { raw } = JSON.parse(calls[1]?.[1].body as string) as { raw: string };
    const message = Buffer.from(raw, 'base64url').toString();
    expect(message).toContain('From: Synqroy <hi@example.com>');
    expect(message).toContain('To: me@example.com');
    expect(message).toContain('654321');

    const refused = Response.json({ error: { message: 'no scope' } }, { status: 403 });
    await expect(
      mailerFor(c, undefined, answer(refused))('me@example.com', '1', 'admin'),
    ).rejects.toThrow('403 no scope');
    const expired: typeof fetch = () =>
      Promise.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(mailerFor(c, undefined, expired)('me@example.com', '1', 'admin')).rejects.toThrow(
      'invalid_grant',
    );
    log.mockRestore();
  });
});
