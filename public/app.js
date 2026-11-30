const LOCALES = [
  { code: 'en', flag: '🇬🇧', name: 'English' },
  { code: 'pl', flag: '🇵🇱', name: 'Polski' },
  { code: 'de', flag: '🇩🇪', name: 'Deutsch' },
  { code: 'es', flag: '🇪🇸', name: 'Español' },
  { code: 'hi', flag: '🇮🇳', name: 'हिन्दी' },
];
const LOCALE_KEY = 'deepai-gateway-locale';
const CURRENCIES = [
  { code: 'USD', sign: '$' },
  { code: 'EUR', sign: '€' },
  { code: 'GBP', sign: '£' },
  { code: 'PLN', sign: 'zł', after: true },
  { code: 'INR', sign: '₹' },
  { code: 'JPY', sign: '¥' },
  { code: 'CHF', sign: 'Fr' },
  { code: 'SEK', sign: 'kr', after: true },
  { code: 'CZK', sign: 'Kč', after: true },
  { code: 'CAD', sign: 'C$' },
  { code: 'AUD', sign: 'A$' },
  { code: 'BRL', sign: 'R$' },
];
const CURRENCY_KEY = 'deepai-gateway-currency';
const RATES_KEY = 'deepai-gateway-rates';
const RANGES = ['1d', '7d', '30d', '90d'];

const state = {
  locale: 'en',
  messages: {},
  fallback: {},
  session: null,
  summary: null,
  keys: null,
  models: null,
  range: '7d',
  route: 'home',
  renderId: 0,
  currency: 'USD',
  rates: null,
  bootstrap: null,
  summaries: {},
};

const view = document.getElementById('view');
const modal = document.getElementById('modal');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');
const modalClose = document.getElementById('modal-close');
const authButton = document.getElementById('auth-button');
const accountBadge = document.getElementById('account-badge');
const accountBadgeText = document.getElementById('account-badge-text');
const localeButton = document.getElementById('locale-button');
const localeMenu = document.getElementById('locale-menu');
const localeFlag = document.getElementById('locale-flag');
const currencyButton = document.getElementById('currency-button');
const currencyMenu = document.getElementById('currency-menu');
const currencySign = document.getElementById('currency-sign');
const bootstrapElement = document.getElementById('dashboard-bootstrap');
const bootstrapData = readBootstrap();

