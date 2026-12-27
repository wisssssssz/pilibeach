'use strict';

const byId = id => document.getElementById(id);
const ACTIVITY_SYNC_MS = 15000;
const STAFF_REQUESTS = new Set(['workspace', 'notify', 'saveInquiry', 'saveOffer', 'saveSettings',
  'inquiryThread', 'sendReply', 'sendTestReply', 'gmailOAuthStatus', 'connectGmail']);
const state = { session: 0, page: 'inbox', search: '', filter: '', offset: 0, workspace: null, inquiry: null, thread: null, offer: null, factor: null, load: 0 };
let sessionVersion = 0;
let lastInteraction = null;
let lastActivityRequestAt = 0;
let activityTimer;
let activityRequest;
let checkingExpiry = false;
let gmailReturn = new URLSearchParams(window.location?.search || '').get('gmail');
const views = {
  inbox: ['Guest inquiries', 'Review guest messages and track follow-up with your team.'],
  offers: ['Seasonal offers', 'Draft, schedule, and publish the offers guests see on the resort website.'],
  settings: ['Website settings', 'Manage the public notice and whether guests can send inquiries.'],
  activity: ['Activity log', 'Review the 25 most recent staff actions.']
};
const topics = { stay: 'Stay or booking', event: 'Party or event', general: 'General inquiry' };
const statuses = { new: 'New', in_progress: 'In progress', resolved: 'Resolved' };
const rooms = { lion: 'Lion Villa', lizard: 'Lizard Bungalow', turtle: 'Turtle Bungalow', gecko: 'Gecko Bungalow' };
const photos = { beach: '/images/gallery/9.jpg', pool: '/images/gallery/2.jpg', sunset: '/images/gallery/sunset.png' };
const messages = {
  not_configured: 'The staff portal needs its Supabase configuration. Ask the site owner to complete setup.',
  invalid_login: 'Sign-in failed. Check your staff email and password.', auth_failed: 'Authentication could not be completed. Try signing in again.',
  staff_only: 'Your sign-in was verified. Ask the site owner to grant this account access to the staff portal.',
  invalid_code: 'That code didn’t verify. Use a fresh code from your authenticator.',
  rate_limited: 'Too many requests. Wait up to 15 minutes and try again.',
  session_limit: 'This account already has two active sessions. Sign out on another device or wait for one to end.',
  session_ended: 'Your session ended. Sign in again to continue.',
  idle_migration_required: 'Apply the admin inactivity migration in Supabase to enable activity-based sign-out.',
  replies_migration_required: 'Apply the inquiry replies migration in Supabase to enable email replies.',
  gmail_migration_required: 'Apply the Gmail replies migration in Supabase to enable Gmail sending.',
  gmail_oauth_migration_required: 'Apply the Gmail OAuth migration in Supabase to connect Gmail.',
  server_outdated: 'This server is running an older version. Restart the local admin server or update the deployment, then try again.',
  invalid_input: 'Check the form fields and try again.',
  changed: 'This item changed while you were editing. Reopen it to get the latest version before saving.',
  email_not_configured: 'Resend needs its sender and recipient configuration before it can send notifications.',
  email_test_recipient: 'Resend’s test sender can only email the address on your Resend account. Use that address for test inquiries or configure a verified sending domain.',
  test_copy_unavailable: 'Test copies require a local preview with Resend’s test sender and a configured development inbox.',
  email_unavailable: 'Resend could not accept this notification. The inquiry is saved. Retry the notification later.',
  notification_migration_required: 'Apply the Gmail notifications migration in Supabase to enable Gmail alerts.',
  notification_unconfirmed: 'Gmail could not confirm the alert. Check Gmail Sent for the notification.',
  notification_rejected: 'Gmail rejected the notification. The inquiry is saved. Retry the notification later.',
  reply_unconfirmed: 'Reply delivery could not be confirmed. Check the thread and retry the saved reply.',
  reply_retry_expired: 'The retry window has ended. Check Resend for the earlier attempt before sending a new reply.',
  reply_transport_changed: 'The sending provider changed. Open the saved reply as a draft and check its earlier send status before sending.',
  gmail_not_configured: 'Set GMAIL_SMTP_USER and GMAIL_SMTP_APP_PASSWORD in the server environment to send through Gmail.',
  gmail_auth_failed: 'Gmail rejected the sign-in. Check the Gmail address and its Google app password.',
  gmail_reply_rejected: 'Gmail rejected the message. The reply is saved and can be retried.',
  gmail_reply_unconfirmed: 'Gmail delivery could not be confirmed. Check Gmail Sent before composing a new reply.',
  gmail_oauth_not_configured: 'Complete the Google OAuth settings on the server before connecting Gmail.',
  gmail_oauth_connect_required: 'Open Website settings and select Connect Gmail before sending.',
  gmail_oauth_owner_only: 'Sign in to this admin portal with the Gmail owner’s account to connect it.',
  gmail_oauth_state_expired: 'The Google connection expired. Select Connect Gmail and try again.',
  gmail_oauth_denied: 'Google authorization was canceled. Select Connect Gmail to try again.',
  gmail_oauth_exchange_failed: 'Google could not complete the connection. Check the OAuth client and callback URL.',
  gmail_oauth_scope_missing: 'Select Connect Gmail again and approve the Gmail sending permission.',
  gmail_oauth_wrong_account: 'Choose the Gmail account listed in Website settings when Google asks you to sign in.',
  gmail_oauth_reconnect: 'The Gmail authorization expired. Reconnect Gmail in Website settings.',
  gmail_oauth_send_denied: 'Gmail declined access to send this reply. Check the Gmail API and sending permission in Google Cloud.',
  gmail_oauth_unavailable: 'Google’s connection service could not be reached. Try again in a moment.',
  reply_recipient_invalid: 'The email address on this inquiry could not be used as a single recipient.',
  unavailable: 'The service could not be reached. Try again in a moment.'
};
const receivedDate = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' });
const receivedTime = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila' });

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function feedback(id, text = '', error = false) {
  const node = byId(id);
  node.textContent = text;
  node.hidden = !text;
  node.dataset.kind = error ? 'error' : 'info';
}

