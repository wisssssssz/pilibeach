const { createHmac, randomUUID } = require('node:crypto');
const { isIP } = require('node:net');
const { convert } = require('html-to-text');
const gmailOAuth = require('./gmail-oauth.cjs');

const MAX_BODY = 20000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const REFRESH_TOKEN = /^[A-Za-z0-9_.-]{8,512}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SMTP_EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i;
const INQUIRY_STATES = ['new', 'in_progress', 'resolved'];
const GET_ACTIONS = new Set(['site', 'session', 'workspace', 'inquiryThread', 'gmailOAuthStatus']);
const POST_ACTIONS = new Set([
  'login', 'verify', 'logout', 'resume', 'activity', 'inquiry', 'notify',
  'saveInquiry', 'saveOffer', 'saveSettings', 'sendReply', 'sendTestReply', 'receiveReply', 'connectGmail'
]);

function problem(status, code, rejected = false) {
  return Object.assign(new Error(code), { status, code, rejected });
}

function requireValue(condition) {
  if (!condition) throw problem(400, 'invalid_input');
}

function string(value, max, min = 0) {
  requireValue(typeof value === 'string');
  const trimmed = value.trim();
  requireValue(trimmed.length >= min && trimmed.length <= max && !trimmed.includes('\0'));
  return trimmed;
}

function enumValue(value, allowed) {
  requireValue(allowed.includes(value));
  return value;
}

function uuid(value) {
  requireValue(typeof value === 'string' && UUID.test(value));
  return value;
}

function version(value) {
  requireValue(Number.isInteger(value) && value > 0 && value <= 2147483647);
  return value;
}

async function bodyOf(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw problem(415, 'invalid_input');
  }
  if (Number(req.headers['content-length']) > MAX_BODY) throw problem(413, 'invalid_input');
  let body = req.body;
  if (body === undefined) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_BODY) throw problem(413, 'invalid_input');
      chunks.push(bytes);
    }
    body = Buffer.concat(chunks).toString('utf8');
  }
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { throw problem(400, 'invalid_input'); }
  }
  requireValue(body && typeof body === 'object' && !Array.isArray(body));
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY) throw problem(413, 'invalid_input');
  return body;
}

function settings(env) {
  const local = env.PILI_LOCAL_DEV === '1' && env.VERCEL !== '1';
  const origin = env.PILI_SITE_ORIGIN || (local ? 'http://localhost:3000' : '');
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw problem(503, 'not_configured');
  try {
    const upstream = new URL(url);
    if (upstream.protocol !== 'https:' && !(local && ['127.0.0.1', 'localhost'].includes(upstream.hostname))) {
      throw new Error('Invalid scheme');
    }
    return { local, origin, url: upstream.origin, key, secret: env.SUPABASE_SECRET_KEY, salt: env.PILI_RATE_LIMIT_SECRET };
  } catch { throw problem(503, 'not_configured'); }
}

async function upstream(config, path, { method = 'POST', body, token, service = false } = {}) {
  if (service && !config.secret) throw problem(503, 'not_configured');
  const key = service ? config.secret : config.key;
  const headers = { apikey: key };
  const bearer = token || (TOKEN.test(key) ? key : null);
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${config.url}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(8000)
    });
  } catch { throw problem(502, 'unavailable'); }
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const safeCodes = ['session_ended', 'session_limit', 'mfa_required', 'staff_only', 'inquiries_paused',
      'changed', 'invalid_input', 'reply_retry_expired', 'reply_transport_changed', 'gmail_reply_unconfirmed'];
    if (safeCodes.includes(payload?.message) && payload?.code === `PT${response.status}`) {
      throw problem(response.status, payload.message);
    }
    if (response.status === 429) throw problem(429, 'rate_limited');
    if (response.status === 401 || response.status === 403) throw problem(401, 'session_ended');
    if (path.startsWith('/auth/') && response.status < 500) throw problem(400, 'auth_failed');
    if (path === '/rest/v1/rpc/pili_touch_session' && payload?.code === 'PGRST202') {
      throw problem(503, 'idle_migration_required');
    }
    if (payload?.code === 'PGRST202' && /^\/rest\/v1\/rpc\/pili_(inquiry_thread|prepare_inquiry_reply|finish_inquiry_reply|receive_inquiry_reply)$/.test(path)) {
      throw problem(503, 'replies_migration_required');
    }
    if (payload?.code === 'PGRST202' && /\/pili_(claim|finish)_gmail_reply$/.test(path)) {
      throw problem(503, 'gmail_migration_required');
    }
    if (payload?.code === 'PGRST202' && path.startsWith('/rest/v1/rpc/pili_gmail_oauth_')) {
      throw problem(503, 'gmail_oauth_migration_required');
    }
    if (payload?.code === 'PGRST202' && /\/pili_(claim|finish)_gmail_notification$/.test(path)) {
      throw problem(503, 'notification_migration_required');
    }
    if (['22P02', '22007', '22008', '23502', '23514'].includes(payload?.code)) throw problem(400, 'invalid_input');
    throw problem(502, 'unavailable');
  }
  return payload;
}