function readBootstrap() {
  if (!bootstrapElement) return null;
  try {
    const data = JSON.parse(bootstrapElement.textContent);
    return data !== null && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}


function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = String(value);
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'on') {
      for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    } else if (key === 'attrs') {
      for (const [name, attr] of Object.entries(value)) {
        if (attr !== undefined && attr !== null) node.setAttribute(name, String(attr));
      }
    } else if (key in node) {
      node[key] = value;
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function clear(node) {
  node.replaceChildren();
}

function fill(template, params) {
  return String(template).replace(/\{(\w+)\}/g, (match, name) => (params?.[name] === undefined ? match : String(params[name])));
}

function t(key, params) {
  const template = state.messages[key] ?? state.fallback[key] ?? key;
  return params === undefined ? template : fill(template, params);
}

function formatNumber(value) {
  return new Intl.NumberFormat(state.locale).format(Number(value) || 0);
}

function formatCompactNumber(value) {
  const numericValue = Number(value) || 0;
  if (Math.abs(numericValue) < 10_000) return formatNumber(numericValue);
  return new Intl.NumberFormat(state.locale, { notation: 'compact', maximumFractionDigits: 1 }).format(numericValue);
}

function formatUsd(value) {
  const amount = Number(value) || 0;
  const digits = amount !== 0 && amount < 0.01 ? 4 : amount !== 0 && amount < 1 ? 3 : 2;
  return `$${new Intl.NumberFormat(state.locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount)}`;
}

function currencyEntry(code) {
  return CURRENCIES.find((entry) => entry.code === code) ?? CURRENCIES[0];
}

function rateFor(code) {
  if (code === 'USD') return 1;
  const rate = state.rates?.rates?.[code];
  return typeof rate === 'number' && rate > 0 ? rate : undefined;
}

function money(value) {
  if (state.currency === 'USD') return formatUsd(value);
  const rate = rateFor(state.currency);
  if (rate === undefined) return formatUsd(value);
  const entry = currencyEntry(state.currency);
  const amount = (Number(value) || 0) * rate;
  const digits = amount !== 0 && amount < 0.01 ? 4 : amount !== 0 && amount < 1 ? 3 : 2;
  const number = new Intl.NumberFormat(state.locale, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
  if (entry.after === true) return `${number} ${entry.sign}`;
  return /[A-Za-z]/.test(entry.sign) ? `${entry.sign} ${number}` : `${entry.sign}${number}`;
}

function currencyLabel(code) {
  try {
    return new Intl.DisplayNames([state.locale], { type: 'currency' }).of(code) ?? code;
  } catch {
    return code;
  }
}

function formatPercent(value) {
  return new Intl.NumberFormat(state.locale, { style: 'percent', maximumFractionDigits: 1 }).format((Number(value) || 0) / 100);
}

function formatDuration(ms) {
  const value = Number(ms) || 0;
  if (value < 1_000) return `${Math.round(value)} ms`;
  return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)} s`;
}

function formatDateTime(ms) {
  if (!ms) return '—';
  return new Intl.DateTimeFormat(state.locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
}

function formatDateOnly(ms) {
  if (!ms) return '—';
  return new Intl.DateTimeFormat(state.locale, { dateStyle: 'medium' }).format(new Date(ms));
}

function formatRelativeTime(ms) {
  if (!ms) return '—';
  const seconds = Math.round((Date.now() - Number(ms)) / 1_000);
  const format = new Intl.RelativeTimeFormat(state.locale, { numeric: 'auto' });
  if (Math.abs(seconds) < 60) return format.format(-seconds, 'second');
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return format.format(-minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return format.format(-hours, 'hour');
  return format.format(-Math.round(hours / 24), 'day');
}

function toast(message, kind = 'ok') {
  const node = h('div', { class: `toast${kind === 'error' ? ' toast--error' : ''}`, text: message });
  document.getElementById('toasts').append(node);
  setTimeout(() => node.remove(), 4_000);
}

async function api(path, options = {}) {
  const init = {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new Error(t('errors.network'));
  }
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    const error = new Error(data?.error?.message ?? t('errors.generic'));
    error.status = response.status;
    error.code = data?.error?.code;
    throw error;
  }
  return data;
}


function initialLocale() {
  let stored = null;
  try { stored = localStorage.getItem(LOCALE_KEY); } catch { stored = null; }
  if (LOCALES.some((entry) => entry.code === stored)) return stored;
  const preferred = navigator.language?.toLowerCase().slice(0, 2);
  return LOCALES.some((entry) => entry.code === preferred) ? preferred : 'en';
}

async function loadLocale(code, remember = true) {
  const chosen = LOCALES.some((entry) => entry.code === code) ? code : 'en';
  let messages;
  if (state.bootstrap?.locale?.code === chosen && state.bootstrap.locale.messages) {
    messages = state.bootstrap.locale.messages;
  } else {
    try {
      const response = await fetch(`/locales/${chosen}.json`, { credentials: 'same-origin' });
      if (!response.ok) throw new Error('locale');
      messages = await response.json();
    } catch {
      if (chosen !== 'en') return loadLocale('en', remember);
      messages = state.fallback;
    }
  }
  state.locale = chosen;
  state.messages = messages;
  document.documentElement.lang = chosen;
  if (remember) {
    try { localStorage.setItem(LOCALE_KEY, chosen); } catch {}
    document.cookie = `dg_locale=${chosen}; Path=/; Max-Age=31536000; SameSite=Lax`;
  }
  applyStaticText();
  renderLocaleButton();
  renderCurrencyButton();
}

function localeEntry(code) {
  return LOCALES.find((entry) => entry.code === code) ?? LOCALES[0];
}

function applyStaticText() {
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.dataset.i18n);
  }
  for (const node of document.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of node.dataset.i18nAttr.split(',')) {
      const [attribute, key] = pair.split(':').map((part) => part.trim());
      if (attribute && key) node.setAttribute(attribute, t(key));
    }
  }
  const route = document.body.dataset.page === 'models' ? 'models' : document.body.dataset.page === 'keys' ? 'keys' : currentRoute();
  document.title = t(route === 'models' ? 'nav.models' : route === 'keys' ? 'nav.keys' : 'nav.overview') + ' · DeepAI Gateway';
}

function renderLocaleButton() {
  const entry = localeEntry(state.locale);
  localeFlag.textContent = entry.flag;
  localeButton.title = entry.name;
  localeButton.setAttribute('aria-label', entry.name);
  localeButton.setAttribute('aria-expanded', localeMenu.hidden ? 'false' : 'true');
  clear(localeMenu);
  for (const option of LOCALES) {
    localeMenu.append(h('button', {
      class: `picker__option${option.code === state.locale ? ' is-active' : ''}`,
      role: 'option',
      type: 'button',
      text: option.flag,
      title: option.name,
      attrs: { 'aria-label': option.name, 'aria-selected': String(option.code === state.locale) },
      on: {
        click: async () => {
          closeLocaleMenu();
          await loadLocale(option.code);
          if (document.body.dataset.page === 'models') {
            location.reload();
            return;
          }
          await render();
        },
      },
    }));
  }
}

function toggleLocaleMenu() {
  closeCurrencyMenu();
  localeMenu.hidden = !localeMenu.hidden;
  localeButton.setAttribute('aria-expanded', localeMenu.hidden ? 'false' : 'true');
}

function closeLocaleMenu() {
  localeMenu.hidden = true;
  localeButton.setAttribute('aria-expanded', 'false');
}

function loadStoredCurrency() {
  try {
    state.currency = currencyEntry(localStorage.getItem(CURRENCY_KEY) ?? 'USD').code;
    const stored = JSON.parse(localStorage.getItem(RATES_KEY) ?? 'null');
    const today = new Date().toISOString().slice(0, 10);
    if (stored?.date === today && typeof stored.rates === 'object') state.rates = stored;
  } catch {
    state.currency = 'USD';
    state.rates = null;
  }
}

async function loadRates() {
  if (state.currency === 'USD' || rateFor(state.currency) !== undefined) return true;
  try {
    const response = await fetch('https://api.frankfurter.dev/v1/latest?base=USD', {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (payload === null || typeof payload !== 'object' || typeof payload.rates !== 'object') {
      throw new Error('unexpected answer');
    }
    state.rates = { date: payload.date, rates: payload.rates };
    try {
      localStorage.setItem(RATES_KEY, JSON.stringify(state.rates));
    } catch {}
    return rateFor(state.currency) !== undefined;
  } catch {
    return false;
  }
}

function renderCurrencyButton() {
  const entry = currencyEntry(state.currency);
  currencySign.textContent = entry.sign;
  currencyButton.title = t('common.currency');
  currencyButton.setAttribute('aria-label', t('common.currency'));
  currencyButton.setAttribute('aria-expanded', currencyMenu.hidden ? 'false' : 'true');
  clear(currencyMenu);
  for (const option of CURRENCIES) {
    currencyMenu.append(h('button', {
      class: `picker__option${option.code === state.currency ? ' is-active' : ''}`,
      role: 'option',
      type: 'button',
      text: option.sign,
      title: `${option.code} ${currencyLabel(option.code)}`,
      attrs: { 'aria-label': `${option.code} ${currencyLabel(option.code)}` },
      on: {
        click: async () => {
          closeCurrencyMenu();
          state.currency = option.code;
          try { localStorage.setItem(CURRENCY_KEY, option.code); } catch {}
          renderCurrencyButton();
          if (document.body.dataset.page !== 'models') await loadRates();
          await render();
        },
      },
    }));
  }
}

function toggleCurrencyMenu() {
  closeLocaleMenu();
  currencyMenu.hidden = !currencyMenu.hidden;
  currencyButton.setAttribute('aria-expanded', currencyMenu.hidden ? 'false' : 'true');
}

function closeCurrencyMenu() {
  currencyMenu.hidden = true;
  currencyButton.setAttribute('aria-expanded', 'false');
}

function currencyNote() {
  if (state.currency === 'USD') return null;
  if (rateFor(state.currency) === undefined) return h('div', { class: 'tiny muted mt-2', text: t('currency.unavailable') });
  return h('div', { class: 'tiny muted mt-2', text: t('currency.rateNote', { code: state.currency, when: state.rates?.date ?? '' }) });
}


function authErrorFromQuery() {
  const params = new URLSearchParams(location.search);
  const code = params.get('auth_error');
  if (!code) return null;
  const keys = {
    rate_limited: 'auth.rate_limited',
    expired: 'auth.state',
    invalid_callback: 'auth.invalid',
    exchange_failed: 'auth.exchange',
    social_login_required: 'auth.social',
    not_allowed: 'auth.not_allowed',
  };
  return keys[code] ?? 'auth.generic';
}

function signedOutSession() {
  return {
    signedIn: false,
    allowlist: state.session?.allowlist === true,
  };
}

async function loadSession(force = false) {
  if (!force && state.session !== null) {
    renderAccountBadge();
    return;
  }
  try {
    state.session = await api('/api/session');
  } catch (error) {
    if (error.status === 401) state.session = signedOutSession();
    else throw error;
  }
  renderAccountBadge();
}

function renderAccountBadge() {
  const signedIn = state.session?.signedIn === true;
  authButton.hidden = !signedIn;
  authButton.textContent = t('common.logOut');
  if (signedIn) {
    accountBadge.className = 'badge badge--green';
    accountBadgeText.textContent = state.session.user.email;
  } else {
    accountBadge.className = 'badge badge--gray';
    accountBadgeText.textContent = t('common.signedOut');
  }
}

async function logOut() {
  try {
    await api('/auth/logout', { method: 'POST' });
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  state.session = signedOutSession();
  state.summary = null;
  state.keys = null;
  state.models = null;
  renderAccountBadge();
  toast(t('toast.signedOut'));
  if (location.hash !== '#/') location.hash = '#/';
  else await render();
}

authButton.addEventListener('click', logOut);


function currentRoute() {
  const routeName = location.hash.replace(/^#\/?/, '').split('?')[0];
  return ['models', 'keys'].includes(routeName) ? routeName : 'home';
}

function markNav(route) {
  for (const link of document.querySelectorAll('.nav__link')) {
    link.classList.toggle('is-active', link.dataset.route === route);
  }
}

function loadingNode() {
  return h('div', { class: 'loading' }, h('span', { class: 'spinner' }), t('common.loading'));
}

function errorNode(error, retry) {
  const message = error?.status === 401 ? t('errors.unauthorized') : (error?.message || t('errors.generic'));
  return h('div', { class: 'card' },
    h('div', { class: 'note note--error', text: message }),
    h('div', { class: 'row row--right mt-3' },
      h('button', { class: 'btn btn--secondary', type: 'button', text: t('common.retry'), on: { click: retry } }),
    ),
  );
}

function summaryForRange(name) {
  const range = state.summaries?.[name];
  if (!range) return null;
  const base = state.bootstrap ?? {};
  return {
    account: base.account,
    server: base.server,
    limits: base.limits,
    recent: base.recent ?? [],
    catalog: base.catalog,
    ...range,
  };
}

async function render() {
  if (document.body.dataset.page === 'models') return;
  const renderId = ++state.renderId;
  state.route = currentRoute();
  markNav(state.route);
  renderAccountBadge();
  clear(view);
  view.append(loadingNode());
  if (state.session === null) {
    try {
      await loadSession();
    } catch (error) {
      if (renderId !== state.renderId) return;
      clear(view);
      view.append(errorNode(error, render));
      return;
    }
  }
  if (renderId !== state.renderId) return;
  try {
    if (state.route === 'models') {
      location.replace('/models');
      return;
    }
    if (state.session?.signedIn !== true) {
      renderSignIn();
    } else if (state.route === 'keys') {
      if (state.keys === null) state.keys = await api('/api/panel/keys');
      if (renderId !== state.renderId) return;
      renderKeys();
    } else {
      const embedded = summaryForRange(state.range);
      if (embedded !== null) state.summary = embedded;
      else state.summary = await api(`/api/panel/summary?range=${encodeURIComponent(state.range)}`);
      if (renderId !== state.renderId) return;
      renderOverview();
    }
  } catch (error) {
    if (renderId !== state.renderId) return;
    if (error.status === 401) {
      state.session = signedOutSession();
      renderAccountBadge();
      renderSignIn();
      return;
    }
    clear(view);
    view.append(errorNode(error, render));
  }
}


function renderSignIn() {
  const callbackUrl = state.session?.callbackUrl
    ?? `http://127.0.0.1:${location.port || '8787'}/callback`;
  const errorKey = authErrorFromQuery();
  const input = h('input', {
    class: 'input input--url',
    type: 'text',
    id: 'login-callback',
    autocomplete: 'off',
    spellcheck: false,
    placeholder: `${callbackUrl}?code=...&state=...`,
  });
  const submit = h('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: t('signin.loginToGateway'),
  });

  const signIn = async () => {
    if (submit.disabled) return;
    if (input.value.trim() === '') {
      toast(t('signin.pasteTheAddress'), 'error');
      input.focus();
      return;
    }
    submit.disabled = true;
    submit.textContent = t('signin.signingIn');
    try {
      await api('/api/login/complete', { method: 'POST', body: { url: input.value } });
      await loadSession(true);
      state.summaries = {};
      state.summary = null;
      state.keys = null;
      state.models = null;
      toast(t('signin.signedIn'));
      await render();
    } catch (error) {
      const key = {
        social_login_required: 'auth.social',
        not_allowed: 'auth.not_allowed',
        expired: 'auth.state',
        invalid_callback: 'auth.invalid',
        exchange_failed: 'auth.exchange',
        rate_limited: 'auth.rate_limited',
      }[error.code];
      toast(key === undefined ? error.message : t(key), 'error');
      submit.disabled = false;
      submit.textContent = t('signin.loginToGateway');
    }
  };

  submit.addEventListener('click', signIn);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') signIn();
  });

  const card = h('div', { class: 'card' },
    h('div', { class: 'card__title', text: t('signin.notLoggedIn') }),
    h('div', { class: 'card__sub mt-2', text: t('signin.lead') }),
    errorKey === null ? null : h('div', { class: 'note note--error mt-3', text: t(errorKey) }),
    h('div', { class: 'note note--info mt-3', text: t('signin.socialOnly') }),
    h('div', { class: 'note note--attention mt-3' },
      h('ol', { class: 'step__list' },
        h('li', {}, t('signin.stepAuthenticate'), ' ', h('strong', { text: 'DeepAI' })),
        h('li', { text: t('signin.stepCopy') }),
        h('li', { text: t('signin.stepPaste') }),
      ),
      h('p', { class: 'signin-tutorial', text: t('signin.tutorial') }),
      h('video', {
        class: 'signin-video',
        controls: true,
        preload: 'metadata',
        src: '/assets/login-tutorial.mp4',
        attrs: { playsinline: '', title: t('signin.tutorial'), 'aria-label': t('signin.tutorial') },
      }),
    ),
    h('div', { class: 'row mt-3' },
      h('a', {
        class: 'btn btn--primary',
        href: '/login',
        target: '_blank',
        rel: 'noopener noreferrer',
        text: t('signin.getUrl'),
      }),
    ),
    h('div', { class: 'field mt-3' },
      h('label', { class: 'field__label', for: 'login-callback', text: t('signin.callbackLabel') }),
      input,
      h('div', { class: 'field__hint' },
        t('signin.callbackHint'),
        ' ',
        h('code', { text: callbackUrl }),
      ),
    ),
    h('div', { class: 'row mt-3' }, submit),
  );

  clear(view);
  view.append(
    h('div', { class: 'page__head' },
      h('h1', { class: 'page__title', text: t('signin.title') }),
      h('p', { class: 'page__sub', text: t('signin.subtitle') }),
    ),
    card,
  );
}