function errorMessage(error) { return messages[error.code] || messages.unavailable; }

async function request(action, { data, params } = {}) {
  const version = sessionVersion;
  if (STAFF_REQUESTS.has(action) && activityRequest) {
    await activityRequest;
    if (version !== sessionVersion) throw Object.assign(new Error('session_ended'), { code: 'session_ended' });
  }
  const query = new URLSearchParams({ action, ...params });
  const response = await fetch(`/api/pili?${query}`, {
    method: data ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin',
    headers: data ? { 'Content-Type': 'application/json' } : {}, body: data ? JSON.stringify(data) : undefined
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = result.error === 'unknown_action' ? 'server_outdated'
      : result.error || (response.status === 404 || response.status === 405 ? 'not_configured' : 'unavailable');
    if (code === 'session_ended' && state.session && sessionVersion === version) showLogin(messages.session_ended);
    throw Object.assign(new Error(code), { code });
  }
  return result;
}

function busy(button, operation) {
  return async event => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try { await operation(); } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  };
}

function bindForm(id, operation) {
  const form = byId(id);
  form.addEventListener('submit', busy(form.querySelector('[type="submit"]'), () => operation(form)));
}

function formValues(form) { return Object.fromEntries(new FormData(form)); }

function setPasswordVisible(visible) {
  byId('staff-password').type = visible ? 'text' : 'password';
  const toggle = byId('password-toggle');
  toggle.textContent = visible ? 'Hide' : 'Show';
  toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
}

function showLogin(message = '', focus = true) {
  sessionVersion++;
  state.session = 0;
  clearTimeout(activityTimer);
  activityTimer = undefined;
  lastInteraction = null;
  lastActivityRequestAt = 0;
  state.workspace = state.inquiry = state.thread = state.offer = state.factor = null;
  state.load++;
  state.page = 'inbox';
  state.search = state.filter = '';
  state.offset = 0;
  byId('workspace').hidden = true;
  byId('gmail-oauth-settings').hidden = true;
  byId('gmail-oauth-status').textContent = '';
  feedback('gmail-oauth-feedback');
  byId('sign-in').hidden = false;
  byId('sign-in-form').hidden = false;
  byId('verify-form').hidden = true;
  byId('auth-setup').hidden = true;
  byId('setup-key').value = '';
  byId('sign-in-title').textContent = 'Resort administration';
  byId('sign-in-copy').textContent = 'Sign in to manage guest inquiries and seasonal offers.';
  setPasswordVisible(false);
  document.querySelector('.skip-link').href = '#main-content';
  for (const id of ['inquiry-rows', 'offer-list', 'activity-rows', 'inquiry-contact', 'inquiry-message', 'inquiry-title', 'inquiry-meta', 'thread-messages', 'reply-recipient', 'reply-test-recipient']) byId(id).replaceChildren();
  for (const id of ['sign-in-form', 'verify-form', 'inquiry-form', 'reply-form', 'offer-form', 'settings-form', 'inquiry-search']) byId(id).reset();
  feedback('sign-in-feedback', message, Boolean(message));
  if (focus) byId('sign-in-title').focus();
}