function rpc(config, name, body = {}, token, service = false) {
  return upstream(config, `/rest/v1/rpc/pili_${name}`, { body, token, service });
}

function cookieName(config, name) { return config.local ? name : `__Secure-${name}`; }

function readTokens(req, config) {
  const pairs = req.headers.cookie?.split(';').map(piece => piece.trim()) || [];
  function read(name, pattern, maxLength) {
    const prefix = `${cookieName(config, name)}=`;
    const value = pairs.find(piece => piece.startsWith(prefix))?.slice(prefix.length);
    return value && value.length <= maxLength && pattern.test(value) ? value : null;
  }
  return { token: read('pili_session', TOKEN, 4096), refresh: read('pili_refresh', REFRESH_TOKEN, 512) };
}

function setTokens(res, config, { token, refresh }, maxAge) {
  const secure = config.local ? '' : '; Secure';
  const cookie = (name, value) => `${cookieName(config, name)}=${value || ''}; Path=/api/pili; Max-Age=${value ? maxAge : 0}; HttpOnly; SameSite=Strict${secure}`;
  res.setHeader('Set-Cookie', [cookie('pili_session', token), cookie('pili_refresh', refresh)]);
}

function tokenClaims(token) {
  // Unverified claims schedule renewal only. Supabase verifies the tokens used for access.
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); }
  catch { return {}; }
}