function metricCard(label, value, foot) {
  return h('div', { class: 'card' },
    h('div', { class: 'eyebrow', text: label }),
    h('div', { class: 'metric__value', text: value }),
    h('div', { class: 'metric__foot', text: foot }),
  );
}

function rangeBar() {
  return h('div', { class: 'range-bar' },
    ...RANGES.map((range) => h('button', {
      class: `btn btn--sm ${state.range === range ? 'btn--primary' : 'btn--secondary'}`,
      type: 'button',
      text: t(`overview.range.${range}`),
      on: {
        click: () => {
          if (state.range === range) return;
          state.range = range;
          const embedded = summaryForRange(range);
          if (embedded !== null) {
            state.summary = embedded;
            renderOverview();
          } else {
            render();
          }
        },
      },
    })),
  );
}

function sparkline(series) {
  if (!Array.isArray(series) || series.every((point) => point.requests === 0)) {
    return h('div', { class: 'empty', text: t('overview.chartEmpty') });
  }
  const peak = Math.max(1, ...series.map((point) => point.requests));
  const bars = h('div', { class: 'spark' });
  for (const point of series) {
    const height = Math.max(3, Math.round((point.requests / peak) * 100));
    bars.append(h('div', {
      class: 'spark__bar',
      style: `height:${height}%`,
      dataset: { peak: point.requests === peak ? 'true' : 'false' },
      title: `${formatDateTime(point.t)} · ${formatNumber(point.requests)} ${t('overview.requests')}`,
    }));
  }
  return bars;
}