function sessionRequest(action, prepare = () => ({})) {
  const send = async () => {
    const data = prepare();
    return data && request(action, { data });
  };
  // Tabs share the Auth cookies, so serialize requests that can rotate them.
  return navigator.locks ? navigator.locks.request('pili-admin-session', send) : send();
}

function applySessionDeadline(session) {
  const remaining = Date.parse(session.expires_at) - session.server_now;
  if (!(remaining > 0)) {
    showLogin(messages.session_ended);
    return false;
  }
  state.session = Date.now() + remaining;
  return true;
}

function queueActivity() {
  if (!state.session || lastInteraction === null || activityRequest || activityTimer !== undefined) return;
  const wait = lastActivityRequestAt + ACTIVITY_SYNC_MS - Date.now();
  if (wait > 0) {
    activityTimer = setTimeout(() => {
      activityTimer = undefined;
      queueActivity();
    }, wait);
    return;
  }

  const version = sessionVersion;
  const interactionAt = lastInteraction;
  lastInteraction = null;
  lastActivityRequestAt = Date.now();
  activityRequest = sessionRequest('activity', () => {
    const idle_ms = Math.max(0, Date.now() - interactionAt);
    return sessionVersion === version && idle_ms <= 60000 ? { idle_ms } : null;
  }).then(session => {
    if (session && sessionVersion === version) applySessionDeadline(session);
  }).catch(error => {
    if (sessionVersion === version && error.code === 'idle_migration_required') {
      feedback('workspace-feedback', errorMessage(error), true);
    }
  }).finally(() => {
    activityRequest = null;
    queueActivity();
  });
}

async function checkExpiry() {
  if (!state.session || Date.now() < state.session || checkingExpiry) return;
  const version = sessionVersion;
  checkingExpiry = true;
  try {
    // Another tab may have renewed the idle deadline. Ask before closing this view.
    const session = await sessionRequest('resume', () => sessionVersion === version ? {} : null);
    if (session && sessionVersion === version) applySessionDeadline(session);
  } catch {
    if (sessionVersion === version) showLogin(messages.session_ended);
  } finally {
    checkingExpiry = false;
  }
}

function startWorkspace(session) {
  if (!applySessionDeadline(session)) return;
  sessionVersion++;
  state.factor = null;
  byId('setup-key').value = '';
  byId('verify-form').reset();
  byId('sign-in').hidden = true;
  byId('workspace').hidden = false;
  document.querySelector('.skip-link').href = '#staff-content';
  byId('inbox-empty').hidden = false;
  byId('inbox-empty').textContent = 'Loading inquiries…';
  byId('inquiry-table-wrap').hidden = true;
  byId('pagination').hidden = true;
  feedback('workspace-feedback');
  if (gmailReturn) {
    const result = gmailReturn;
    gmailReturn = null;
    const url = new URL(window.location.href);
    url.searchParams.delete('gmail');
    window.history.replaceState(null, '', url);
    selectPage('settings');
    if (Object.hasOwn(messages, result) || result === 'connected') {
      feedback('gmail-oauth-feedback', result === 'connected' ? 'Gmail connected for inquiry replies.' : messages[result], result !== 'connected');
    }
  } else {
    selectPage('inbox');
  }
  return loadWorkspace();
}

function showVerification(result) {
  state.factor = result.factor_id;
  byId('sign-in-title').textContent = result.setup_key ? 'Set up your authenticator' : 'Verify your sign-in';
  byId('sign-in-copy').textContent = result.setup_key ? 'Add Pili Beach to your authenticator app, then enter the code it generates.' : 'Enter the six-digit code from your authenticator app.';
  byId('auth-setup').hidden = !result.setup_key;
  byId('setup-key').value = result.setup_key || '';
  byId('sign-in-form').hidden = true;
  byId('verify-form').hidden = false;
  byId('sign-in-title').focus();
}

