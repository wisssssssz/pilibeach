(() => {
  'use strict';

  const form = document.getElementById('guestInquiryForm');
  const result = document.getElementById('inquiryResult');
  const unavailable = document.getElementById('inquiryUnavailable');
  const notice = document.getElementById('guestNotice');
  const grid = document.querySelector('.promos-grid');
  const currency = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP', maximumFractionDigits: 0 });
  const dateFormat = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeZone: 'Asia/Manila' });
  const roomLabels = { lion: 'The Lion Villa', lizard: 'The Lizard Bungalow', turtle: 'The Turtle Bungalow', gecko: 'The Gecko Bungalow' };
  const images = {
    beach: ['images/gallery/9.jpg', 'The beach and pier at Pili Beach Resort'],
    pool: ['images/gallery/2.jpg', 'Thatched pavilions beside the resort pool'],
    sunset: ['images/gallery/sunset.png', 'Sunset at Pili Beach Resort']
  };
  const links = {
    book: ['https://hotels.cloudbeds.com/en/reservation/zcd0ei?currency=php', 'Check room availability'],
    call: ['tel:09399904522', 'Call the resort'],
    inquire: ['#inquire', 'Ask about this offer']
  };
  let rates = Object.create(null);
  let connected = false;
  let lastContent;
  let loading = false;
  let requestId;
  let lastDraft;
  window.PiliSiteContent = Object.freeze({ get rates() { return rates; } });

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function price([low, high]) {
    return low === high ? currency.format(low) : `${currency.format(low)} – ${currency.format(high)}`;
  }

  function card(offer) {
    const article = node('article', 'promo-card');
    article.dataset.managedOffer = '';
    const visual = node('div', 'promo-card-visual');
    const image = node('img');
    [image.src, image.alt] = images[offer.image] || images.beach;
    image.loading = 'lazy';
    const heading = node('div', 'promo-card-header');
    heading.append(node('h3', '', offer.title));
    visual.append(image, heading);
    const body = node('div', 'promo-card-body');
    body.append(node('p', 'managed-offer-copy', offer.description));
    if (offer.details) {
      const details = node('ul', 'managed-offer-details');
      offer.details.split('\n').map(line => line.trim()).filter(Boolean).forEach(line => details.append(node('li', '', line)));
      body.append(details);
    }
    const roomRates = Object.entries(offer.room_rates || {});
    if (roomRates.length) {
      const table = node('table', 'promo-rates-table');
      table.setAttribute('aria-label', `${offer.title} nightly room rates`);
      const tableHeading = table.createTHead().insertRow();
      for (const label of ['Room', 'Nightly rate']) {
        const th = node('th', '', label);
        th.scope = 'col';
        tableHeading.append(th);
      }
      const tableBody = table.createTBody();
      for (const [room, range] of roomRates) {
        const row = tableBody.insertRow();
        row.insertCell().textContent = roomLabels[room];
        row.insertCell().textContent = price(range);
      }
      body.append(table);
    }
    const footer = node('div', 'promo-card-footer');
    const dates = node('div', 'promo-booking-heading');
    const format = day => dateFormat.format(new Date(`${day}T12:00:00+08:00`));
    dates.append(node('h4', '', 'Offer dates'), node('p', '', `${format(offer.start_on)} – ${format(offer.end_on)}`));
    const action = node('a', 'promo-action');
    [action.href, action.textContent] = links[offer.action] || links.inquire;
    if (offer.action === 'book') { action.target = '_blank'; action.rel = 'noopener noreferrer'; }
    footer.append(dates, action);
    article.append(visual, body, footer);
    return article;
  }

  function render(content) {
    const serialized = JSON.stringify(content);
    if (serialized === lastContent) return;
    lastContent = serialized;
    notice.textContent = content.notice || '';
    notice.hidden = !notice.textContent;
    form.hidden = !content.inquiries_enabled;
    unavailable.hidden = content.inquiries_enabled;
    grid.querySelectorAll('[data-managed-offer]').forEach(offer => offer.remove());
    rates = Object.create(null);
    for (const offer of content.offers) {
      grid.append(card(offer));
      for (const [room, range] of Object.entries(offer.room_rates || {})) rates[room] ??= price(range);
    }
    window.dispatchEvent(new Event('pili:site-content'));
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch('/api/pili?action=site', { cache: 'no-store', credentials: 'omit' });
      const content = await response.json().catch(() => ({}));
      if (response.ok && Array.isArray(content.offers) && typeof content.inquiries_enabled === 'boolean') {
        connected = true;
        render(content);
      } else if (!connected && (response.status === 404 || response.status === 405 || content.error === 'not_configured')) {
        if (rates !== undefined) {
          rates = undefined;
          lastContent = undefined;
          window.dispatchEvent(new Event('pili:site-content'));
        }
      } else {
        render({ offers: [], inquiries_enabled: false });
      }
    } catch {
      if (rates !== undefined) render({ offers: [], inquiries_enabled: false });
    } finally { loading = false; }
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const submit = form.querySelector('button');
    if (submit.disabled) return;
    const fields = Object.fromEntries(new FormData(form));
    const draft = JSON.stringify(fields);
    if (!requestId || lastDraft !== draft) requestId = crypto.randomUUID();
    lastDraft = draft;
    submit.disabled = true;
    submit.setAttribute('aria-busy', 'true');
    result.hidden = true;
    try {
      const response = await fetch('/api/pili?action=inquiry', {
        method: 'POST', cache: 'no-store', credentials: 'omit',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...fields, request_id: requestId })
      });
      const data = await response.json();
      if (!response.ok || !data.received) {
        const messages = {
          rate_limited: 'Too many inquiries were sent from this connection. Please try again in 15 minutes or contact the resort by phone.',
          inquiries_paused: 'The website form is currently closed. You can still contact the resort by phone or email.',
          invalid_input: 'Check your name, email, phone number, and message before sending.'
        };
        result.textContent = messages[data.error] || 'We couldn’t confirm your inquiry. Try again or contact the resort by phone.';
        result.dataset.error = 'true';
      } else {
        form.reset();
        requestId = lastDraft = null;
        result.textContent = 'Your inquiry was received. The resort team will reply using your contact details.';
        result.dataset.error = 'false';
      }
    } catch {
      result.textContent = 'We couldn’t confirm your inquiry. Try again or contact the resort by phone.';
      result.dataset.error = 'true';
    } finally {
      submit.disabled = false;
      submit.removeAttribute('aria-busy');
      result.hidden = false;
    }
  });

  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  window.addEventListener('pageshow', refresh);
  setInterval(() => { if (!document.hidden) refresh(); }, 30000);
  refresh();
})();