function section(title, subtitle, ...content) {
  return h('section', { class: 'card' },
    h('div', { class: 'card__head' },
      h('div', {}, h('h2', { class: 'card__title', text: title }), subtitle ? h('div', { class: 'card__sub', text: subtitle }) : null),
    ),
    ...content,
  );
}

function renderOverview() {
  const data = state.summary;
  const totals = data.totals;
  const head = h('div', { class: 'page__head row row--between row--wrap' },
    h('div', {},
      h('h1', { class: 'page__title', text: t('overview.title') }),
      h('p', { class: 'page__sub', text: t('overview.subtitle') }),
    ),
    rangeBar(),
  );

  const metrics = h('div', { class: 'grid grid--metrics' },
    metricCard(t('overview.requests'), formatNumber(totals.requests), t('overview.requestsFoot', { ok: formatNumber(totals.ok), failed: formatNumber(totals.failed) })),
    metricCard(t('overview.success'), formatPercent(totals.success_rate), t('overview.successFoot')),
    metricCard(t('overview.tokens'), formatCompactNumber(totals.total_tokens), t('overview.tokensFoot', { input: formatCompactNumber(totals.input_tokens), output: formatCompactNumber(totals.output_tokens) })),
    metricCard(t('overview.latency'), formatDuration(totals.avg_duration_ms), t('overview.latencyFoot', { first: formatDuration(totals.avg_first_token_ms) })),
    metricCard(t('overview.estimatedValue'), money(totals.estimated_usd), t('overview.estimatedValueFoot')),
  );

  const chart = section(t('overview.chartTitle'), t('overview.chartSub'), h('div', { class: 'mt-3' }, sparkline(data.series)));

  const modelRows = data.models.length === 0
    ? h('div', { class: 'empty', text: t('overview.modelsEmpty') })
    : h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', {}, h('tr', {},
          h('th', { text: t('overview.tableModel') }),
          h('th', { class: 'num', text: t('overview.tableRequests') }),
          h('th', { class: 'num', text: t('overview.tableTokens') }),
          h('th', { class: 'num', text: t('overview.tableShare') }),
        )),
        h('tbody', {}, ...data.models.map((model) => h('tr', {},
          h('td', {}, h('span', { class: 'mono tiny', text: model.model })),
          h('td', { class: 'num', text: formatNumber(model.requests) }),
          h('td', { class: 'num', text: formatCompactNumber(model.tokens) }),
          h('td', { class: 'num', text: formatPercent(model.share * 100) }),
        ))),
      ));

  const recentRows = data.recent.length === 0
    ? h('div', { class: 'empty', text: t('overview.recentEmpty') })
    : h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', {}, h('tr', {},
          h('th', { text: t('overview.tableModel') }),
          h('th', { text: t('overview.tableStatus') }),
          h('th', { class: 'num', text: t('overview.tableTokens') }),
          h('th', { class: 'num', text: t('overview.tableDuration') }),
          h('th', { text: t('overview.tableTime') }),
        )),
        h('tbody', {}, ...data.recent.map((row) => h('tr', {},
          h('td', {}, h('div', { class: 'mono tiny', text: row.model }), h('div', { class: 'tiny muted', text: row.endpoint })),
          h('td', {}, h('span', { class: `badge ${row.ok ? 'badge--green' : 'badge--red'}`, text: row.ok ? t('overview.statusOk') : t('overview.statusFailed') })),
          h('td', { class: 'num', text: formatCompactNumber(row.tokens) }),
          h('td', { class: 'num', text: formatDuration(row.duration_ms) }),
          h('td', { class: 'tiny muted', text: formatRelativeTime(row.created_at) }),
        ))),
      ));

  const account = accountCard(data);

  clear(view);
  view.append(...[
    head,
    metrics,
    currencyNote(),
    h('div', { class: 'grid grid--main mt-3' },
      h('div', { class: 'stack' },
        section(t('overview.modelsTitle'), t('overview.modelsSub'), h('div', { class: 'mt-2' }, modelRows)),
        chart,
      ),
      h('div', { class: 'stack' }, account, connectionCard(data)),
    ),
    h('div', { class: 'mt-3' },
      section(t('overview.recentTitle'), t('overview.recentSub'), h('div', { class: 'mt-2' }, recentRows)),
    ),
  ].filter(Boolean));
}