async function renewTokens(config, tokens, bufferMs = 60000) {
  if (!tokens.token) throw problem(401, 'session_ended');
  if (!tokens.refresh) return tokens;
  const current = tokenClaims(tokens.token);
  if (current?.exp * 1000 > Date.now() + bufferMs) return tokens;

  let result;
  try {
    result = await upstream(config, '/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: tokens.refresh } });
  } catch (error) {
    if (error.status === 400 || error.status === 401) throw problem(401, 'session_ended');
    throw error;
  }
  if (!TOKEN.test(result?.access_token) || typeof result.refresh_token !== 'string' || !REFRESH_TOKEN.test(result.refresh_token) ||
    !current?.session_id || tokenClaims(result.access_token)?.session_id !== current.session_id) {
    throw problem(401, 'session_ended');
  }
  return { token: result.access_token, refresh: result.refresh_token };
}

function applyDeadline(res, config, tokens, deadline, updateCookies = true) {
  const server_now = Date.now();
  const maxAge = Math.ceil((Date.parse(deadline) - server_now) / 1000);
  if (!(maxAge > 0)) throw problem(401, 'session_ended');
  if (updateCookies) setTokens(res, config, tokens, maxAge);
  return { expires_at: deadline, server_now };
}

async function sessionStatus(res, config, existing, idleMs) {
  const tokens = await renewTokens(config, existing);
  const touch = idleMs !== undefined && Boolean(tokens.refresh);
  const deadline = touch
    ? await rpc(config, 'touch_session', { p_idle_ms: idleMs }, tokens.token)
    : await rpc(config, 'session_deadline', {}, tokens.token);
  return applyDeadline(res, config, tokens, deadline, touch || tokens !== existing);
}

async function rateLimit(req, config, bucket, identity) {
  if (!config.salt || config.salt.length < 32) throw problem(503, 'not_configured');
  const forwarded = req.headers['x-vercel-forwarded-for'];
  const address = config.local ? req.socket.remoteAddress : forwarded;
  const subject = identity || (typeof address === 'string' && isIP(address) ? address : 'unknown');
  const digest = createHmac('sha256', config.salt).update(subject).digest('hex');
  if (!await rpc(config, 'take_rate_limit', { p_bucket: bucket, p_subject: digest }, null, true)) {
    throw problem(429, 'rate_limited');
  }
}

async function revokeAuth(config, token) {
  await upstream(config, '/auth/v1/logout?scope=local', { token });
}

async function login(req, res, config, body, previous) {
  const email = string(body.email, 254, 3).toLowerCase();
  requireValue(EMAIL.test(email) && typeof body.password === 'string' && body.password.length > 0 && body.password.length <= 256);
  await rateLimit(req, config, 'login_ip');
  await rateLimit(req, config, 'login_account', email);
  if (previous.token) {
    // Preserve an active session in another tab instead of replacing its cookie.
    const active = await sessionStatus(res, config, previous).catch(error => {
      if (error.status !== 401) throw error;
      return null;
    });
    if (active) return active;
    await revokeAuth(config, previous.token).catch(() => {});
  }
  let auth;
  try {
    auth = await upstream(config, '/auth/v1/token?grant_type=password', { body: { email, password: body.password } });
  } catch (error) {
    if (error.status === 400 || error.status === 401) throw problem(401, 'invalid_login');
    throw error;
  }
  const token = auth?.access_token;
  if (!token || !TOKEN.test(token)) throw problem(502, 'unavailable');
  try {
    if (!await rpc(config, 'is_staff', {}, token)) throw problem(403, 'staff_only');
    const user = await upstream(config, '/auth/v1/user', { method: 'GET', token });
    const factors = (user?.factors ?? []).filter(factor => factor.factor_type === 'totp');
    const verified = factors.find(factor => factor.status === 'verified');
    let factorId = verified?.id;
    let setupKey;
    if (!factorId) {
      for (const factor of factors.filter(item => item.status === 'unverified')) {
        await upstream(config, `/auth/v1/factors/${uuid(factor.id)}`, { method: 'DELETE', token });
      }
      const enrollment = await upstream(config, '/auth/v1/factors', {
        token, body: { factor_type: 'totp', issuer: 'Pili Beach Resort', friendly_name: 'Pili Beach Admin' }
      });
      factorId = enrollment?.id;
      setupKey = enrollment?.totp?.secret;
      if (!setupKey) throw problem(502, 'unavailable');
    }
    setTokens(res, config, { token }, 300);
    return { mfa: true, factor_id: uuid(factorId), setup_key: setupKey };
  } catch (error) {
    await revokeAuth(config, token).catch(() => {});
    throw error;
  }
}

async function verify(req, res, config, body, token) {
  const factor = uuid(body.factor_id);
  requireValue(typeof body.code === 'string' && /^\d{6}$/.test(body.code));
  await rateLimit(req, config, 'mfa_ip');
  if (!await rpc(config, 'is_staff', {}, token)) throw problem(401, 'session_ended');
  const path = `/auth/v1/factors/${factor}`;
  let result;
  try {
    const challenge = await upstream(config, `${path}/challenge`, { body: {}, token });
    result = await upstream(config, `${path}/verify`, { body: { challenge_id: challenge.id, code: body.code }, token });
  } catch (error) {
    if (error.status === 400) throw problem(400, 'invalid_code');
    throw error;
  }
  const upgraded = result?.access_token;
  if (!upgraded || !TOKEN.test(upgraded)) throw problem(502, 'unavailable');
  try {
    if (!result.refresh_token || !REFRESH_TOKEN.test(result.refresh_token)) throw problem(502, 'unavailable');
    const deadline = await rpc(config, 'admit_session', {}, upgraded);
    return applyDeadline(res, config, { token: upgraded, refresh: result.refresh_token }, deadline);
  } catch (error) {
    await revokeAuth(config, upgraded).catch(() => {});
    setTokens(res, config, {}, 0);
    throw error;
  }
}

async function submitInquiry(req, config, body) {
  if (body.website) return { received: true };
  const p_id = uuid(body.request_id);
  const p_name = string(body.name, 100, 2);
  const p_email = string(body.email, 254, 3);
  const p_phone = string(body.phone, 32);
  const p_topic = enumValue(body.topic, ['stay', 'event', 'general']);
  const p_message = string(body.message, 3000, 10);
  requireValue(EMAIL.test(p_email) && /^[0-9+(). -]*$/.test(p_phone));
  await rateLimit(req, config, 'inquiry_ip');
  const inquiry = await rpc(config, 'submit_inquiry', { p_id, p_name, p_email, p_phone, p_topic, p_message }, null, true);
  // An email outage must never discard an inquiry already accepted by Supabase.
  await notifyStaff(config, inquiry).catch(error => {
    console.warn('Inquiry email notification failed:', error.code || 'unavailable');
  });
  return { received: true };
}

async function resendRequest(path, body, idempotencyKey) {
  if (!process.env.RESEND_API_KEY) throw problem(503, 'email_not_configured');
  const headers = { Authorization: 'Bearer ' + process.env.RESEND_API_KEY };
  if (body) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let response;
  try {
    response = await fetch('https://api.resend.com' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers, body: body ? JSON.stringify(body) : undefined
    });
  } catch { throw problem(502, 'email_unavailable'); }
  if (!response.ok) {
    if (response.status === 403 && mailbox(body?.from) === 'onboarding@resend.dev') {
      const error = await response.json().catch(() => null);
      if (/only send testing emails to your own email address/i.test(error?.message || '')) {
        throw problem(403, 'email_test_recipient');
      }
    }
    throw problem(502, 'email_unavailable');
  }
  return response.json().catch(() => null);
}