async function loadWorkspace({ fillSettings = true } = {}) {
  const sequence = ++state.load;
  try {
    const result = await request('workspace', { params: { search: state.search, status: state.filter, offset: state.offset } });
    if (!state.session || sequence !== state.load) return;
    if (state.offset && state.offset >= result.inquiry_count) {
      state.offset = Math.max(0, Math.floor((result.inquiry_count - 1) / 25) * 25);
      return loadWorkspace({ fillSettings });
    }
    state.workspace = result;
    renderInbox();
    renderOffers();
    renderActivity();
    if (fillSettings) {
      byId('settings-form').elements.notice.value = result.settings.notice;
      byId('settings-form').elements.inquiries_enabled.checked = result.settings.inquiries_enabled;
    }
    return true;
  } catch (error) {
    if (state.session && sequence === state.load) {
      if (!state.workspace) byId('inbox-empty').textContent = 'Inquiries could not be loaded.';
      feedback('workspace-feedback', errorMessage(error), true);
    }
    return false;
  }
}

async function loadGmailSettings() {
  const panel = byId('gmail-oauth-settings');
  const connect = byId('connect-gmail');
  const version = sessionVersion;
  panel.hidden = true;
  connect.hidden = true;
  try {
    const status = await request('gmailOAuthStatus');
    if (state.page !== 'settings' || version !== sessionVersion || !status.enabled) return;
    panel.hidden = false;
    if (!status.configured) {
      byId('gmail-oauth-status').textContent = messages.gmail_oauth_not_configured;
      return;
    }
    byId('gmail-oauth-status').textContent = status.connected
      ? 'Sending account: ' + status.email
      : 'Connect ' + status.email + ' to send inquiry replies.';
    connect.hidden = !status.can_connect;
    connect.textContent = status.connected ? 'Reconnect Gmail' : 'Connect Gmail';
  } catch (error) {
    if (state.page !== 'settings' || version !== sessionVersion) return;
    panel.hidden = false;
    byId('gmail-oauth-status').textContent = errorMessage(error);
  }
}