function accountCard(data) {
  const account = data.account;
  const balance = Number(account.balance);
  const granted = Number(account.granted);
  const hasBalance = account.balance !== null && Number.isFinite(balance);
  const used = hasBalance && Number.isFinite(granted)
    ? Math.max(0, granted - balance)
    : undefined;
  const pct = Number.isFinite(used) && granted > 0
    ? Math.min(100, Math.round((used / granted) * 100))
    : undefined;
  const low = hasBalance && granted > 0 && balance / granted <= 0.2;
  const issue = accountIssueText(account.access_issue);
  const quota = account.key_quota ?? data.keys;

  const refresh = h('button', {
    class: 'btn btn--secondary btn--sm',
    type: 'button',
    text: t('account.refresh'),
    on: { click: () => refreshBalance(refresh) },
  });
  const forget = h('button', {
    class: 'btn btn--danger btn--sm',
    type: 'button',
    text: t('account.forget'),
    on: { click: () => forgetAccount() },
  });

  return h('section', { class: 'card' },
    h('div', { class: 'card__head' },
      h('div', {},
        h('h2', { class: 'card__title', text: t('account.title') }),
        h('div', { class: 'card__sub truncate' },
          `${t('account.signedInAs')}: `,
          h('span', { class: 'mono', text: account.email }),
        ),
        account.isPro ? h('div', { class: 'card__sub', text: t('account.pro') }) : null,
      ),
      h('span', { class: `badge ${low ? 'badge--amber' : 'badge--green'}` },
        h('span', { class: 'dot' }),
        low ? t('account.lowBalance') : t('account.active'),
      ),
    ),
    hasBalance
      ? h('div', { class: 'mt-3' },
          h('div', { class: 'row row--between tiny muted' },
            h('span', { text: t('account.credits') }),
            h('span', { class: 'mono', text: `${account.balance} / ${account.granted ?? '—'}` }),
          ),
          pct === undefined ? null : h('div', { class: 'bar mt-2' },
            h('div', {
              class: `bar__fill ${low ? 'bar__fill--warn' : ''}`,
              style: `width:${pct}%`,
            }),
          ),
          h('div', { class: 'tiny muted mt-2' },
            t('account.resets', {
              when: account.refreshAt ? formatDateTime(Date.parse(account.refreshAt)) : '—',
            }),
          ),
        )
      : h('div', { class: 'note mt-3' },
          issue ?? t('account.balanceUnknown'),
        ),
    issue !== null && hasBalance ? h('div', { class: 'note note--warning mt-3', text: issue }) : null,
    account.hasUpstreamKey === false
      ? h('div', { class: 'note note--warning mt-3' },
          h('div', { text: t('account.upstreamMissing') }),
          h('div', { class: 'row mt-2' },
            h('a', { class: 'btn btn--secondary btn--sm', href: '/login', text: t('signin.getUrl') }),
          ),
        )
      : null,
    h('div', { class: 'row mt-3 row--wrap' },
      refresh,
      forget,
      h('span', { class: 'spacer' }),
      h('span', { class: 'tiny muted' },
        t('account.keysUsed', { used: quota.count ?? quota.used ?? 0, max: quota.max }),
      ),
    ),
    h('div', { class: 'tiny muted mt-2' },
      t('account.sessionNote', {
        when: account.session_expires_at
          ? formatDateTime(account.session_expires_at)
          : t('common.never'),
      }),
    ),
    h('div', { class: 'stack mt-3' },
      accountRow(t('account.memberSince'), formatDateOnly(account.created_at)),
      accountRow(t('account.lastSeen'), formatDateTime(account.last_seen_at)),
      accountRow(t('account.baseUrl'), data.server.base_url),
      accountRow(t('account.versionLabel'), t('account.version', { version: data.server.version })),
    ),
    h('div', { class: 'tiny muted mt-3' }, t('account.retention', { days: data.limits.usage_retention_days })),
  );
}

function accountIssueText(issue) {
  if (typeof issue !== 'string' || issue === '') return null;
  const key = `account.refreshError.${issue}`;
  const text = t(key);
  return text === key ? null : text;
}

async function refreshBalance(button) {
  button.disabled = true;
  const label = button.textContent;
  button.textContent = t('account.refreshing');
  try {
    const result = await api('/api/panel/account/refresh', { method: 'POST' });
    toast(t('account.balanceToast', { amount: result.allowance?.balance ?? '—' }));
    await loadSession(true);
    state.summaries = {};
    state.summary = null;
    await render();
  } catch (error) {
    toast(accountIssueText(error.code) ?? error.message, 'error');
    button.disabled = false;
    button.textContent = label;
  }
}

function forgetAccount() {
  confirmAction({
    title: t('account.removeTitle'),
    body: [t('account.removeLine1'), t('account.removeLine2'), t('account.removeLine3')].join(' '),
    label: t('account.removeConfirm'),
    danger: true,
    action: async () => {
      await api('/api/panel/account/forget', { method: 'POST' });
      state.session = signedOutSession();
      state.summary = null;
      state.keys = null;
      renderAccountBadge();
      toast(t('account.removed'));
      await render();
    },
  });
}

function accountRow(label, value) {
  return h('div', { class: 'row row--between row--wrap' },
    h('span', { class: 'tiny muted', text: label }),
    h('span', { class: 'tiny mono truncate', text: value ?? '—' }),
  );
}





function renderKeys() {
  const data = state.keys;
  const atLimit = data.keys.length >= data.max;
  const head = h('div', { class: 'page__head' },
    h('h1', { class: 'page__title', text: t('keys.title') }),
    h('p', { class: 'page__sub', text: t('keys.subtitle') }),
  );
  const toolbar = h('div', { class: 'row row--between row--wrap mt-3' },
    h('span', { class: 'eyebrow', text: t('account.keysUsed', { used: data.keys.length, max: data.max }) }),
    h('button', {
      class: 'btn btn--primary',
      type: 'button',
      text: t('keys.create'),
      disabled: atLimit,
      on: { click: () => openKeyModal(null) },
    }),
  );
  const limitNote = atLimit
    ? h('div', { class: 'note note--warning mt-3', text: t('keys.limitReached', { max: data.max }) })
    : null;
  const list = data.keys.length === 0
    ? h('div', { class: 'card empty mt-3' },
        h('div', { class: 'empty__title', text: t('keys.emptyTitle') }),
        h('div', { text: t('keys.emptyBody') }),
      )
    : h('div', { class: 'card card--flush mt-3' }, h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
        h('thead', {}, h('tr', {},
          h('th', { text: t('keys.tableName') }),
          h('th', { text: t('keys.tableStatus') }),
          h('th', { text: t('keys.expiry') }),
          h('th', { text: t('keys.models') }),
          h('th', { text: t('keys.tableUsage') }),
          h('th', { text: t('keys.tableLastUsed') }),
          h('th', { class: 'num', text: t('keys.tableActions') }),
        )),
        h('tbody', {}, ...data.keys.map((key) => keyRow(key, data))),
      )));
  clear(view);
  view.append(...[head, toolbar, limitNote, list, docsSection(data)].filter(Boolean));
}