async function notifyStaff(config, inquiry) {
  if (inquiry.notification_sent_at) return;
  if (inquiry.notification_gmail_attempt) throw problem(409, 'notification_unconfirmed');
  const { RESEND_FROM, PILI_INQUIRY_EMAIL } = process.env;
  const recipient = PILI_INQUIRY_EMAIL?.trim();
  if (!RESEND_FROM || !SMTP_EMAIL.test(recipient || '')) throw problem(503, 'email_not_configured');
  const replyTo = SMTP_EMAIL.test(inquiry.email) ? inquiry.email : undefined;
  const mail = {
    to: [recipient],
    subject: 'New website inquiry | Pili Beach Resort',
    text: `Name: ${inquiry.name}\nEmail: ${inquiry.email}\nPhone: ${inquiry.phone || 'Not supplied'}\nTopic: ${inquiry.topic}\n\n${inquiry.message}\n\nOpen the staff inbox: ${config.origin}/admin/`
  };
  try {
    const receipt = await resendRequest('/emails', { ...mail, from: RESEND_FROM, reply_to: replyTo },
      `pili-inquiry/${inquiry.id}`);
    if (!UUID.test(receipt?.id)) throw problem(502, 'email_unavailable');
  } catch (error) {
    if (error.code !== 'email_test_recipient') throw error;
    const oauth = activeGmailOAuth(config);
    if (!oauth) throw error;
    await notifyStaffViaGmail(config, oauth, inquiry.id, mail, replyTo);
    return;
  }
  await rpc(config, 'mark_notified', { p_id: inquiry.id }, null, true);
}

async function notifyStaffViaGmail(config, oauth, id, mail, replyTo) {
  const access = await connectedGmailAccess(config, oauth);
  const attempt = randomUUID();
  const claim = await rpc(config, 'claim_gmail_notification', { p_id: id, p_attempt: attempt }, null, true);
  if (claim === 'sent') return;
  if (claim !== 'claimed') throw problem(409, 'notification_unconfirmed');

  const finish = sent => rpc(config, 'finish_gmail_notification', {
    p_id: id, p_attempt: attempt, p_sent: sent
  }, null, true);
  try {
    await gmailOAuth.send(access, {
      ...mail, from: { name: 'Pili Beach Resort', address: oauth.sender },
      envelope: { from: oauth.sender, to: mail.to }, replyTo,
      messageId: `<pili-inquiry.${uuid(id)}@${oauth.sender.split('@')[1]}>`
    });
  } catch (error) {
    if (!error.rejected || !await finish(false).catch(() => false)) throw problem(502, 'notification_unconfirmed');
    if (error.code === 'gmail_oauth_reconnect') throw error;
    throw problem(502, 'notification_rejected');
  }
  // Keep the claim if Gmail may have sent the alert and recording the result failed.
  if (!await finish(true).catch(() => false)) throw problem(502, 'notification_unconfirmed');
}

