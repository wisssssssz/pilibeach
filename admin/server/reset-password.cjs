const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline/promises');
const { Writable } = require('node:stream');
const { parseEnv } = require('node:util');

const accountId = process.argv[2];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const jwt = /^[\w-]+\.[\w-]+\.[\w-]+$/;

async function askForPassword(email) {
  const silentOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createInterface({ input: process.stdin, output: silentOutput, terminal: true, historySize: 0 });
  async function ask(label) {
    process.stdout.write(label);
    try { return await prompt.question(''); } finally { process.stdout.write('\n'); }
  }

  try {
    console.log(`Resetting the Supabase password for ${email}.`);
    const password = await ask('New password (hidden): ');
    const repeated = await ask('Confirm new password (hidden): ');
    if (password !== repeated) throw new Error('The passwords did not match.');
    if (password.length < 12 || Buffer.byteLength(password) > 72) {
      throw new Error('Use at least 12 characters and no more than 72 UTF-8 bytes.');
    }
    return password;
  } finally {
    prompt.close();
  }
}

async function main() {
  if (!uuid.test(accountId || '')) throw new Error('Pass the User UID from Supabase Authentication → Users.');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run this command in an interactive terminal.');

  const config = parseEnv(readFileSync(join(__dirname, '..', '.env'), 'utf8'));
  const origin = new URL(config.SUPABASE_URL);
  const hosted = origin.protocol === 'https:' && /^[a-z0-9]{20}\.supabase\.co$/.test(origin.hostname);
  const local = origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname);
  if (!(hosted || local) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Use a standard hosted Supabase URL or a local Supabase URL in admin/.env.');
  }
  if (!config.SUPABASE_SECRET_KEY) throw new Error('Set SUPABASE_SECRET_KEY in admin/.env.');
  const headers = {
    apikey: config.SUPABASE_SECRET_KEY,
    'X-Supabase-API-Version': '2024-01-01',
    'Content-Type': 'application/json'
  };
  if (jwt.test(config.SUPABASE_SECRET_KEY)) headers.Authorization = `Bearer ${config.SUPABASE_SECRET_KEY}`;
  const endpoint = new URL(`/auth/v1/admin/users/${accountId}`, origin);
  const user = await fetch(endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!user.ok) throw new Error(`Supabase could not find or read this user (HTTP ${user.status}).`);
  const { email } = await user.json();
  if (!email) throw new Error('This account has no email sign-in address.');
  const password = await askForPassword(email);
  const updated = await fetch(endpoint, {
    method: 'PUT', headers, body: JSON.stringify({ password }), redirect: 'error', signal: AbortSignal.timeout(8000)
  });
  if (!updated.ok) {
    const error = await updated.json().catch(() => ({}));
    if (error.code === 'weak_password' || error.error_code === 'weak_password') {
      throw new Error('Supabase rejected the new password under the project’s password policy.');
    }
    throw new Error(`Supabase could not update the password (HTTP ${updated.status}).`);
  }
  await updated.body?.cancel();
  console.log('Password updated. Sign in with the new password.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