function keyRow(key, data) {
  const expired = key.status !== 'active';
  const modelNames = key.models_restricted
    ? key.allowed_models.map((id) => data.models.find((model) => model.id === id)?.name ?? id)
    : [];
  const modelLabel = !key.models_restricted
    ? t('common.all')
    : modelNames.length === 0
      ? t('keys.noModels')
      : modelNames.slice(0, 2).join(', ') + (modelNames.length > 2 ? ` +${modelNames.length - 2}` : '');
  return h('tr', {},
    h('td', {},
      h('div', { class: 'model-row__name', text: key.name }),
      h('div', { class: 'tiny mono muted', text: `${key.prefix}…` }),
    ),
    h('td', {}, h('span', { class: `badge ${expired ? 'badge--red' : 'badge--green'}` },
      h('span', { class: 'dot' }),
      expired ? t('common.expired') : t('common.active'),
    )),
    h('td', { class: 'tiny muted', text: key.expires_at ? formatDateTime(key.expires_at) : t('keys.expiryNever') }),
    h('td', { class: 'tiny muted', title: modelNames.join(', '), text: modelLabel }),
    h('td', { style: 'min-width:180px' }, keyLimitCell(key)),
    h('td', { class: 'tiny muted', text: key.last_used_at ? formatRelativeTime(key.last_used_at) : '—' }),
    h('td', { class: 'num' }, h('div', { class: 'row row--right row--wrap' },
      h('button', { class: 'btn btn--ghost btn--sm', type: 'button', text: t('common.rotate'), on: { click: () => confirmRotate(key) } }),
      h('button', { class: 'btn btn--danger-ghost btn--sm', type: 'button', text: t('common.delete'), on: { click: () => confirmDelete(key) } }),
    )),
  );
}

function keyLimitCell(key) {
  const parts = [];
  if (key.limit_tokens !== null) {
    const pct = key.usage.token_pct;
    parts.push(h('div', {},
      h('div', { class: 'tiny mono', text: `${formatNumber(key.usage.tokens)} / ${formatNumber(key.limit_tokens)} tokens` }),
      h('div', { class: 'bar mt-2' },
        h('div', {
          class: `bar__fill ${pct >= 100 ? 'bar__fill--over' : pct >= 80 ? 'bar__fill--warn' : ''}`,
          style: `width:${pct}%`,
        }),
      ),
    ));
  }
  if (key.limit_requests !== null) {
    const pct = key.usage.request_pct;
    parts.push(h('div', {},
      h('div', { class: 'tiny mono', text: `${formatNumber(key.usage.requests)} / ${formatNumber(key.limit_requests)} requests` }),
      h('div', { class: 'bar mt-2' },
        h('div', {
          class: `bar__fill ${pct >= 100 ? 'bar__fill--over' : pct >= 80 ? 'bar__fill--warn' : ''}`,
          style: `width:${pct}%`,
        }),
      ),
    ));
  }
  if (parts.length === 0) return h('span', { class: 'tiny muted', text: t('common.unlimited') });
  const windowLabel = key.limit_window === 'total'
    ? t('keys.window.total')
    : t(`keys.window.${key.limit_window}`);
  return h('div', {}, ...parts, h('div', { class: 'tiny muted mt-2', text: windowLabel }));
}

function connectionCommands(data) {
  const base = String(data.server?.base_url || location.origin).replace(/\/$/, '');
  const model = data.models?.[0]?.model ?? state.models?.models?.[0]?.id ?? 'deepseek-v4.1-flash';
  const openai = [
    `export DEEPAI_GATEWAY_URL="${base}"`,
    'export DEEPAI_GATEWAY_KEY="sk-..."',
    '',
    'curl "$DEEPAI_GATEWAY_URL/v1/chat/completions" \\',
    '  -H "Authorization: Bearer $DEEPAI_GATEWAY_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '{"model":"${model}","messages":[{"role":"user","content":"Hello"}],"stream":false}'`,
  ].join('\n');
  const anthropic = [
    `export DEEPAI_GATEWAY_URL="${base}"`,
    'export DEEPAI_GATEWAY_KEY="sk-..."',
    '',
    'curl "$DEEPAI_GATEWAY_URL/v1/messages" \\',
    '  -H "x-api-key: $DEEPAI_GATEWAY_KEY" \\',
    '  -H "anthropic-version: 2023-06-01" \\',
    '  -H "content-type: application/json" \\',
    `  -d '{"model":"${model}","max_tokens":1024,"messages":[{"role":"user","content":"Hello"}]}'`,
  ].join('\n');
  return { openai, anthropic };
}

function connectionCard(data) {
  const commands = connectionCommands(data);
  return section(t('docs.title'), t('docs.subtitle'),
    h('div', { class: 'mt-3 stack' },
      h('div', { class: 'field__label', text: t('docs.openai') }),
      snippet(commands.openai),
      h('div', { class: 'field__label mt-2', text: t('docs.anthropic') }),
      snippet(commands.anthropic),
    ),
  );
}

function docsSection(data) {
  const commands = connectionCommands(data);
  return h('section', { class: 'mt-3 stack' },
    h('div', {}, h('h2', { class: 'page__title', text: t('docs.title') }), h('p', { class: 'page__sub', text: t('docs.subtitle') })),
    h('div', { class: 'grid grid--main' },
      h('div', { class: 'card' },
        h('h3', { class: 'card__title', text: t('docs.openai') }),
        h('p', { class: 'card__sub mt-2', text: t('docs.openaiDesc') }),
        h('div', { class: 'mt-3' }, snippet(commands.openai)),
      ),
      h('div', { class: 'card' },
        h('h3', { class: 'card__title', text: t('docs.anthropic') }),
        h('p', { class: 'card__sub mt-2', text: t('docs.anthropicDesc') }),
        h('div', { class: 'mt-3' }, snippet(commands.anthropic)),
      ),
    ),
  );
}

function snippet(text) {
  const code = h('code', { text });
  const button = h('button', { class: 'snippet__copy', type: 'button', text: t('common.copy') });
  button.addEventListener('click', () => copy(text, button, code));
  return h('div', { class: 'snippet' }, code, button);
}