function receivingDomain() {
  const domain = process.env.PILI_REPLY_DOMAIN?.trim().toLowerCase();
  if (!process.env.RESEND_WEBHOOK_SECRET ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return null;
  return domain;
}

function mailbox(value) {
  if (typeof value !== 'string') return null;
  const address = (value.match(/<([^<>]+)>\s*$/)?.[1] || value).trim().toLowerCase();
  return /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(address) ? address : null;
}

function testCopyRecipient(config) {
  if (!config.local || !process.env.RESEND_API_KEY || mailbox(process.env.RESEND_FROM) !== 'onboarding@resend.dev') {
    return null;
  }
  return mailbox(process.env.PILI_INQUIRY_EMAIL);
}

async function sendTestReply(config, token, body) {
  const recipient = testCopyRecipient(config);
  if (!recipient) throw problem(403, 'test_copy_unavailable');
  const inquiryId = uuid(body.inquiry_id);
  const copyId = uuid(body.copy_id);
  const message = string(body.message, 5000, 1);
  await rpc(config, 'notification_inquiry', { p_id: inquiryId }, token);
  const receipt = await resendRequest('/emails', {
    from: process.env.RESEND_FROM,
    to: [recipient],
    subject: '[Test copy] Your inquiry to Pili Beach Resort',
    text: 'Development test copy\n\n' + message
  }, `pili-test-reply/${inquiryId}/${copyId}`);
  if (!UUID.test(receipt?.id)) throw problem(502, 'reply_unconfirmed');
  return { sent: true, recipient };
}

function replyTransport() {
  const selected = process.env.PILI_REPLY_TRANSPORT;
  return ['gmail', 'gmail_oauth'].includes(selected) ? selected : 'resend';
}

function activeGmailOAuth(config) {
  return replyTransport() === 'gmail_oauth' && config.secret ? gmailOAuth.settings(config) : null;
}

function gmailContext(config, oauth, token) {
  return rpc(config, 'gmail_oauth_context', { p_email: oauth.sender, p_client_id: oauth.clientId }, token);
}

async function gmailOAuthStatus(config, token) {
  if (replyTransport() !== 'gmail_oauth') return { enabled: false };
  const oauth = activeGmailOAuth(config);
  if (!oauth) return { enabled: true, configured: false };
  const context = await gmailContext(config, oauth, token);
  return { enabled: true, configured: true, email: oauth.sender, connected: context.connected, can_connect: context.can_connect };
}

function setGmailStateCookie(res, config, value, age) {
  const name = cookieName(config, 'pili_gmail_oauth');
  const secure = config.local ? '' : '; Secure';
  res.setHeader('Set-Cookie', name + '=' + value + '; Path=' + gmailOAuth.CALLBACK +
    '; Max-Age=' + age + '; HttpOnly; SameSite=Lax' + secure);
}

async function connectGmail(res, config, token) {
  const oauth = activeGmailOAuth(config);
  if (!oauth) throw problem(503, 'gmail_oauth_not_configured');
  const context = await gmailContext(config, oauth, token);
  if (context.can_connect !== true) throw problem(403, 'gmail_oauth_owner_only');
  const start = gmailOAuth.begin(oauth, { user_id: uuid(context.user_id), session_id: uuid(context.session_id) });
  setGmailStateCookie(res, config, start.cookie, gmailOAuth.STATE_LIFETIME);
  return { authorization_url: start.url };
}

const GMAIL_CALLBACK_CODES = new Set(['gmail_oauth_state_expired', 'gmail_oauth_denied', 'gmail_oauth_exchange_failed',
  'gmail_oauth_not_configured', 'gmail_oauth_scope_missing', 'gmail_oauth_wrong_account',
  'gmail_oauth_migration_required', 'gmail_oauth_unavailable', 'session_ended']);

async function gmailOAuthCallback(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET');
    res.end();
    return;
  }
  let config;
  let redirect;
  try {
    config = settings(process.env);
    if (!config.origin) throw new Error('Missing site origin');
    redirect = new URL('/admin/', config.origin);
  } catch {
    res.statusCode = 503;
    res.end('The Gmail connection is not configured.');
    return;
  }

  const prefix = cookieName(config, 'pili_gmail_oauth') + '=';
  const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
  if (cookie) setGmailStateCookie(res, config, '', 0);
  let result = 'connected';
  try {
    const oauth = activeGmailOAuth(config);
    if (!oauth) throw problem(503, 'gmail_oauth_not_configured');
    const query = new URL(req.url, config.origin).searchParams;
    const pending = gmailOAuth.openState(oauth, cookie?.slice(prefix.length), query.get('state'));
    if (query.has('error')) throw problem(403, 'gmail_oauth_denied');
    const sealed = await gmailOAuth.complete(oauth, pending, query.get('code'));
    const saved = await rpc(config, 'gmail_oauth_save', {
      p_user_id: uuid(pending.userId), p_session_id: uuid(pending.sessionId),
      p_email: oauth.sender, p_client_id: oauth.clientId, p_sealed_refresh_token: sealed
    }, null, true);
    if (saved !== true) throw problem(401, 'session_ended');
  } catch (error) {
    result = GMAIL_CALLBACK_CODES.has(error.code) ? error.code : 'gmail_oauth_unavailable';
  }
  redirect.searchParams.set('gmail', result);
  res.statusCode = 303;
  res.setHeader('Location', redirect.href);
  res.end();
}

async function connectedGmailAccess(config, oauth) {
  const encrypted = await rpc(config, 'gmail_oauth_read', {
    p_email: oauth.sender, p_client_id: oauth.clientId
  }, null, true);
  if (!encrypted) throw problem(409, 'gmail_oauth_connect_required');
  return gmailOAuth.accessToken(oauth, encrypted);
}