function selectPage(page) {
  state.page = page;
  state.inquiry = state.thread = state.offer = null;
  byId('page-title').textContent = views[page][0];
  byId('page-summary').textContent = views[page][1];
  for (const view of Object.keys(views)) byId(view).hidden = view !== page;
  document.querySelectorAll('[data-page]').forEach(button => {
    if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  byId('inquiry-detail').hidden = byId('offer-editor').hidden = true;
  byId('new-offer').hidden = page !== 'offers';
  byId('page-title').focus();
  if (page === 'settings') {
    feedback('gmail-oauth-feedback');
    loadGmailSettings();
  }
}

function badge(label, status) {
  const node = element('span', label, 'badge');
  node.dataset.status = status;
  return node;
}

function dateNode(value, formatter = receivedDate) {
  const node = element('time', formatter.format(new Date(value)));
  node.dateTime = value;
  return node;
}

function button(label, handler) {
  const node = element('button', label, 'button secondary compact');
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}

function row(...items) {
  const tr = element('tr');
  for (const item of items) {
    const td = element('td');
    td.append(item);
    tr.append(td);
  }
  return tr;
}

function renderInbox() {
  const data = state.workspace;
  byId('nav-inquiries').textContent = data.new_count;
  byId('nav-inquiries').hidden = data.new_count === 0;
  document.querySelectorAll('[data-filter]').forEach(control => control.setAttribute('aria-pressed', String(control.dataset.filter === state.filter)));
  const hasRows = data.inquiries.length > 0;
  byId('inbox-empty').hidden = hasRows;
  byId('inbox-empty').textContent = state.search || state.filter ? 'No inquiries match these filters.' : 'Guest inquiries will appear here when someone submits the website form.';
  byId('inquiry-table-wrap').hidden = !hasRows;
  byId('inquiry-rows').replaceChildren(...data.inquiries.map(item => {
    const guest = element('div');
    guest.append(element('strong', item.name), element('small', item.email));
    const open = button('Open', () => openInquiry(item.id));
    open.setAttribute('aria-label', `Open inquiry from ${item.name}`);
    return row(guest, topics[item.topic], dateNode(item.created_at), badge(statuses[item.status], item.status), open);
  }));
  byId('pagination').hidden = !hasRows;
  byId('page-range').textContent = `${state.offset + 1}–${state.offset + data.inquiries.length} of ${data.inquiry_count}`;
  byId('previous-page').disabled = state.offset === 0;
  byId('next-page').disabled = state.offset + 25 >= data.inquiry_count;
}

function openInquiry(id) {
  const inquiry = state.workspace?.inquiries.find(item => item.id === id);
  if (!inquiry) return;
  state.inquiry = inquiry;
  state.thread = {
    id: inquiry.id, messages: [], hasEarlier: false, load: 0, sending: false,
    draft: null, testRecipient: null, testDraft: null, transport: 'resend'
  };
  byId('inquiry-title').textContent = inquiry.name;
  byId('inquiry-meta').textContent = topics[inquiry.topic];
  const contacts = [['Email', inquiry.email], ['Phone', inquiry.phone]].filter(([, value]) => value);
  byId('inquiry-contact').replaceChildren(...contacts.map(([label, value]) => {
    const group = element('div');
    group.append(element('dt', label), element('dd', value));
    return group;
  }));
  byId('inquiry-message').textContent = inquiry.message;
  byId('inquiry-message-time').dateTime = inquiry.created_at;
  byId('inquiry-message-time').textContent = `${receivedTime.format(new Date(inquiry.created_at))} PHT`;
  renderNotificationStatus(inquiry);
  byId('inquiry-form').elements.status.value = inquiry.status;
  byId('inquiry-form').elements.note.value = inquiry.staff_note;
  byId('reply-form').reset();
  setReplyBusy(state.thread, false);
  byId('send-test-copy').hidden = true;
  byId('reply-test-recipient').hidden = true;
  byId('reply-recipient').textContent = `To ${inquiry.email}`;
  byId('thread-messages').replaceChildren();
  byId('earlier-replies').hidden = true;
  feedback('thread-feedback');
  feedback('reply-feedback');
  feedback('inquiry-feedback');
  byId('inquiry-detail').hidden = false;
  byId('inquiry-title').focus();
  loadThread(state.thread);
}

function renderNotificationStatus(inquiry) {
  const sent = Boolean(inquiry.notification_sent_at);
  const unconfirmed = Boolean(inquiry.notification_gmail_attempt);
  byId('notification-status').textContent = sent ? 'Email notification sent.'
    : unconfirmed ? messages.notification_unconfirmed : 'Email notification pending.';
  byId('retry-notification').hidden = sent || unconfirmed;
}

function threadIsOpen(thread) {
  return Boolean(state.session && thread && state.thread === thread && state.inquiry?.id === thread.id);
}

function renderThread(thread) {
  byId('earlier-replies').hidden = !thread.hasEarlier;
  byId('send-test-copy').hidden = !thread.testRecipient;
  byId('reply-test-recipient').hidden = !thread.testRecipient;
  byId('reply-test-recipient').textContent = thread.testRecipient ? `Test copies go to ${thread.testRecipient}.` : '';
  byId('thread-messages').replaceChildren(...thread.messages.map(message => {
    const guest = message.status === 'received';
    const entry = element('li', undefined, guest ? 'thread-message' : 'thread-message staff-reply');
    const meta = element('p', undefined, 'thread-meta');
    const time = dateNode(message.created_at, receivedTime);
    time.append(' PHT');
    meta.append(element('strong', guest ? 'Guest follow-up' : 'Staff reply'), time);
    if (!guest) {
      if (message.author) meta.append(element('span', message.author));
      const provider = message.transport === 'gmail' ? 'Gmail' : 'Resend';
      const label = message.status === 'sent' ? 'Accepted by ' + provider
        : message.gmail_sending ? 'Check Gmail Sent' : 'Send unconfirmed';
      meta.append(element('span', label));
    }
    entry.append(meta, element('p', message.body, 'guest-message'));
    if (['failed', 'pending'].includes(message.status)) {
      const actions = element('div', undefined, 'form-actions');
      const replyTime = receivedTime.format(new Date(message.created_at));
      if ((message.transport || 'resend') !== thread.transport) {
        const draft = button('Use as draft', () => {
          if (thread.sending) return;
          const editor = byId('reply-form').elements.message;
          editor.value = message.body;
          thread.draft = null;
          editor.focus();
        });
        draft.setAttribute('aria-label', `Use reply from ${replyTime} as a draft`);
        actions.append(draft);
      } else if (!message.gmail_sending) {
        const retry = button('Retry sending', () => sendThreadReply(thread, message.id));
        retry.setAttribute('aria-label', `Retry sending reply from ${replyTime}`);
        actions.append(retry);
      }
      if (thread.testRecipient) {
        const test = button('Send test copy', () => sendTestCopy(thread, message.body));
        test.setAttribute('aria-label', `Send test copy of reply from ${replyTime}`);
        actions.append(test);
      }
      if (actions.childElementCount) entry.append(actions);
    }
    return entry;
  }));
}

async function loadThread(thread, earlier = false) {
  if (!threadIsOpen(thread)) return;
  const first = earlier ? thread.messages[0] : null;
  if (earlier && (!first || !thread.hasEarlier)) return;
  const sequence = ++thread.load;
  const list = byId('thread-messages');
  list.setAttribute('aria-busy', 'true');
  byId('refresh-thread').disabled = true;
  byId('earlier-replies').disabled = true;
  feedback('thread-feedback', earlier ? 'Loading earlier replies…' : 'Loading replies…');
  try {
    const result = await request('inquiryThread', { params: {
      inquiry_id: thread.id,
      ...(first && { before: first.created_at, before_id: first.id })
    } });
    if (!threadIsOpen(thread) || thread.load !== sequence) return;
    thread.messages = earlier ? [...result.messages, ...thread.messages] : result.messages;
    thread.hasEarlier = result.has_earlier;
    thread.testRecipient = result.test_recipient ?? null;
    thread.transport = result.reply_transport === 'gmail' ? 'gmail' : 'resend';
    feedback('thread-feedback');
    renderThread(thread);
  } catch (error) {
    if (threadIsOpen(thread) && thread.load === sequence) feedback('thread-feedback', errorMessage(error), true);
  } finally {
    if (threadIsOpen(thread) && thread.load === sequence) {
      list.removeAttribute('aria-busy');
      byId('refresh-thread').disabled = false;
      byId('earlier-replies').disabled = false;
    }
  }
}

function setReplyBusy(thread, busy) {
  thread.sending = busy;
  if (!threadIsOpen(thread)) return;
  for (const control of [byId('reply-form').querySelector('[type="submit"]'), byId('send-test-copy')]) {
    control.disabled = busy;
    if (busy) control.setAttribute('aria-busy', 'true');
    else control.removeAttribute('aria-busy');
  }
}

async function sendTestCopy(thread, message) {
  if (!threadIsOpen(thread) || thread.sending || !thread.testRecipient) return;
  if (!message) {
    feedback('reply-feedback', 'Write a reply before sending a test copy.', true);
    return;
  }
  if (thread.testDraft?.message !== message) thread.testDraft = { id: crypto.randomUUID(), message };
  setReplyBusy(thread, true);
  feedback('reply-feedback', 'Sending test copy…');
  try {
    const result = await request('sendTestReply', { data: { inquiry_id: thread.id, copy_id: thread.testDraft.id, message } });
    thread.testDraft = null;
    if (threadIsOpen(thread)) feedback('reply-feedback', `Resend accepted the test copy for ${result.recipient}.`);
  } catch (error) {
    if (threadIsOpen(thread)) {
      const detail = error.code === 'email_test_recipient'
        ? 'Resend rejected the development inbox. Set PILI_INQUIRY_EMAIL to the address on your Resend account.'
        : errorMessage(error);
      feedback('reply-feedback', detail, true);
    }
  } finally {
    setReplyBusy(thread, false);
  }
}

async function sendThreadReply(thread, id, message) {
  if (!threadIsOpen(thread) || thread.sending) return;
  const form = byId('reply-form');
  setReplyBusy(thread, true);
  feedback('reply-feedback', 'Sending reply…');
  try {
    const result = await request('sendReply', { data: { inquiry_id: thread.id, reply_id: id, message } });
    if (!threadIsOpen(thread)) return;
    if (thread.draft?.id === id) {
      if (form.elements.message.value.trim() === thread.draft.message) form.reset();
      thread.draft = null;
    }
    const provider = result.transport === 'gmail' ? 'Gmail' : 'Resend';
    feedback('reply-feedback', provider + ' accepted your reply for delivery.');
  } catch (error) {
    if (threadIsOpen(thread)) feedback('reply-feedback', errorMessage(error), true);
  } finally {
    setReplyBusy(thread, false);
    if (threadIsOpen(thread)) await loadThread(thread);
  }
}

function renderOffers() {
  const { offers, today } = state.workspace;
  byId('offers-empty').hidden = offers.length > 0;
  byId('offer-list').replaceChildren(...offers.map(offer => {
    let label = offer.status;
    if (label === 'published') label = offer.start_on > today ? 'scheduled' : offer.end_on < today ? 'ended' : 'live';
    const image = element('img');
    image.src = photos[offer.image];
    image.alt = '';
    image.loading = 'lazy';
    const copy = element('div');
    const date = value => receivedDate.format(new Date(`${value}T12:00:00+08:00`));
    copy.append(element('strong', offer.title), badge(label[0].toUpperCase() + label.slice(1), label), element('p', `${date(offer.start_on)} – ${date(offer.end_on)}`));
    const item = element('li');
    const edit = button('Edit', () => openOffer(offer));
    edit.setAttribute('aria-label', `Edit ${offer.title}`);
    item.append(image, copy, edit);
    return item;
  }));
}

function openOffer(offer = null) {
  if (!state.workspace) return;
  state.offer = offer;
  const form = byId('offer-form');
  form.reset();
  form.elements.start_on.value = state.workspace.today;
  form.elements.end_on.value = state.workspace.today;
  if (offer) {
    for (const key of ['title', 'description', 'details', 'start_on', 'end_on', 'image', 'action', 'status']) form.elements[key].value = offer[key];
    for (const [room, range] of Object.entries(offer.room_rates)) {
      form.elements[`${room}_min`].value = range[0];
      form.elements[`${room}_max`].value = range[1];
    }
  }
  feedback('offer-feedback');
  byId('offer-editor-title').textContent = offer ? 'Edit offer' : 'New offer';
  byId('offer-editor').hidden = false;
  byId('offer-editor-title').focus();
}

function renderActivity() {
  const entries = state.workspace.activity;
  byId('activity-empty').hidden = entries.length > 0;
  byId('activity-table-wrap').hidden = entries.length === 0;
  byId('activity-rows').replaceChildren(...entries.map(item => row(item.event, item.actor || 'Former staff account', dateNode(item.created_at, receivedTime))));
}

async function save(action, data, id, confirmation, onSaved) {
  feedback(id);
  try {
    await request(action, { data });
    if (!state.session) return;
    await onSaved();
    if (state.session) feedback('workspace-feedback', confirmation);
  } catch (error) {
    if (state.session) feedback(id, errorMessage(error), true);
  }
}

for (const [room, label] of Object.entries(rooms)) {
  const fields = element('div', undefined, 'rate-row');
  fields.append(element('span', label));
  for (const [key, description] of [['min', 'From'], ['max', 'To']]) {
    const field = element('label', description);
    const input = element('input');
    input.type = 'number'; input.name = `${room}_${key}`; input.min = '1'; input.max = '999999';
    input.setAttribute('aria-label', `${label}, ${description.toLowerCase()} PHP per night`);
    field.append(input);
    fields.append(field);
  }
  byId('room-rates').append(fields);
}

byId('password-toggle').hidden = false;
byId('password-toggle').addEventListener('click', () => setPasswordVisible(byId('staff-password').type === 'password'));

bindForm('sign-in-form', async form => {
  setPasswordVisible(false);
  feedback('sign-in-feedback');
  try {
    const data = formValues(form);
    const result = await sessionRequest('login', () => data);
    if (result.mfa) showVerification(result);
    else await startWorkspace(result);
  } catch (error) { feedback('sign-in-feedback', errorMessage(error), true); }
  finally { form.elements.password.value = ''; }
});
bindForm('verify-form', async form => {
  feedback('sign-in-feedback');
  const data = { factor_id: state.factor, ...formValues(form) };
  try { await startWorkspace(await sessionRequest('verify', () => data)); }
  catch (error) {
    if (['session_limit', 'session_ended'].includes(error.code)) showLogin(errorMessage(error));
    else feedback('sign-in-feedback', errorMessage(error), true);
  } finally { form.elements.code.value = ''; }
});
byId('cancel-mfa').addEventListener('click', busy(byId('cancel-mfa'), async () => {
  try { await sessionRequest('logout'); showLogin(); }
  catch (error) { feedback('sign-in-feedback', errorMessage(error), true); }
}));
byId('sign-out').addEventListener('click', busy(byId('sign-out'), async () => {
  try { await sessionRequest('logout'); showLogin(); }
  catch (error) { feedback('workspace-feedback', errorMessage(error), true); }
}));
document.querySelectorAll('[data-page]').forEach(control => control.addEventListener('click', () => {
  feedback('workspace-feedback');
  selectPage(control.dataset.page);
  loadWorkspace();
}));
document.querySelectorAll('[data-filter]').forEach(control => control.addEventListener('click', () => {
  state.filter = control.dataset.filter;
  state.offset = 0;
  state.inquiry = state.thread = null;
  byId('inquiry-detail').hidden = true;
  feedback('workspace-feedback');
  loadWorkspace();
}));
bindForm('inquiry-search', form => {
  state.search = form.elements.search.value.trim();
  state.offset = 0;
  state.inquiry = state.thread = null;
  byId('inquiry-detail').hidden = true;
  feedback('workspace-feedback');
  return loadWorkspace();
});
for (const [id, change] of [['previous-page', -25], ['next-page', 25]]) {
  byId(id).addEventListener('click', () => { state.offset += change; selectPage('inbox'); loadWorkspace(); });
}
byId('close-inquiry').addEventListener('click', () => selectPage('inbox'));
byId('refresh-thread').addEventListener('click', () => loadThread(state.thread));
byId('earlier-replies').addEventListener('click', () => loadThread(state.thread, true));
byId('send-test-copy').addEventListener('click', () => {
  sendTestCopy(state.thread, byId('reply-form').elements.message.value.trim());
});
byId('reply-form').addEventListener('submit', event => {
  event.preventDefault();
  const thread = state.thread;
  if (!threadIsOpen(thread) || thread.sending) return;
  const message = event.currentTarget.elements.message.value.trim();
  if (!message) {
    feedback('reply-feedback', 'Write a reply before sending.', true);
    return;
  }
  if (thread.draft?.message !== message) thread.draft = { id: crypto.randomUUID(), message };
  sendThreadReply(thread, thread.draft.id, message);
});
byId('new-offer').addEventListener('click', () => openOffer());
byId('close-offer').addEventListener('click', () => selectPage('offers'));
bindForm('inquiry-form', form => {
  const { id, version } = state.inquiry;
  return save('saveInquiry', { id, version, ...formValues(form) }, 'inquiry-feedback', 'Inquiry saved.', async () => {
    selectPage('inbox');
    await loadWorkspace();
  });
});
byId('retry-notification').addEventListener('click', busy(byId('retry-notification'), async () => {
  const { id } = state.inquiry;
  feedback('inquiry-feedback');
  try {
    await request('notify', { data: { id } });
    if (state.inquiry?.id !== id) return;
    state.inquiry.notification_sent_at = new Date().toISOString();
    renderNotificationStatus(state.inquiry);
    feedback('inquiry-feedback', 'Email notification sent.');
  } catch (error) {
    if (state.inquiry?.id === id) feedback('inquiry-feedback', errorMessage(error), true);
  }
}));
bindForm('offer-form', form => {
  const { title, description, details, start_on, end_on, image, action, status } = formValues(form);
  const room_rates = {};
  if (end_on < start_on) { feedback('offer-feedback', 'The last day must be on or after the first day.', true); return; }
  for (const [room, label] of Object.entries(rooms)) {
    const low = form.elements[`${room}_min`].value;
    const high = form.elements[`${room}_max`].value;
    if (!low && !high) continue;
    if (!low || !high || Number(high) < Number(low)) {
      feedback('offer-feedback', `Enter a valid minimum and maximum rate for the ${label}.`, true);
      return;
    }
    room_rates[room] = [Number(low), Number(high)];
  }
  return save('saveOffer', { id: state.offer?.id ?? null, version: state.offer?.version ?? null,
    offer: { title, description, details, start_on, end_on, image, action, status, room_rates }
  }, 'offer-feedback', 'Offer saved.', async () => { selectPage('offers'); await loadWorkspace(); });
});
bindForm('settings-form', form => {
  if (!state.workspace) return;
  return save('saveSettings', { version: state.workspace.settings.version, notice: form.elements.notice.value,
    inquiries_enabled: form.elements.inquiries_enabled.checked
  }, 'settings-feedback', 'Website settings saved.', loadWorkspace);
});
byId('connect-gmail').addEventListener('click', busy(byId('connect-gmail'), async () => {
  feedback('gmail-oauth-feedback');
  try {
    const result = await request('connectGmail', { data: {} });
    const destination = new URL(result.authorization_url);
    if (destination.origin !== 'https://accounts.google.com') throw Object.assign(new Error(), { code: 'gmail_oauth_unavailable' });
    window.location.assign(destination.href);
  } catch (error) {
    if (state.session && state.page === 'settings') feedback('gmail-oauth-feedback', errorMessage(error), true);
  }
}));

for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel']) {
  document.addEventListener(type, event => {
    if (!state.session || document.hidden || !event.isTrusted) return;
    lastInteraction = Date.now();
    queueActivity();
  }, { capture: true, passive: true });
}
setInterval(checkExpiry, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkExpiry(); });
window.addEventListener('pageshow', checkExpiry);
sessionRequest('resume').then(startWorkspace).catch(error => {
  if (error.code !== 'session_ended') feedback('sign-in-feedback', errorMessage(error), true);
});