async function copy(text, button, field) {
  const feedback = () => {
    if (!button) return toast(t('common.copiedToClipboard'));
    const originalLabel = button.textContent;
    button.textContent = t('common.copied');
    setTimeout(() => { button.textContent = originalLabel; }, 1_400);
  };
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); feedback(); return; } catch {}
  }
  try {
    const scratchArea = h('textarea', { value: text, attrs: { readonly: '' } });
    scratchArea.style.position = 'fixed';
    scratchArea.style.top = '-1000px';
    scratchArea.style.opacity = '0';
    document.body.append(scratchArea);
    scratchArea.select();
    const copied = document.execCommand('copy');
    scratchArea.remove();
    if (copied) { feedback(); return; }
  } catch {}
  if (field) {
    const selection = window.getSelection();
    const selectionRange = document.createRange();
    selectionRange.selectNodeContents(field);
    selection.removeAllRanges();
    selection.addRange(selectionRange);
  }
  toast(t('common.pressToCopy'), 'error');
}


function openModal(title, body, onClose) {
  modalTitle.textContent = title;
  clear(modalBody);
  modalBody.append(body);
  modal.hidden = false;
  modal.dataset.close = '1';
  modal._onClose = onClose;
  modalClose.focus();
}

function closeModal() {
  if (modal.hidden) return;
  modal.hidden = true;
  const callback = modal._onClose;
  modal._onClose = null;
  if (typeof callback === 'function') callback();
}

modalClose.addEventListener('click', closeModal);
modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeModal(); });

function confirmAction({ title, body, label, danger = false, keepOpen = false, action }) {
  const confirm = h('button', {
    class: `btn ${danger ? 'btn--danger' : 'btn--primary'}`,
    type: 'button',
    text: label ?? t('common.confirm'),
  });
  confirm.addEventListener('click', async () => {
    confirm.disabled = true;
    try {
      await action();
      if (!keepOpen) closeModal();
    } catch (error) {
      toast(error.message, 'error');
      confirm.disabled = false;
    }
  });
  openModal(title, h('div', { class: 'stack' },
    h('p', { class: 'muted', text: body }),
    h('div', { class: 'row row--right' },
      h('button', { class: 'btn btn--secondary', type: 'button', text: t('common.cancel'), on: { click: closeModal } }),
      confirm,
    ),
  ));
}

function field(label, control, hint) {
  return h('div', { class: 'field' },
    h('label', { class: 'field__label', text: label }),
    control,
    hint ? h('span', { class: 'field__hint', text: hint }) : null,
  );
}

function select(options, value) {
  const node = h('select', { class: 'select' });
  for (const option of options) node.append(h('option', { value: option.value, text: option.label, selected: String(option.value) === String(value) }));
  return node;
}

function localDateValue(timestamp) {
  const date = new Date(timestamp);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function openKeyModal(existing) {
  const models = state.keys.models ?? [];
  const freeIds = models.filter((model) => model.premier === false).map((model) => model.id);
  const paidIds = models.filter((model) => model.premier === true).map((model) => model.id);
  const allIds = models.map((model) => model.id);
  const originalExpiryDate = existing?.expires_at ? localDateValue(existing.expires_at) : '';
  let unrestricted = existing ? existing.models_restricted !== true : freeIds.length === 0;
  const selected = new Set();
  if (existing) {
    for (const id of existing.models_restricted ? existing.allowed_models : allIds) selected.add(id);
  } else if (unrestricted) {
    for (const id of allIds) selected.add(id);
  } else {
    for (const id of freeIds) selected.add(id);
  }
  const name = h('input', { class: 'input', type: 'text', maxLength: 64, placeholder: t('keys.namePlaceholder'), value: existing?.name ?? '' });
  const nameError = h('div', { class: 'note note--error', hidden: true, text: t('keys.nameRequired') });
  const windowSelect = select([
    { value: 'unlimited', label: t('keys.window.unlimited') },
    { value: 'hour', label: t('keys.window.hour') },
    { value: 'day', label: t('keys.window.day') },
    { value: 'month', label: t('keys.window.month') },
    { value: 'total', label: t('keys.window.total') },
  ], existing?.limit_window ?? 'unlimited');
  const requestLimit = h('input', { class: 'input', type: 'number', min: '1', step: '1', placeholder: t('common.unlimited'), value: existing?.limit_requests ?? '' });
  const tokenLimit = h('input', { class: 'input', type: 'number', min: '1', step: '1', placeholder: t('common.unlimited'), value: existing?.limit_tokens ?? '' });
  const requestField = field(t('keys.limitRequests'), requestLimit, t('keys.requestLimitHint'));
  const tokenField = field(t('keys.limitTokens'), tokenLimit, t('keys.tokenLimitHint'));
  const expiryMode = select([
    { value: 'never', label: t('keys.expiryNever') },
    { value: 'date', label: t('keys.expiryOnDate') },
  ], existing?.expires_at ? 'date' : 'never');
  const expiryDate = h('input', { class: 'input', type: 'date', value: originalExpiryDate });
  const expiryField = field(t('keys.expiryDate'), expiryDate, t('keys.expiryHint'));
  const expiryNote = h('div', { class: 'note note--warning', hidden: true, text: t('keys.expiryPassed') });
  const syncExpiry = () => {
    const onDate = expiryMode.value === 'date';
    expiryField.hidden = !onDate;
    const value = onDate && expiryDate.value ? new Date(expiryDate.value + 'T23:59:59').getTime() : null;
    expiryNote.hidden = value === null || value > Date.now();
  };
  const syncLimits = () => {
    const unlimited = windowSelect.value === 'unlimited';
    requestField.hidden = unlimited;
    tokenField.hidden = unlimited;
  };
  windowSelect.addEventListener('change', syncLimits);
  expiryMode.addEventListener('change', () => {
    if (expiryMode.value === 'date' && expiryDate.value === '') expiryDate.value = localDateValue(Date.now());
    syncExpiry();
  });
  expiryDate.addEventListener('change', syncExpiry);
  syncLimits();
  syncExpiry();
  const modelPills = h('div', { class: 'pill-list' });
  const refreshPills = () => {
    clear(modelPills);
    for (const model of models) {
      const on = selected.has(model.id);
      modelPills.append(h('button', {
        class: 'pill',
        type: 'button',
        dataset: { on: on ? 'true' : 'false' },
        attrs: { 'aria-pressed': on ? 'true' : 'false' },
        text: model.name,
        on: {
          click: () => {
            unrestricted = false;
            if (selected.has(model.id)) selected.delete(model.id);
            else selected.add(model.id);
            refreshPills();
          },
        },
      }));
    }
  };
  const pickModels = (ids, nextUnrestricted) => {
    selected.clear();
    for (const id of ids) selected.add(id);
    unrestricted = nextUnrestricted;
    refreshPills();
  };
  refreshPills();
  const quickPick = (label, action, disabled = false) => h('button', {
    class: 'btn btn--sm btn--secondary',
    type: 'button',
    text: label,
    disabled,
    on: { click: action },
  });
  const quickPicks = h('div', { class: 'row row--wrap' },
    quickPick(t('keys.selectFree'), () => pickModels(freeIds, false), freeIds.length === 0),
    quickPick(t('keys.selectPaid'), () => pickModels(paidIds, false), paidIds.length === 0),
    quickPick(t('common.all'), () => pickModels(allIds, true)),
    quickPick(t('common.clear'), () => pickModels([], false)),
  );
  const submit = h('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: existing ? t('common.save') : t('keys.submitCreate'),
  });
  const formError = h('div', { class: 'note note--error', hidden: true });
  const expiryAt = () => {
    if (expiryMode.value !== 'date') return null;
    if (!expiryDate.value) return null;
    if (originalExpiryDate !== '' && expiryDate.value === originalExpiryDate) return existing.expires_at;
    return new Date(expiryDate.value + 'T23:59:59').getTime();
  };
  submit.addEventListener('click', async () => {
    if (submit.disabled) return;
    nameError.hidden = true;
    formError.hidden = true;
    if (name.value.trim() === '') {
      nameError.hidden = false;
      name.focus();
      return;
    }
    submit.disabled = true;
    const payload = {
      name: name.value.trim(),
      limit_window: windowSelect.value,
      limit_requests: windowSelect.value === 'unlimited' || requestLimit.value === '' ? null : Number(requestLimit.value),
      limit_tokens: windowSelect.value === 'unlimited' || tokenLimit.value === '' ? null : Number(tokenLimit.value),
      expires_at: expiryAt(),
      models: unrestricted ? null : [...selected],
    };
    try {
      if (existing) {
        const result = await api('/api/panel/keys/' + encodeURIComponent(existing.id), { method: 'PATCH', body: payload });
        replaceKey(result.key);
        closeModal();
        toast(t('toast.keyUpdated'));
        renderKeys();
      } else {
        const result = await api('/api/panel/keys', { method: 'POST', body: payload });
        state.keys.keys.unshift(result.key);
        closeModal();
        toast(t('toast.keyCreated'));
        showSecret(result.secret, result.key.name);
        renderKeys();
      }
    } catch (error) {
      formError.textContent = error.message;
      formError.hidden = false;
      submit.disabled = false;
    }
  });
  openModal(existing ? t('keys.editTitle') : t('keys.create'), h('div', { class: 'stack' },
    field(t('keys.name'), name, t('keys.nameHint')),
    nameError,
    field(t('keys.window'), windowSelect, t('keys.limitWindowHint')),
    tokenField,
    requestField,
    field(t('keys.expiry'), expiryMode),
    expiryField,
    expiryNote,
    h('div', { class: 'stack' },
      h('div', { class: 'field__label', text: t('keys.models') }),
      quickPicks,
      modelPills,
      h('span', { class: 'field__hint', text: t('keys.modelsHint') }),
    ),
    formError,
    h('div', { class: 'row row--right' },
      h('button', { class: 'btn btn--secondary', type: 'button', text: t('common.cancel'), on: { click: closeModal } }),
      submit,
    ),
  ));
}