async function gmailReplySender(config, token) {
  if (replyTransport() === 'gmail_oauth') {
    const oauth = activeGmailOAuth(config);
    if (!oauth) throw problem(503, 'gmail_oauth_not_configured');
    const context = await gmailContext(config, oauth, token);
    if (!context.connected) throw problem(409, 'gmail_oauth_connect_required');
    const access = await connectedGmailAccess(config, oauth);
    return { sender: oauth.sender, send: mail => gmailOAuth.send(access, mail) };
  }

  const sender = mailbox(process.env.GMAIL_SMTP_USER);
  const password = (process.env.GMAIL_SMTP_APP_PASSWORD || '').replace(/\s+/g, '');
  if (!sender || !SMTP_EMAIL.test(sender) || !/^[a-z0-9]{16}$/i.test(password)) {
    throw problem(503, 'gmail_not_configured');
  }
  const { createTransport } = require('nodemailer');
  return {
    sender,
    async send(mail) {
      const transport = createTransport({
        host: 'smtp.gmail.com', port: 465, secure: true,
        auth: { user: sender, pass: password },
        connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
        disableFileAccess: true, disableUrlAccess: true
      });
      try {
        const info = await transport.sendMail(mail);
        if (!info.accepted?.some(address => mailbox(address) === mail.to[0])) {
          throw problem(502, 'gmail_reply_unconfirmed');
        }
        return mail.messageId;
      } catch (error) {
        const rejected = ['EAUTH', 'EENVELOPE', 'EDNS'].includes(error?.code) || error?.command === 'CONN' ||
          (Number.isInteger(error?.responseCode) && error.responseCode >= 400 && error.responseCode < 600);
        if (!rejected) throw problem(502, 'gmail_reply_unconfirmed');
        throw problem(502, error.code === 'EAUTH' ? 'gmail_auth_failed' : 'gmail_reply_rejected', true);
      } finally {
        transport.close();
      }
    }
  };
}

async function sendGmailReply(config, token, data) {
  const delivery = await gmailReplySender(config, token);
  const sender = delivery.sender;
  const attempt = randomUUID();
  const reply = await rpc(config, 'claim_gmail_reply', { ...data, p_attempt: attempt }, token);
  if (reply.status === 'sent') return { sent: true, transport: reply.transport || 'gmail' };

  const domain = receivingDomain();
  const replyTo = domain ? `reply-${uuid(reply.route)}@${domain}` : sender;
  const messageId = `<pili-reply.${uuid(reply.id)}@${sender.split('@')[1]}>`;
  const finish = id => rpc(config, 'finish_gmail_reply', {
    p_reply_id: reply.id, p_attempt: attempt, p_message_id: id
  }, null, true);
  const recipient = mailbox(reply.to);
  if (!recipient || !SMTP_EMAIL.test(recipient) || recipient !== reply.to.trim().toLowerCase()) {
    if (!await finish(null).catch(() => false)) throw problem(502, 'gmail_reply_unconfirmed');
    throw problem(400, 'reply_recipient_invalid');
  }
  let deliveredId;
  try {
    deliveredId = await delivery.send({
      from: { name: 'Pili Beach Resort', address: sender },
      envelope: { from: sender, to: [recipient] },
      to: [recipient], replyTo, subject: reply.subject, text: reply.body, messageId
    });
  } catch (error) {
    if (!error.rejected || !await finish(null).catch(() => false)) throw problem(502, 'gmail_reply_unconfirmed');
    throw error;
  }

  // Keep the claim if Gmail accepted the reply and recording the acceptance failed.
  if (!await finish(deliveredId).catch(() => false)) throw problem(502, 'gmail_reply_unconfirmed');
  return { sent: true, transport: 'gmail' };
}

async function sendInquiryReply(config, token, body) {
  const data = {
    p_inquiry_id: uuid(body.inquiry_id),
    p_reply_id: uuid(body.reply_id),
    p_body: body.message === undefined ? null : string(body.message, 5000, 1)
  };
  if (replyTransport() !== 'resend') return sendGmailReply(config, token, data);

  const { RESEND_API_KEY, RESEND_FROM, PILI_INQUIRY_EMAIL } = process.env;
  if (!RESEND_API_KEY || !RESEND_FROM) throw problem(503, 'email_not_configured');
  const reply = await rpc(config, 'prepare_inquiry_reply', data, token);
  if (reply.status === 'sent') return { sent: true, transport: reply.transport || 'resend' };

  const domain = receivingDomain();
  const replyTo = domain ? `reply-${uuid(reply.route)}@${domain}` : mailbox(PILI_INQUIRY_EMAIL);
  const replyId = uuid(reply.id);
  let receipt;
  try {
    receipt = await resendRequest('/emails', {
      from: RESEND_FROM, to: [reply.to], subject: reply.subject, text: reply.body,
      ...(replyTo && { reply_to: replyTo })
    }, `pili-reply/${replyId}`);
    if (!UUID.test(receipt?.id)) throw problem(502, 'reply_unconfirmed');
  } catch (error) {
    await rpc(config, 'finish_inquiry_reply', { p_reply_id: replyId, p_provider_id: null }, null, true).catch(() => {});
    if (error.code === 'email_test_recipient') throw error;
    throw problem(502, 'reply_unconfirmed');
  }

  try {
    await rpc(config, 'finish_inquiry_reply', { p_reply_id: replyId, p_provider_id: receipt.id }, null, true);
  } catch { throw problem(502, 'reply_unconfirmed'); }
  return { sent: true, transport: 'resend' };
}

