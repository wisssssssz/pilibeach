const { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { createTransport } = require('nodemailer');

const CALLBACK = '/api/gmail/oauth/callback';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const STATE_LIFETIME = 600;
let accessCache;

function problem(status, code, rejected = false) {
  return Object.assign(new Error(code), { status, code, rejected });
}

function settings(site, env = process.env) {
  const { GOOGLE_OAUTH_CLIENT_ID: clientId, GOOGLE_OAUTH_CLIENT_SECRET: clientSecret,
    GOOGLE_OAUTH_REDIRECT_URI: redirectUri, PILI_GOOGLE_TOKEN_SECRET: secret } = env;
  const sender = env.GMAIL_OAUTH_SENDER?.trim().toLowerCase();
  if (!clientId || !clientSecret || !redirectUri || !/^[\w-]{43}$/.test(secret || '') ||
    !/^[a-z0-9.!#$%&'*+/=?^_|{}~-]+@(?:[a-z0-9-]+\.)+[a-z]{2,63}$/i.test(sender || '')) return null;
  try {
    const target = new URL(redirectUri);
    if ((target.protocol !== 'https:' && !(site.local && target.protocol === 'http:' &&
      ['localhost', '127.0.0.1'].includes(target.hostname))) ||
      target.origin !== site.origin || target.pathname !== CALLBACK || target.username || target.password ||
      target.search || target.hash || new URL(site.origin).origin !== site.origin) return null;
  } catch { return null; }
  return { clientId, clientSecret, redirectUri, sender, key: Buffer.from(secret, 'base64url') };
}

function aad(config, purpose) {
  return Buffer.from(['pili-gmail-v1', purpose, config.clientId, config.sender].join('\0'));
}

function seal(config, purpose, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.key, nonce);
  cipher.setAAD(aad(config, purpose));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return [nonce, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.');
}

function unseal(config, purpose, value) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid encrypted value');
  const parts = value.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[\w-]+$/.test(part))) throw new Error('Invalid encrypted value');
  const [nonce, tag, encrypted] = parts.map(part => Buffer.from(part, 'base64url'));
  if (nonce.length !== 12 || tag.length !== 16) throw new Error('Invalid encrypted value');
  const decipher = createDecipheriv('aes-256-gcm', config.key, nonce);
  decipher.setAAD(aad(config, purpose));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8'));
}

function begin(config, context) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirectUri,
    response_type: 'code', scope: 'openid email ' + SEND_SCOPE,
    access_type: 'offline', prompt: 'consent', login_hint: config.sender, state,
    code_challenge: challenge, code_challenge_method: 'S256'
  });
  const pending = {
    state, verifier, userId: context.user_id, sessionId: context.session_id,
    expiresAt: Date.now() + STATE_LIFETIME * 1000
  };
  return { url: url.href, cookie: seal(config, 'state:' + config.redirectUri, pending) };
}

function openState(config, cookie, state) {
  try {
    const saved = unseal(config, 'state:' + config.redirectUri, cookie);
    if (!/^[\w-]{43}$/.test(state || '') || !/^[\w-]{43}$/.test(saved.state) ||
      !/^[\w-]{43}$/.test(saved.verifier) || !Number.isFinite(saved.expiresAt) ||
      saved.expiresAt <= Date.now() || !timingSafeEqual(Buffer.from(state), Buffer.from(saved.state))) {
      throw new Error('State mismatch');
    }
    return saved;
  } catch { throw problem(400, 'gmail_oauth_state_expired'); }
}

async function tokenRequest(config, params) {
  let result;
  try {
    result = await fetch(TOKEN_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(7000),
      body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params })
    });
  } catch { throw problem(502, 'gmail_oauth_unavailable'); }
  const token = await result.json().catch(() => null);
  if (token?.error === 'invalid_grant' || token?.error === 'invalid_client') {
    throw problem(401, params.grant_type === 'refresh_token' ? 'gmail_oauth_reconnect' : 'gmail_oauth_exchange_failed');
  }
  if (!result.ok || typeof token?.access_token !== 'string' || !token.access_token) {
    throw problem(502, 'gmail_oauth_unavailable');
  }
  return token;
}

async function complete(config, pending, code) {
  if (typeof code !== 'string' || code.length > 2048 || !code.trim()) throw problem(400, 'gmail_oauth_exchange_failed');
  const token = await tokenRequest(config, {
    grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: config.redirectUri
  });
  if (typeof token.refresh_token !== 'string' || !token.refresh_token ||
    !token.scope?.split(/\s+/).includes(SEND_SCOPE)) throw problem(400, 'gmail_oauth_scope_missing');
  let identity;
  try {
    const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + token.access_token },
      redirect: 'error', signal: AbortSignal.timeout(7000)
    });
    if (!response.ok) throw new Error('Google identity unavailable');
    identity = await response.json();
  } catch { throw problem(502, 'gmail_oauth_unavailable'); }
  if (identity.email_verified !== true || identity.email?.toLowerCase() !== config.sender) {
    throw problem(403, 'gmail_oauth_wrong_account');
  }
  return seal(config, 'refresh', token.refresh_token);
}

async function accessToken(config, encrypted) {
  if (accessCache?.encrypted === encrypted && Date.now() < accessCache.until) return accessCache.token;
  let refresh;
  try { refresh = unseal(config, 'refresh', encrypted); }
  catch { throw problem(401, 'gmail_oauth_reconnect'); }
  if (typeof refresh !== 'string' || !refresh) throw problem(401, 'gmail_oauth_reconnect');
  const token = await tokenRequest(config, { grant_type: 'refresh_token', refresh_token: refresh });
  if (token.scope && !token.scope.split(/\s+/).includes(SEND_SCOPE)) throw problem(401, 'gmail_oauth_reconnect');
  accessCache = { encrypted, token: token.access_token, until: Date.now() + (Number(token.expires_in) - 60) * 1000 };
  return token.access_token;
}

async function send(access, mail) {
  // Stream transport builds RFC 2822 MIME locally without opening an SMTP connection.
  const formatter = createTransport({ streamTransport: true, buffer: true, newline: 'windows',
    disableFileAccess: true, disableUrlAccess: true });
  const { message } = await formatter.sendMail(mail).catch(() => { throw problem(400, 'reply_recipient_invalid', true); });
  let response;
  try {
    response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST', headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: message.toString('base64url') }), redirect: 'error', signal: AbortSignal.timeout(8000)
    });
  } catch { throw problem(502, 'gmail_reply_unconfirmed'); }
  if (response.status === 401 || response.status === 403) {
    accessCache = undefined;
    throw problem(403, response.status === 401 ? 'gmail_oauth_reconnect' : 'gmail_oauth_send_denied', true);
  }
  if ([400, 404, 413, 429].includes(response.status)) throw problem(response.status, 'gmail_reply_rejected', true);
  const receipt = await response.json().catch(() => null);
  if (!response.ok || typeof receipt?.id !== 'string' || !receipt.id) throw problem(502, 'gmail_reply_unconfirmed');
  return receipt.id;
}

module.exports = { CALLBACK, STATE_LIFETIME, settings, begin, openState, complete, accessToken, send };
