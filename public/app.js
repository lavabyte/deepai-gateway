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
  try {
    const response = await fetch(`/locales/${chosen}.json`, { credentials: 'same-origin' });
    if (!response.ok) throw new Error('locale');
    messages = await response.json();
  } catch {
    if (chosen !== 'en') return loadLocale('en', remember);
    messages = state.fallback;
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
  document.title = t('nav.overview') + ' · DeepAI Gateway';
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
          await loadRates();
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

async function loadSession() {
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

async function render() {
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
      try {
        state.models = await api('/api/panel/models');
      } catch (error) {
        if (error.code === 'catalog_not_ready' || error.code === 'catalog_signin_required') {
          if (renderId !== state.renderId) return;
          if (state.session?.signedIn === true) renderModelsReconnect();
          else renderModelsWaiting();
          return;
        }
        throw error;
      }
      if (renderId !== state.renderId) return;
      renderModels();
    } else if (state.session?.signedIn !== true) {
      renderSignIn();
    } else if (state.route === 'keys') {
      state.keys = await api('/api/panel/keys');
      if (renderId !== state.renderId) return;
      renderKeys();
    } else {
      state.summary = await api(`/api/panel/summary?range=${encodeURIComponent(state.range)}`);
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
      await loadSession();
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
        click: async () => {
          if (state.range === range) return;
          state.range = range;
          await render();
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
      section(t('overview.modelsTitle'), t('overview.modelsSub'), h('div', { class: 'mt-2' }, modelRows)),
      h('div', { class: 'stack' }, account, chart),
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
    await loadSession();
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


function renderModelsWaiting() {
  clear(view);
  view.append(
    h('div', { class: 'page__head' },
      h('h1', { class: 'page__title', text: t('models.title') }),
      h('p', { class: 'page__sub', text: t('models.subtitle') }),
    ),
    h('div', { class: 'card empty' },
      h('div', { class: 'empty__title', text: t('models.needsSignInTitle') }),
      h('div', { text: t('models.needsSignInBody') }),
      h('div', { class: 'row mt-3' },
        h('a', { class: 'btn btn--primary', href: '/#/', text: t('signin.title') }),
      ),
    ),
  );
}
function renderModelsReconnect() {
  clear(view);
  view.append(
    h('div', { class: 'page__head' },
      h('h1', { class: 'page__title', text: t('models.title') }),
      h('p', { class: 'page__sub', text: t('models.subtitle') }),
    ),
    h('div', { class: 'card empty' },
      h('div', { class: 'empty__title', text: t('models.needsSignInTitle') }),
      h('div', { text: t('models.reconnectBody') }),
      h('div', { class: 'row mt-3' },
        h('a', { class: 'btn btn--primary', href: '/login', text: t('signin.getUrl') }),
      ),
    ),
  );
}


function renderModels() {
  const data = state.models;
  const head = h('div', { class: 'page__head row row--between row--wrap' },
    h('div', {},
      h('h1', { class: 'page__title', text: t('models.title') }),
      h('p', { class: 'page__sub', text: t('models.subtitle') }),
    ),
    h('a', { class: 'btn btn--secondary', href: '/models', text: t('models.openCatalog') }),
  );
  const cards = h('div', { class: 'grid grid--3' });
  for (const model of data.models) {
    const free = model.tier === 'free' || model.premier === false;
    cards.append(h('article', { class: 'card' },
      h('div', { class: 'row row--between' },
        h('div', { class: 'model-row__name', text: model.name }),
        h('span', { class: `badge ${free ? 'badge--green' : 'badge--violet'}`, text: free ? t('models.free') : t('models.premier') }),
      ),
      h('div', { class: 'mono tiny muted mt-2', text: model.id }),
      model.description ? h('p', { class: 'page__sub mt-2', text: model.description }) : null,
      h('div', { class: 'stack mt-3' },
        h('div', { class: 'row row--between' }, h('span', { class: 'tiny muted', text: t('models.context') }), h('span', { class: 'tiny mono', text: formatCompactNumber(model.context_window) })),
        h('div', { class: 'row row--between' }, h('span', { class: 'tiny muted', text: t('models.maxOutput') }), h('span', { class: 'tiny mono', text: formatCompactNumber(model.maxTokens) })),
        h('div', { class: 'row row--between' }, h('span', { class: 'tiny muted', text: t('models.rate') }), h('span', { class: 'tiny mono', text: model.rateLabel })),
        h('div', { class: 'row row--between' }, h('span', { class: 'tiny muted', text: t('models.reasoning') }), h('span', { class: 'tiny', text: model.reasoning ? t('common.yes') : t('common.no') })),
      ),
    ));
  }
  if (data.models.length === 0) cards.append(h('div', { class: 'card empty', text: t('models.empty') }));
  clear(view);
  view.append(head, cards, h('div', { class: 'tiny muted mt-3', text: t('models.fetched', { when: formatDateTime(data.fetched_at) }) }));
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
      h('div', { class: 'tiny muted mt-2', title: modelNames.join(', '), text: modelLabel }),
    ),
    h('td', {}, h('span', { class: `badge ${expired ? 'badge--red' : 'badge--green'}` },
      h('span', { class: 'dot' }),
      expired ? t('common.expired') : t('common.active'),
    )),
    h('td', { class: 'tiny muted', text: key.expires_at ? formatDateTime(key.expires_at) : t('keys.expiryNever') }),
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

function docsSection(data) {
  const base = location.origin.replace(/\/$/, '');
  const model = data.models[0]?.id ?? 'deepai-code';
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
  return h('section', { class: 'mt-3 stack' },
    h('div', {}, h('h2', { class: 'page__title', text: t('docs.title') }), h('p', { class: 'page__sub', text: t('docs.subtitle') })),
    h('div', { class: 'grid grid--main' },
      h('div', { class: 'card' },
        h('h3', { class: 'card__title', text: t('docs.openai') }),
        h('p', { class: 'card__sub mt-2', text: t('docs.openaiDesc') }),
        h('div', { class: 'mt-3' }, snippet(openai)),
      ),
      h('div', { class: 'card' },
        h('h3', { class: 'card__title', text: t('docs.anthropic') }),
        h('p', { class: 'card__sub mt-2', text: t('docs.anthropicDesc') }),
        h('div', { class: 'mt-3' }, snippet(anthropic)),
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

function openKeyModal(existing) {
  const models = state.keys.models ?? [];
  const selected = new Set(existing?.allowed_models ?? []);
  const name = h('input', { class: 'input', type: 'text', maxLength: 64, placeholder: t('keys.namePlaceholder'), value: existing?.name ?? '' });
  const expirySelect = select([
    ...(existing ? [{ value: 'keep', label: t('keys.expiryKeep') }] : []),
    { value: 'never', label: t('keys.expiryNever') },
    { value: '7', label: t('keys.expiry7') },
    { value: '30', label: t('keys.expiry30') },
    { value: '90', label: t('keys.expiry90') },
  ], existing ? 'keep' : 'never');
  let expiryChanged = false;
  expirySelect.addEventListener('change', () => { expiryChanged = true; });
  const windowSelect = select([
    { value: 'unlimited', label: t('keys.window.unlimited') },
    { value: 'hour', label: t('keys.window.hour') },
    { value: 'day', label: t('keys.window.day') },
    { value: 'month', label: t('keys.window.month') },
    { value: 'total', label: t('keys.window.total') },
  ], existing?.limit_window ?? 'unlimited');
  const requestLimit = h('input', { class: 'input', type: 'number', min: '1', step: '1', placeholder: t('common.unlimited'), value: existing?.limit_requests ?? '' });
  const tokenLimit = h('input', { class: 'input', type: 'number', min: '1', step: '1', placeholder: t('common.unlimited'), value: existing?.limit_tokens ?? '' });
  const syncLimits = () => {
    const unlimited = windowSelect.value === 'unlimited';
    requestLimit.disabled = unlimited;
    tokenLimit.disabled = unlimited;
    if (unlimited) {
      requestLimit.value = '';
      tokenLimit.value = '';
    }
  };
  windowSelect.addEventListener('change', syncLimits);
  syncLimits();
  const modelPills = h('div', { class: 'pill-list' });
  const refreshPills = () => {
    clear(modelPills);
    for (const model of models) {
      modelPills.append(h('button', {
        class: 'pill',
        type: 'button',
        dataset: { on: selected.has(model.id) ? 'true' : 'false' },
        text: model.name,
        on: {
          click: () => {
            if (selected.has(model.id)) selected.delete(model.id);
            else selected.add(model.id);
            refreshPills();
          },
        },
      }));
    }
  };
  refreshPills();
  const submit = h('button', {
    class: 'btn btn--primary',
    type: 'button',
    text: existing ? t('common.save') : t('common.create'),
  });
  submit.addEventListener('click', async () => {
    if (submit.disabled) return;
    submit.disabled = true;
    const payload = {
      name: name.value.trim(),
      limit_window: windowSelect.value,
      limit_requests: windowSelect.value === 'unlimited' || requestLimit.value === '' ? null : Number(requestLimit.value),
      limit_tokens: windowSelect.value === 'unlimited' || tokenLimit.value === '' ? null : Number(tokenLimit.value),
      models: selected.size === 0 ? null : [...selected],
    };
    if (!existing || expiryChanged) {
      payload.expires_in_days = expirySelect.value === 'never' || expirySelect.value === 'keep' ? null : Number(expirySelect.value);
    }
    try {
      if (existing) {
        const result = await api(`/api/panel/keys/${encodeURIComponent(existing.id)}`, { method: 'PATCH', body: payload });
        state.keys = await api('/api/panel/keys');
        closeModal();
        toast(t('toast.keyUpdated'));
        void result;
        renderKeys();
      } else {
        const result = await api('/api/panel/keys', { method: 'POST', body: payload });
        state.keys = await api('/api/panel/keys');
        closeModal();
        toast(t('toast.keyCreated'));
        showSecret(result.secret, result.key.name);
        renderKeys();
      }
    } catch (error) {
      toast(error.message, 'error');
      submit.disabled = false;
    }
  });
  openModal(existing ? t('keys.title') : t('keys.create'), h('div', { class: 'stack' },
    field(t('keys.name'), name),
    h('div', { class: 'grid grid--2' },
      field(t('keys.expiry'), expirySelect),
      field(t('keys.window'), windowSelect),
    ),
    h('div', { class: 'grid grid--2' },
      field(t('keys.limitRequests'), requestLimit),
      field(t('keys.limitTokens'), tokenLimit),
    ),
    h('div', { class: 'tiny muted', text: t('keys.limitHint') }),
    field(t('keys.models'), modelPills, t('keys.modelsHint')),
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

function confirmDelete(key) {
  confirmAction({
    title: t('keys.deleteTitle'),
    body: t('keys.deleteBody', { name: key.name, prefix: key.prefix }),
    label: t('common.delete'),
    danger: true,
    action: async () => {
      await api(`/api/panel/keys/${encodeURIComponent(key.id)}`, { method: 'DELETE' });
      state.keys = await api('/api/panel/keys');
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
      state.keys = await api('/api/panel/keys');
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
  state.fallback = await fetch('/locales/en.json', { credentials: 'same-origin' }).then((response) => response.json()).catch(() => ({}));
  await loadLocale(initialLocale(), false);
  try {
    await loadSession();
  } catch (error) {
    toast(error.message, 'error');
    state.session = signedOutSession();
  }
  const params = new URLSearchParams(location.search);
  if (params.has('signed_in')) {
    toast(t('signin.signedIn'));
    params.delete('signed_in');
    params.delete('auth_error');
    const query = params.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  }
  await render();
  if (state.currency !== 'USD') loadRates().then((available) => { if (available) render(); });
}

boot();