async function receiveInquiryReply(req, config) {
  const domain = receivingDomain();
  if (!domain) throw problem(503, 'email_not_configured');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 262144) throw problem(413, 'invalid_input');
    chunks.push(bytes);
  }
  const raw = Buffer.concat(chunks);
  const { Webhook } = await import('svix');
  try {
    new Webhook(process.env.RESEND_WEBHOOK_SECRET).verify(raw, {
      'svix-id': req.headers['svix-id'],
      'svix-timestamp': req.headers['svix-timestamp'],
      'svix-signature': req.headers['svix-signature']
    });
  } catch { throw problem(401, 'invalid_webhook'); }
  let event;
  try { event = JSON.parse(raw.toString('utf8')); }
  catch { throw problem(400, 'invalid_input'); }
  if (event?.type !== 'email.received') return { received: true };

  const id = uuid(event.data?.email_id);
  const email = await resendRequest('/emails/receiving/' + id);
  if (email?.id !== id) throw problem(502, 'email_unavailable');
  const sender = mailbox(email.from);
  if (!sender || !Array.isArray(email.to)) return { received: true };
  const suffix = '@' + domain;
  const recipients = Array.isArray(email.received_for) && email.received_for.length ? email.received_for : email.to;
  const route = recipients.map(mailbox)
    .filter(address => address?.startsWith('reply-') && address.endsWith(suffix))
    .map(address => address.slice('reply-'.length, -suffix.length))
    .find(token => UUID.test(token));
  if (!route) return { received: true };

  const plaintext = typeof email.text === 'string' ? email.text.trim() : '';
  const message = plaintext || (typeof email.html === 'string' ? convert(email.html.slice(0, 180000), {
    wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }]
  }) : '');
  const receivedAt = Date.parse(email.created_at);
  await rpc(config, 'receive_inquiry_reply', {
    p_route: route, p_from: sender,
    p_subject: String(email.subject || '').replaceAll('\0', '').slice(0, 200),
    p_body: message.replaceAll('\0', '').slice(0, 20000),
    p_provider_id: id, p_received_at: Number.isFinite(receivedAt) ? new Date(receivedAt).toISOString() : null
  }, null, true);
  return { received: true };
}

function offerInput(body) {
  const offer = body.offer;
  requireValue(offer && typeof offer === 'object' && offer.room_rates && typeof offer.room_rates === 'object');
  const start = string(offer.start_on, 10, 10);
  const end = string(offer.end_on, 10, 10);
  const date = /^20\d{2}-\d{2}-\d{2}$/;
  requireValue(date.test(start) && date.test(end) && end >= start);
  const rates = Object.entries(offer.room_rates);
  requireValue(!Array.isArray(offer.room_rates) && rates.length <= 4);
  for (const [room, range] of rates) {
    enumValue(room, ['lion', 'lizard', 'turtle', 'gecko']);
    requireValue(Array.isArray(range) && range.length === 2 && range.every(Number.isInteger)
      && range[0] > 0 && range[1] >= range[0] && range[1] <= 999999);
  }
  return {
    p_id: body.id === null ? null : uuid(body.id),
    p_version: body.id === null ? null : version(body.version),
    p_offer: {
      title: string(offer.title, 100, 3), description: string(offer.description, 1800, 10),
      details: string(offer.details, 2400), start_on: start, end_on: end, room_rates: Object.fromEntries(rates),
      status: enumValue(offer.status, ['draft', 'published', 'archived']),
      image: enumValue(offer.image, ['beach', 'pool', 'sunset']), action: enumValue(offer.action, ['book', 'call', 'inquire'])
    }
  };
}