function showSecret(secret, name) {
  const code = h('code', { text: secret });
  openModal(t('keys.createdTitle'), h('div', { class: 'stack' },
    h('p', { class: 'muted', text: t('keys.createdBody') }),
    h('div', { class: 'snippet' }, code,
      h('button', { class: 'snippet__copy', type: 'button', text: t('common.copy'), on: { click: (event) => copy(secret, event.currentTarget, code) } }),
    ),
    h('div', { class: 'note note--warning', text: t('keys.createdWarning') }),
    name ? h('div', { class: 'tiny muted', text: name }) : null,
    h('div', { class: 'row row--right' },
      h('button', { class: 'btn btn--primary', type: 'button', text: t('common.done'), on: { click: closeModal } }),
    ),
  ));
}

function replaceKey(key) {
  const index = state.keys.keys.findIndex((entry) => entry.id === key.id);
  if (index >= 0) state.keys.keys[index] = key;
}

function confirmDelete(key) {
  confirmAction({
    title: t('keys.deleteTitle'),
    body: t('keys.deleteBody', { name: key.name, prefix: key.prefix }),
    label: t('common.delete'),
    danger: true,
    action: async () => {
      await api(`/api/panel/keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' });
      state.keys.keys = state.keys.keys.filter((entry) => entry.id !== key.id);
      toast(t('toast.keyDeleted'));
      renderKeys();
    },
  });
}

function confirmRotate(key) {
  confirmAction({
    title: t('keys.rotateTitle'),
    body: t('keys.rotateBody', { name: key.name }),
    label: t('common.rotate'),
    keepOpen: true,
    action: async () => {
      const result = await api(`/api/panel/keys/${encodeURIComponent(key.id)}/rotate`, { method: 'POST', body: {} });
      replaceKey(result.key);
      toast(t('toast.keyRotated'));
      renderKeys();
      showSecret(result.secret, result.key.name);
    },
  });
}


localeButton.addEventListener('click', (event) => {
  event.stopPropagation();
  toggleLocaleMenu();
});
currencyButton.addEventListener('click', (event) => {
  event.stopPropagation();
  toggleCurrencyMenu();
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('.picker')) {
    closeLocaleMenu();
    closeCurrencyMenu();
  }
});
window.addEventListener('hashchange', () => {
  closeModal();
  render();
});

async function boot() {
  loadStoredCurrency();
  state.bootstrap = bootstrapData;
  state.summaries = bootstrapData?.ranges ?? {};
  state.range = bootstrapData?.range ?? '7d';
  state.session = bootstrapData?.session ?? null;
  state.keys = bootstrapData?.keys ?? null;
  state.models = bootstrapData?.models ?? null;
  state.fallback = bootstrapData?.locale?.messages ?? {};
  if (!bootstrapData) {
    state.fallback = await fetch('/locales/en.json', { credentials: 'same-origin' }).then((response) => response.json()).catch(() => ({}));
  }
  await loadLocale(bootstrapData?.locale?.code ?? initialLocale(), false);
  if (state.session === null) {
    try {
      await loadSession();
    } catch (error) {
      toast(error.message, 'error');
      state.session = signedOutSession();
    }
  }
  markNav(document.body.dataset.page === 'models' ? 'models' : currentRoute());
  const params = new URLSearchParams(location.search);
  if (params.has('signed_in')) {
    toast(t('signin.signedIn'));
    params.delete('signed_in');
    params.delete('auth_error');
    const query = params.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  }
  if (document.body.dataset.page === 'models') {
    renderAccountBadge();
    return;
  }
  await render();
  if (state.currency !== 'USD' && document.body.dataset.page !== 'models') {
    loadRates().then((available) => { if (available) render(); });
  }
}

boot();
