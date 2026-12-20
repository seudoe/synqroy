/**
 * Gets the refresh token that lets Synqroy send mail by the Gmail API, and writes it with the
 * client id and secret into apps/backend/.env.local. Secrets are never printed.
 *
 *   node tools/scripts/gmail-token.mjs <path to client_secret_….json>
 *
 * The client needs http://localhost:53682 among its authorised redirect URIs.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const PORT = 53682;
const REDIRECT = `http://localhost:${PORT}`;
const ENV_FILE = fileURLToPath(new URL('../../apps/backend/.env.local', import.meta.url));

const file = process.argv[2];
if (!file) {
  console.error('Usage: node tools/scripts/gmail-token.mjs <client_secret_….json>');
  process.exit(1);
}
const json = JSON.parse(readFileSync(file, 'utf8'));
const client = json.web ?? json.installed;
const state = randomBytes(16).toString('hex');
const verifier = randomBytes(32).toString('base64url');

const consent = new URL('https://accounts.google.com/o/oauth2/v2/auth');
consent.search = new URLSearchParams({
  client_id: client.client_id,
  redirect_uri: REDIRECT,
  response_type: 'code',
  scope: 'https://www.googleapis.com/auth/gmail.send',
  access_type: 'offline',
  prompt: 'consent',
  state,
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
}).toString();

/** Sets `name=value` in .env.local, keeping every other line. */
function setEnv(values) {
  const text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  while (lines.at(-1) === '') lines.pop();
  for (const [name, value] of Object.entries(values)) {
    const at = lines.findIndex((line) => line.startsWith(`${name}=`));
    if (at === -1) lines.push(`${name}=${value}`);
    else lines[at] = `${name}=${value}`;
  }
  writeFileSync(ENV_FILE, lines.join(eol) + eol);
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, REDIRECT);
  if (url.searchParams.get('state') !== state) {
    response.writeHead(404).end();
    return;
  }
  let message;
  try {
    const code = url.searchParams.get('code');
    if (!code) throw new Error(url.searchParams.get('error') ?? 'Google sent no code');
    const reply = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.client_id,
        client_secret: client.client_secret,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }),
    });
    const body = await reply.json();
    if (!body.refresh_token) throw new Error(body.error ?? 'Google sent no refresh token');
    if (!String(body.scope).includes('gmail.send'))
      throw new Error('The permission to send mail was not ticked; run this again');
    setEnv({
      GOOGLE_CLIENT_ID: client.client_id,
      GOOGLE_CLIENT_SECRET: client.client_secret,
      SYNQROY_GMAIL_REFRESH_TOKEN: body.refresh_token,
    });
    message = `Done. The token is in ${ENV_FILE}`;
  } catch (error) {
    message = `Failed: ${error.message}`;
    process.exitCode = 1;
  }
  console.log(message);
  response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
  response.end(message);
  server.close();
});

server.listen(PORT, 'localhost', () => {
  console.log(`Open this address and sign in with the Gmail account that sends:\n\n${consent}\n`);
});