async function route(req, res, config, url, action, body) {
  if (action === 'site') return rpc(config, 'site');
  if (action === 'inquiry') return submitInquiry(req, config, body);
  const tokens = readTokens(req, config);
  const { token } = tokens;
  if (action === 'login') return login(req, res, config, body, tokens);
  if (action === 'logout') {
    if (token) {
      try {
        const current = await renewTokens(config, tokens, 0);
        const results = await Promise.allSettled([
          rpc(config, 'end_session', {}, current.token), revokeAuth(config, current.token)
        ]);
        if (results.every(result => result.status === 'rejected' && result.reason.status !== 401)) {
          throw problem(502, 'unavailable');
        }
      } catch (error) {
        if (error.status !== 401) throw error;
      }
    }
    setTokens(res, config, {}, 0);
    return { signed_out: true };
  }
  if (!token) throw problem(401, 'session_ended');
  if (action === 'verify') return verify(req, res, config, body, token);
  if (action === 'resume') return sessionStatus(res, config, tokens);
  if (action === 'activity') {
    requireValue(Number.isInteger(body.idle_ms) && body.idle_ms >= 0 && body.idle_ms <= 60000);
    return sessionStatus(res, config, tokens, body.idle_ms);
  }
  if (action === 'session') {
    return { expires_at: await rpc(config, 'session_deadline', {}, token), server_now: Date.now() };
  }
  if (action === 'gmailOAuthStatus') return gmailOAuthStatus(config, token);
  if (action === 'connectGmail') return connectGmail(res, config, token);
  if (action === 'notify') {
    const inquiry = await rpc(config, 'notification_inquiry', { p_id: uuid(body.id) }, token);
    await notifyStaff(config, inquiry);
    return { notified: true };
  }
  if (action === 'inquiryThread') {
    const before = url.searchParams.get('before') || null;
    const beforeId = url.searchParams.get('before_id');
    requireValue(Boolean(before) === Boolean(beforeId) && (!before || (before.length <= 40 && Number.isFinite(Date.parse(before)))));
    const thread = await rpc(config, 'inquiry_thread', {
      p_inquiry_id: uuid(url.searchParams.get('inquiry_id')),
      p_before: before,
      p_before_id: beforeId ? uuid(beforeId) : null
    }, token);
    return { ...thread, test_recipient: testCopyRecipient(config), reply_transport: replyTransport() === 'resend' ? 'resend' : 'gmail' };
  }
  if (action === 'sendReply') return sendInquiryReply(config, token, body);
  if (action === 'sendTestReply') return sendTestReply(config, token, body);
  if (action === 'workspace') {
    const offset = Number(url.searchParams.get('offset') || 0);
    requireValue(Number.isInteger(offset) && offset >= 0 && offset <= 1000000);
    return rpc(config, 'workspace', {
      p_search: string(url.searchParams.get('search') || '', 120),
      p_status: enumValue(url.searchParams.get('status') || '', ['', ...INQUIRY_STATES]), p_offset: offset
    }, token);
  }
  if (action === 'saveInquiry') {
    await rpc(config, 'update_inquiry', {
      p_id: uuid(body.id), p_version: version(body.version),
      p_status: enumValue(body.status, INQUIRY_STATES), p_note: string(body.note, 3000)
    }, token);
  }
  if (action === 'saveOffer') await rpc(config, 'save_offer', offerInput(body), token);
  if (action === 'saveSettings') {
    requireValue(typeof body.inquiries_enabled === 'boolean');
    await rpc(config, 'save_settings', {
      p_version: version(body.version), p_notice: string(body.notice, 240), p_inquiries_enabled: body.inquiries_enabled
    }, token);
  }
  return { saved: true };
}

module.exports = async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  try {
    const url = new URL(req.url, 'http://localhost');
    const action = url.searchParams.get('action');
    if (!GET_ACTIONS.has(action) && !POST_ACTIONS.has(action)) throw problem(404, 'unknown_action');
    const method = GET_ACTIONS.has(action) ? 'GET' : 'POST';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      throw problem(405, 'method_not_allowed');
    }
    const config = settings(process.env);
    if (action === 'receiveReply') {
      res.end(JSON.stringify(await receiveInquiryReply(req, config)));
      return;
    }
    if (method === 'POST') {
      if (!config.origin) throw problem(503, 'not_configured');
      if (req.headers.origin !== config.origin || req.headers['sec-fetch-site'] === 'cross-site') {
        throw problem(403, 'forbidden');
      }
    }
    const result = await route(req, res, config, url, action, method === 'POST' ? await bodyOf(req) : null);
    res.end(JSON.stringify(result));
  } catch (error) {
    res.statusCode = error.status || 500;
    if (res.statusCode === 429) res.setHeader('Retry-After', '900');
    res.end(JSON.stringify({ error: error.status ? error.code : 'unavailable' }));
  }
};
module.exports.gmailOAuthCallback = gmailOAuthCallback;
