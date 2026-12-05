/* ==========================================================================
   DeepAI Gateway - dashboard client
   No framework: small render helpers plus a hash router.
   ========================================================================== */

const $ = (id) => document.getElementById(id);
const view = $('view');

/* ------------------------------------------------------------------- utils */

/*
 * Formatted in the active language rather than in `en-US`: a German reader expects
 * 1.234,5 and a Polish one 1 234,5, and both are decided by the locale.
 */
const numberFormat = () => new Intl.NumberFormat(state.locale);

/** Compact token counts: 1234567 -> 1.23M */
function tokens(value) {
  const n = Number(value) || 0;
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** Exact count with separators. */
function exact(value) {
  return numberFormat().format(Number(value) || 0);
}

/**
 * Relative time: "just now", "4m ago", "3d ago".
 *
 * The unit letters are translated and the number is formatted in the active language, so
 * the whole phrase reads naturally rather than as an English skeleton with a number in it.
 */
function ago(ms) {
  if (!ms) return '-';
  const delta = Date.now() - Number(ms);
  const n = (value) => numberFormat().format(value);
  if (delta < 45_000) return t('time.justNow');
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 60) return t('time.minutesAgo', { count: n(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('time.hoursAgo', { count: n(hours) });
  const days = Math.floor(hours / 24);
  if (days < 30) return t('time.daysAgo', { count: n(days) });
  return new Date(Number(ms)).toLocaleDateString(state.locale);
}

/** Absolute local date-time. */
function when(ms) {
  if (!ms) return '-';
  return new Date(Number(ms)).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

/**
 * USD with enough precision for sub-cent amounts.
 *
 * This is the base: every amount the gateway reports is in USD, because that is what the
 * price table is published in and mixing units server-side would make the stored numbers
 * mean different things. Conversion happens here, in the browser.
 */
function usd(value) {
  const amount = Number(value) || 0;
  if (amount === 0) return '$0.00';
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 1) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(2)}`;
}

/*
 * ------------------------------------------------------------------- currency
 *
 * The server only ever deals in USD. This is a display choice made here, and the rates
 * come from the browser too: Frankfurter publishes the European Central Bank's reference
 * rates, needs no key, and sends `Access-Control-Allow-Origin: *`, so nothing has to be
 * proxied through the gateway or accounted for on the server.
 *
 * The list is short on purpose. Each entry has to be a currency the rate feed actually
 * publishes, or the conversion would fail for a choice the dashboard offered.
 */
const CURRENCIES = [
  { code: 'USD', sign: '$', label: 'US Dollar' },
  { code: 'EUR', sign: '\u20ac', label: 'Euro' },
  { code: 'GBP', sign: '\u00a3', label: 'British Pound' },
  // `after` is where the sign goes, and it is a property of the currency rather than of
  // the language: Polish, Swedish and Czech write the amount first and the sign after it,
  // so a Polish reader gets `21 zl` and not `zl21`. The others lead with the sign.
  { code: 'PLN', sign: 'z\u0142', label: 'Polish Zloty', after: true },
  { code: 'INR', sign: '\u20b9', label: 'Indian Rupee' },
  { code: 'JPY', sign: '\u00a5', label: 'Japanese Yen' },
  { code: 'CHF', sign: 'Fr', label: 'Swiss Franc' },
  { code: 'SEK', sign: 'kr', label: 'Swedish Krona', after: true },
  { code: 'CZK', sign: 'K\u010d', label: 'Czech Koruna', after: true },
  { code: 'CAD', sign: 'C$', label: 'Canadian Dollar' },
  { code: 'AUD', sign: 'A$', label: 'Australian Dollar' },
  { code: 'BRL', sign: 'R$', label: 'Brazilian Real' },
];

const CURRENCY_KEY = 'deepai-gateway-currency';

/*
 * Where the fetched rates are kept, with the day they describe.
 *
 * The feed publishes one set per working day, so a copy from today cannot be stale, and
 * keeping it means switching currency back and forth costs nothing. A copy from an
 * earlier day is refetched rather than trusted.
 */
const RATES_KEY = 'deepai-gateway-rates';

/** The chosen currency's entry, falling back to USD for an unknown code. */
function currencyOf(code) {
  return CURRENCIES.find((entry) => entry.code === code) ?? CURRENCIES[0];
}

/** Rates are quoted per USD, so the base needs no rate of its own. */
function rateFor(code) {
  if (code === 'USD') return 1;
  const rate = state.rates?.rates?.[code];
  return typeof rate === 'number' && rate > 0 ? rate : undefined;
}

/**
 * An amount the gateway reported, shown in the chosen currency.
 *
 * Without a rate the amount stays in USD rather than being shown wrong: a converted
 * figure the visitor cannot check is worse than the one the server actually sent.
 *
 * @param {number} value - USD.
 * @returns {string}
 */
function money(value) {
  const code = state.currency;
  // The base unit is left exactly as the server reports it. It is not the reader's
  // currency, it is the one every figure is stored in, and `$12.35` is read everywhere.
  if (code === 'USD') return usd(value);
  const rate = rateFor(code);
  if (rate === undefined) return usd(value);
  const entry = currencyOf(code);
  const amount = (Number(value) || 0) * rate;

  // Sub-cent amounts keep the extra digits that make them readable at all, and the
  // decimal separator is the reader's: `11,07` in Polish, `11.07` in English.
  const digits = amount !== 0 && amount < 0.01 ? 4 : (amount !== 0 && amount < 1 ? 3 : 2);
  const number = new Intl.NumberFormat(state.locale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount);

  if (entry.after === true) return `${number} ${entry.sign}`;
  // A sign that is a letter needs the space a symbol does not: `Fr 21`, not `Fr21`.
  return /[A-Za-z]/.test(entry.sign) ? `${entry.sign} ${number}` : `${entry.sign}${number}`;
}

/** Read the stored currency, and the stored rates when they are from today. */
function loadStoredCurrency() {
  try {
    state.currency = currencyOf(localStorage.getItem(CURRENCY_KEY) ?? 'USD').code;
    const stored = JSON.parse(localStorage.getItem(RATES_KEY) ?? 'null');
    const today = new Date().toISOString().slice(0, 10);
    if (stored?.date === today && typeof stored.rates === 'object') state.rates = stored;
  } catch {
    // Unreadable or corrupt storage just means the defaults.
  }
}

/**
 * Fetch today's rates, once, when the chosen currency needs them.
 *
 * @returns {Promise<boolean>} whether rates are available for the chosen currency.
 */
async function loadRates() {
  if (state.currency === 'USD') return true;
  if (rateFor(state.currency) !== undefined) return true;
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
    } catch {
      /* storage full or blocked: the rates still work for this page */
    }
    return rateFor(state.currency) !== undefined;
  } catch {
    return false;
  }
}

/** Whether the chosen currency is being shown without a rate, so the view can say so. */
function ratesUnavailable() {
  return state.currency !== 'USD' && rateFor(state.currency) === undefined;
}

/**
 * Where the money on this page came from, as a line under the figures.
 *
 * Amounts are converted in the browser from the USD the server reported, so the reader can
 * see which day's rate was used - and, when there is none, that the figures are the
 * server's own rather than a conversion this page could not make.
 *
 * @returns {string} markup, or nothing when the amounts are already in USD.
 */
function moneyNote() {
  if (state.currency === 'USD') return '';
  if (ratesUnavailable()) {
    return `<div class="card__sub">${esc(t('currency.unavailable'))}</div>`;
  }
  return `<div class="card__sub">${esc(t('currency.rateNote', {
    code: state.currency,
    when: state.rates?.date ?? '',
  }))}</div>`;
}

/** Duration in ms -> "412ms" / "1.8s". */
function duration(ms) {
  const n = Number(ms) || 0;
  if (n < 1000) return `${n}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

/** Escape text for safe insertion into HTML. */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* --------------------------------------------------------------------- api */

/** Error carrying the HTTP status, so callers can react to 401 specifically. */
class ApiError extends Error {
  /**
   * @param {string} message - the server's own wording, for a log or an unknown case.
   * @param {number} status
   * @param {string} [code] - the machine-readable reason, when the server sent one. It is
   *   what the UI translates; without it the only thing left to show is the server's English
   *   sentence, which is how an internal phrase like "the key was rejected" reached a toast.
   */
  constructor(message, status, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    if (typeof code === 'string' && code !== '') this.code = code;
  }
}

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    method: options.method ?? 'GET',
    headers: options.body === undefined ? {} : { 'content-type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json;
  try {
    json = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new ApiError(t('error.unexpectedAnswer', { status: response.status }), response.status);
  }
  if (!response.ok || json.ok === false) {
    throw new ApiError(
      json.error ?? t('error.http', { status: response.status }),
      response.status,
      json.code,
    );
  }
  return json;
}

/** Whether a failure means "the session ended". */
function isAuthFailure(error) {
  return error instanceof ApiError && error.status === 401;
}


/**
 * The one way in: DeepAI's own sign-in page, and the address it comes back to.
 *
 * The flow is three steps and one field. DeepAI signs the visitor in on its own page - so a
 * Google or Apple account works, and no password is ever typed here - and then sends the
 * browser to a `127.0.0.1` address on this gateway, which usually cannot load. The address
 * is still in the bar, and it carries the one-shot `code` and the `state` this gateway
 * generated, so pasting it back completes the sign-in. Nothing needs a tunnel.
 *
 * The button is a real link opened in a new tab, so it is not a popup: the address is
 * fetched when the card is drawn and put on the anchor, rather than opened after a click.
 *
 * @param {string} prefix - distinguishes the ids when both cards are in the DOM.
 * @returns {string} markup.
 */
function signInRoutes(prefix = '') {
  /*
   * The address in the field is the one this deployment's sign-in will actually land on, which
   * depends on the port the gateway is configured with - so it comes from the document rather
   * than from a constant here. The field used to advertise `:8787` regardless, which is only
   * correct for a deployment that happened to use the default.
   */
  const callback = signInCallbackUrl();
  return `
    <section class="step" id="${prefix}signin-step">
      <p class="note note--info" id="${prefix}signin-social-only">${t('signin.socialOnly')}</p>
      <div class="note note--attention">
        <ol class="step__list">
          <li>${t('signin.stepAuthenticate')} <strong>DeepAI</strong></li>
          <li>${t('signin.stepCopy')}</li>
          <li>${t('signin.stepPaste')}</li>
        </ol>
        <p class="signin-tutorial">${t('signin.tutorial')}</p>
        <video class="signin-video" controls preload="metadata" playsinline
          src="/assets/login-tutorial.mp4"
          title="${t('signin.tutorial')}"
          aria-label="${t('signin.tutorial')}">
          <a href="/assets/login-tutorial.mp4">${t('signin.tutorial')}</a>
        </video>
      </div>

      <div class="row mt-3">
        <a class="btn btn--secondary" id="${prefix}login-browser" target="_blank"
          rel="noopener noreferrer" href="#">${t('signin.getUrl')}</a>
      </div>

      <div class="field mt-3">
        <input class="input input--url" id="${prefix}browser-paste" type="text" spellcheck="false"
          autocomplete="off" autocapitalize="off"
          placeholder="${esc(callback)}?code=...&amp;state=...">
      </div>

      <div class="mt-3">
        <button class="btn btn--primary btn--cta" id="${prefix}login-finish" type="button">${t('signin.loginToGateway')}</button>
      </div>

    </section>`;
}

/**
 * The address a DeepAI sign-in is redirected to on this deployment.
 *
 * It comes from the server, which knows the port it listens on (and which port DeepAI was
 * told to use when the configured one is privileged). Nothing here may guess: the field is
 * the visitor's only hint about what to look for in the address bar.
 *
 * @returns {string} an absolute `http://127.0.0.1:<port>/callback` address.
 */
function signInCallbackUrl() {
  const fromServer = document.body?.dataset?.callbackUrl;
  if (typeof fromServer === 'string' && fromServer !== '') return fromServer;
  // No document attribute (an older server, or a test): the port this page was served on is
  // the best available answer, and it is never the default baked in here.
  return `http://127.0.0.1${location.port === '' ? '' : `:${location.port}`}/callback`;
}

/**
 * Put the sign-in address on the button, so it opens in a new tab as a link.
 *
 * A click handler that fetched first and then called `window.open` would be a popup, and
 * browsers block those. Resolving the address while drawing the card keeps the button an
 * ordinary anchor and lets the visitor open it in a tab of their own.
 *
 * @param {string} prefix
 * @returns {Promise<void>}
 */
async function loadSignInUrl(prefix = '') {
  const link = $(`${prefix}login-browser`);
  if (link === null) return;
  try {
    // A plain fetch, not `api()`: this is a page route, not an `/api` one.
    const response = await fetch('/login?json=1', { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(t('error.http', { status: response.status }));
    const payload = await response.json();
    link.setAttribute('href', payload.url);
  } catch (error) {
    // Without an address the button cannot work, so it says so rather than pointing nowhere.
    link.setAttribute('href', '#');
    link.classList.add('is-disabled');
    toast(String(error.message ?? error), 'error');
  }
}

/**
 * Finish the sign-in with the address the browser could not open.
 *
 * @param {string} prefix
 * @returns {Promise<void>}
 */
async function finishBrowserLogin(prefix = '') {
  const field = $(`${prefix}browser-paste`);
  const text = field?.value ?? '';
  if (text.trim() === '') {
    toast(t('signin.pasteTheAddress'), 'error');
    field?.focus();
    return;
  }
  const button = $(`${prefix}login-finish`);
  const label = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = t('signin.signingIn');
  }
  try {
    /*
     * A refused account never arrives here as a success: the server does not store it, does
     * not start a session and answers 403, so there is no "signed in" state to correct
     * afterwards. What comes back through `api()` is the refusal itself.
     */
    await api('/login/complete', { method: 'POST', body: { url: text } });
    if (field) field.value = '';
    await afterSignIn();
    if (state.account?.signedIn === true) {
      toast(t('signin.loggedIn'));
    } else {
      toast(t('error.http', { status: 401 }), 'error');
    }
  } catch (error) {
    /*
     * DeepAI Code does not serve this account - it is not a bad key, and no amount of signing
     * in again changes it - so it is said in those words.
     */
    if (error?.code === 'social-login-required') {
      toast(t('signin.socialNotSupported'), 'error');
    } else {
      toast(failureMessage(error), 'error');
    }
    if (button) {
      button.disabled = false;
      button.textContent = label ?? t('signin.loginToGateway');
    }
    field?.focus();
    field?.select();
  }
}

/**
 * Wire every sign-in control a card may contain.
 *
 * All of them are optional, because a card can show any subset - but the two cards
 * that can show them must not each carry their own copy of this. They did, and the
 * overview's copy kept the old button while the log-in screen got the new form, so
 * one of them silently served a screen that no longer existed anywhere else.
 */
function wireSignInForms(prefix = '') {
  const id = (name) => $(`${prefix}${name}`);
  id('login-finish')?.addEventListener('click', () => void finishBrowserLogin(prefix));
  // Enter in the one-line field signs in, which is what a one-line field invites.
  id('browser-paste')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void finishBrowserLogin(prefix);
    }
  });
  // The button is an anchor, so its address is resolved while the card is drawn.
  void loadSignInUrl(prefix);
}

/**
 * Render a view that needs a session, or a log-in prompt when there is none.
 *
 * @returns {boolean} true when the caller should stop rendering.
 */
function needsLogin() {
  if (state.account?.signedIn === true) return false;
  renderSignInCard(t('signin.lead'));
  return true;
}

/**
 * Draw the sign-in card, with a line explaining why it is being shown.
 *
 * The session and the DeepAI login behind it end separately: a browser can still hold a
 * valid gateway session while DeepAI has stopped accepting the account's key. That case is not
 * `signedIn: false`, so it has no way into this card through `needsLogin` - and without it the
 * visitor is told to sign in again with nothing to click.
 *
 * @param {string} detail - one line, already translated.
 */
function renderSignInCard(detail) {
  view.innerHTML = `
    <div class="page__head">
      <h1 class="page__title">${t('signin.title')}</h1>
      <p class="page__sub">${t('signin.subtitle')}</p>
    </div>
    <div class="card">
      <div class="card__title">${t('signin.notLoggedIn')}</div>
      <div class="card__sub mt-2">${esc(detail)}</div>
      ${signInRoutes()}
    </div>`;

  wireSignInForms();
}




/* ------------------------------------------------------------------ toasts */

function toast(message, kind = 'ok') {
  const node = document.createElement('div');
  node.className = kind === 'error' ? 'toast toast--error' : 'toast';
  node.textContent = message;
  $('toasts').appendChild(node);
  setTimeout(() => node.remove(), kind === 'error' ? 6000 : 3200);
}

/* ------------------------------------------------------------------- modal */

let modalOnClose = undefined;

function openModal(title, bodyNode, onClose) {
  $('modal-title').textContent = title;
  const body = $('modal-body');
  body.replaceChildren(bodyNode);
  $('modal').hidden = false;
  modalOnClose = onClose;
  const focusable = body.querySelector('input, select, textarea, button');
  focusable?.focus();
}

/**
 * Ask for confirmation in the app, not in a browser dialog.
 *
 * `window.confirm` blocks the whole page, cannot be styled, is rendered by the browser
 * rather than as part of this interface, and on some platforms can be suppressed
 * entirely - so a destructive action would either look foreign or lose its guard. This
 * reuses the modal the key editor already opens, which means Escape, the backdrop and
 * the focus handling all behave the same way.
 *
 * @param {object} options
 * @param {string} options.title - the action being confirmed, as a heading.
 * @param {string[]} options.lines - the consequences, one paragraph each.
 * @param {string} [options.confirmLabel] - what the button says; it should name the act.
 * @param {boolean} [options.danger] - style the button as destructive.
 * @returns {Promise<boolean>} whether the visitor confirmed.
 */
function confirmAction({ title, lines, confirmLabel = t('common.confirm'), danger = false }) {
  return new Promise((resolve) => {
    const body = document.createElement('div');
    body.className = 'stack';

    for (const line of lines) {
      const paragraph = document.createElement('p');
      paragraph.className = 'card__sub';
      paragraph.textContent = line;
      body.append(paragraph);
    }

    const actions = document.createElement('div');
    actions.className = 'row row--right mt-3';

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn--ghost';
    cancel.textContent = t('common.cancel');

    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = danger ? 'btn btn--danger' : 'btn btn--primary';
    confirm.textContent = confirmLabel;

    actions.append(cancel, confirm);
    body.append(actions);

    let answered = false;
    const settle = (value) => {
      if (answered) return;
      answered = true;
      resolve(value);
    };

    cancel.addEventListener('click', () => {
      settle(false);
      closeModal();
    });
    // The destructive control is never the default: Escape, the backdrop and the close
    // button all mean "no", and only the named button means "yes".
    confirm.addEventListener('click', () => {
      settle(true);
      closeModal();
    });

    openModal(title, body, () => settle(false));
    // Cancel takes the caret, so a stray Enter does not perform the destructive action.
    cancel.focus();
  });
}

function closeModal() {
  $('modal').hidden = true;
  $('modal-body').replaceChildren();
  const callback = modalOnClose;
  modalOnClose = undefined;
  callback?.();
}

$('modal-close').addEventListener('click', closeModal);
$('modal').addEventListener('click', (event) => {
  if (event.target === $('modal')) closeModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('modal').hidden) closeModal();
});

const PROJECT_NOTICE_SKIP_KEY = 'deepai-gateway-project-notice-skip';

/**
 * Whether this document load is the visitor arriving, rather than an internal switch
 * to another dashboard tab.
 *
 * Home and keys are hash routes and never reload, but Models is a separate document.
 * Without this check, clicking Models looked like a fresh visit and reopened the
 * notice. The nav writes a one-shot session flag before a full-page tab switch, so the
 * next document knows it was not opened from outside. A reload still counts as opening
 * the page again, browser history traversal is a tab switch, and a same-origin referrer
 * is a fallback when storage is unavailable.
 */
function projectNoticeDue() {
  let switchedHere = false;
  try {
    switchedHere = sessionStorage.getItem(PROJECT_NOTICE_SKIP_KEY) === '1';
    if (switchedHere) sessionStorage.removeItem(PROJECT_NOTICE_SKIP_KEY);
  } catch {
    // A browser that refuses storage can still use the referrer below.
  }
  if (switchedHere) return false;
  if (document.body.dataset.githubNotice !== '1') return false;

  const navigation = typeof performance !== 'undefined'
    ? performance.getEntriesByType?.('navigation')?.[0]
    : undefined;
  if (navigation?.type === 'back_forward') return false;
  if (navigation?.type === 'reload') return true;

  if (document.referrer) {
    try {
      if (new URL(document.referrer).origin === location.origin) return false;
    } catch {
      // A malformed referrer is not evidence of an internal navigation.
    }
  }
  return true;
}

/**
 * Point a visitor at the project's source.
 *
 * Shown when a visitor arrives on a document, not when they move between the
 * dashboard's own tabs. Dismissal is not remembered; the server's `GITHUB_NOTICE`
 * switch is what an operator uses to turn it off. `OK`, the close button, Escape and
 * the backdrop all dismiss it. `Open` is a real link, so a popup blocker cannot
 * swallow it, and it closes the notice behind it.
 */
function showProjectNotice() {
  if (!projectNoticeDue()) return;

  const body = document.createElement('div');
  body.className = 'stack';

  const text = document.createElement('p');
  text.className = 'card__sub';
  text.textContent = t('projectNotice.body');

  const actions = document.createElement('div');
  actions.className = 'row row--right mt-3';

  const open = document.createElement('a');
  open.className = 'btn btn--primary';
  open.href = 'https://github.com/lavabyte/deepai-gateway';
  open.target = '_blank';
  open.rel = 'noopener noreferrer';
  open.textContent = t('projectNotice.open');
  open.addEventListener('click', closeModal);

  const ok = document.createElement('button');
  ok.type = 'button';
  ok.className = 'btn btn--ghost';
  ok.textContent = t('projectNotice.ok');
  ok.addEventListener('click', closeModal);

  actions.append(open, ok);
  body.append(text, actions);
  openModal(t('projectNotice.title'), body);
  // `openModal` focuses the first button, which is `OK`; Enter dismisses rather than
  // navigating away, and Tab still reaches the repository link.
}

/*
 * Moving between home and keys is a hash change, but Models is a separate document,
 * and going from Models back to either of the others reloads too. Mark only an
 * ordinary same-tab click that leaves the current path, so the next document does not
 * mistake a dashboard tab switch for a fresh arrival. A new-tab click really is an
 * opening and is left alone.
 */
for (const link of document.querySelectorAll('.brand, .nav a')) {
  link.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0
      || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
      || (link.target && link.target !== '_self')) return;

    let target;
    try {
      target = new URL(link.href);
    } catch {
      return;
    }
    if (target.origin !== location.origin) return;
    if (target.pathname === location.pathname && target.search === location.search) return;
    try {
      sessionStorage.setItem(PROJECT_NOTICE_SKIP_KEY, '1');
    } catch {
      // The referrer is the fallback when storage is unavailable.
    }
  });
}

/** Small helper to build a form field. */
function field(label, control, hint) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const labelNode = document.createElement('label');
  labelNode.className = 'field__label';
  labelNode.textContent = label;
  wrap.appendChild(labelNode);
  wrap.appendChild(control);
  if (hint) {
    const hintNode = document.createElement('span');
    hintNode.className = 'field__hint';
    hintNode.textContent = hint;
    wrap.appendChild(hintNode);
  }
  return wrap;
}

/**
 * Copy text to the clipboard, and say so.
 *
 * `navigator.clipboard` exists only in a **secure context** - HTTPS, or localhost. A
 * gateway reached at `http://some-host:port` has no `navigator.clipboard` at all, so the
 * modern call throws and nothing is copied; that is a plain `http://` deployment, not an
 * exotic one. The fallback below is the pre-Clipboard-API technique, which works in an
 * insecure context because it drives the browser's own copy command on a selected field.
 *
 * If even that fails, the text is selected so the visitor can press Ctrl/Cmd+C themselves
 * - a failed copy must not leave them with a key they cannot take away.
 *
 * @param {string} text
 * @param {HTMLElement} [button] - gets brief "Copied" feedback when given.
 * @param {HTMLElement} [field] - the element holding the text, selected as a last resort.
 */
async function copy(text, button, field) {
  const feedback = () => {
    if (button) {
      const original = button.textContent;
      button.textContent = t('common.copied');
      setTimeout(() => { button.textContent = original; }, 1400);
    } else {
      toast(t('common.copiedToClipboard'));
    }
  };

  // 1. The Clipboard API, when the context allows it.
  if (navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      feedback();
      return;
    } catch {
      /* fall through: a denied permission is not a reason to give up */
    }
  }

  // 2. The legacy command, which works without a secure context.
  try {
    const scratch = document.createElement('textarea');
    scratch.value = text;
    // Off-screen rather than hidden: a `display: none` field cannot be selected.
    scratch.setAttribute('readonly', '');
    scratch.style.position = 'fixed';
    scratch.style.top = '-1000px';
    scratch.style.opacity = '0';
    document.body.appendChild(scratch);
    scratch.select();
    const ok = document.execCommand('copy');
    scratch.remove();
    if (ok) {
      feedback();
      return;
    }
  } catch {
    /* fall through to selecting it for the visitor */
  }

  // 3. Leave it selected and say what to press.
  if (field) {
    const range = document.createRange();
    range.selectNodeContents(field);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  toast(t('common.pressToCopy'), 'error');
}

/** A code snippet with a copy affordance. */
function snippet(text) {
  const wrap = document.createElement('div');
  wrap.className = 'snippet';
  const code = document.createElement('code');
  code.textContent = text;
  const button = document.createElement('button');
  button.className = 'snippet__copy';
  button.textContent = t('common.copy');
  button.addEventListener('click', () => copy(text, button, code));
  wrap.append(code, button);
  return wrap;
}

/* ------------------------------------------------------------------ theme */

const THEME_KEY = 'deepai-gateway-theme';
const prefersDark = window.matchMedia('(prefers-color-scheme: dark)');

/**
 * Apply a theme.
 *
 * Only an explicit choice is stored. Persisting the value on load would freeze
 * the system preference into a permanent override on the first visit, so the
 * dashboard - and the sign-in screen, which reads the same key - would stop
 * following the OS.
 *
 * @param {'light'|'dark'|'system'} theme
 */
function applyTheme(theme) {
  if (theme === 'system') {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem(THEME_KEY);
  } else {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
  }
  // The header logo follows the theme in CSS, but a favicon cannot be reached
  // from a stylesheet, so the tab icon is the one thing that has to be told.
  syncFavicon();
}

/**
 * Point the tab icon at the mark that is visible against the current theme.
 *
 * The artwork is one glyph in white and black, so the wrong one is invisible
 * rather than merely off-brand.
 */
function syncFavicon() {
  const favicon = $('favicon');
  if (favicon === null) return;
  favicon.href = effectiveTheme() === 'dark' ? '/icon-32.png' : '/icon-black-32.png';
}

/** The theme actually in effect right now. */
function effectiveTheme() {
  const stored = localStorage.getItem(THEME_KEY);
  if (stored === 'light' || stored === 'dark') return stored;
  return prefersDark.matches ? 'dark' : 'light';
}

applyTheme(localStorage.getItem(THEME_KEY) ?? 'system');

// While no explicit choice is stored, follow the OS as it changes.
prefersDark.addEventListener('change', () => {
  if (localStorage.getItem(THEME_KEY) === null) applyTheme('system');
});

$('auth-button').addEventListener('click', () => { void onAuthButton(); });

$('locale-button').addEventListener('click', (event) => {
  // The click must not reach the document handler that closes the menu.
  event.stopPropagation();
  toggleLocaleMenu();
});
$('currency-button').addEventListener('click', (event) => {
  event.stopPropagation();
  toggleCurrencyMenu();
});
document.addEventListener('click', (event) => {
  const target = event.target;
  if ($('locale-menu')?.hidden === false && !target.closest?.('.picker')) closeLocaleMenu();
  if ($('currency-menu')?.hidden === false && !target.closest?.('.picker')) closeCurrencyMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if ($('locale-menu')?.hidden === false) closeLocaleMenu();
  if ($('currency-menu')?.hidden === false) closeCurrencyMenu();
});
$('theme-toggle').addEventListener('click', () => {
  applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
});


/* ------------------------------------------------------------- shared state */

const state = {
  account: undefined,
  models: [],
  // The active language and its loaded strings. See the i18n section below.
  locale: 'en',
  strings: {},
  // The currency amounts are shown in, and the rates needed to show it. See below.
  currency: 'USD',
  rates: undefined,
};

/* --------------------------------------------------------------------- i18n */

/**
 * The languages the dashboard speaks.
 *
 * The flag is what the switcher shows, so it has to be a single emoji rather than an
 * image: it renders at any size, needs no asset, and cannot be missing while a request
 * is in flight. `label` is the language's own name, which is what a speaker looks for.
 */
const LOCALES = [
  { code: 'en', flag: '🇬🇧', label: 'English' },
  { code: 'pl', flag: '🇵🇱', label: 'Polski' },
  { code: 'de', flag: '🇩🇪', label: 'Deutsch' },
  { code: 'es', flag: '🇪🇸', label: 'Español' },
  { code: 'hi', flag: '🇮🇳', label: 'हिन्दी' },
];

const LOCALE_KEY = 'deepai-gateway-locale';

/** Cookie the server reads to draw a page in the visitor's language. Matches `src/web/render.js`. */
const LOCALE_COOKIE = 'deepai_gateway_locale';


/**
 * Mirror the chosen language into a cookie.
 *
 * The server draws some pages itself and cannot read `localStorage`, so the choice has to
 * reach it somehow - a cookie is the one thing sent with the request for the document. Without
 * it a Polish reader was served the English page and had to switch again on every load.
 *
 * @param {string} code
 */
function rememberLocale(code) {
  try {
    document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(code)}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // A browser that refuses cookies still gets the client-rendered pages in its language.
  }
}

/** The locale entry for a code, or English when the code is unknown. */
function localeOf(code) {
  return LOCALES.find((entry) => entry.code === code) ?? LOCALES[0];
}

/**
 * Which language to start in.
 *
 * An explicit choice wins; otherwise the browser's own preference decides, so a Polish
 * visitor gets Polish without touching anything. `navigator.languages` is checked in
 * order, and only the primary subtag matters (`de-AT` is German).
 *
 * @returns {string} a code from {@link LOCALES}.
 */
function detectLocale() {
  const stored = localStorage.getItem(LOCALE_KEY);
  if (typeof stored === 'string' && LOCALES.some((entry) => entry.code === stored)) return stored;

  const candidates = Array.isArray(navigator.languages) && navigator.languages.length > 0
    ? navigator.languages
    : [navigator.language];
  for (const candidate of candidates) {
    const primary = String(candidate ?? '').toLowerCase().split('-')[0];
    if (LOCALES.some((entry) => entry.code === primary)) return primary;
  }
  return 'en';
}

/**
 * Load one language's strings.
 *
 * They live as JSON next to the dashboard rather than inside this file, so a translation
 * is a data change and never a code change. A language that fails to load leaves the
 * previous strings in place instead of blanking the interface.
 *
 * @param {string} code
 * @returns {Promise<boolean>} whether the strings were loaded.
 */
async function loadLocale(code) {
  const entry = localeOf(code);
  try {
    const response = await fetch(`/locales/${entry.code}.json`, { cache: 'no-cache' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const strings = await response.json();
    if (strings === null || typeof strings !== 'object') throw new Error('not an object');
    state.locale = entry.code;
    state.strings = strings;
    return true;
  } catch (error) {
    // English is the one language that must always work: it is the fallback every other
    // language falls back to, so a broken file cannot be allowed to empty the dashboard.
    if (entry.code !== 'en') {
      toast(t('error.locale', { name: entry.label, message: error?.message ?? error }), 'error');
      if (state.locale !== 'en') await loadLocale('en');
    }
    return false;
  }
}

/**
 * One translated string.
 *
 * `params` fills `{name}` placeholders, which is how a sentence keeps its own word order
 * in every language instead of being assembled from fragments.
 *
 * @param {string} key
 * @param {Record<string, string|number>} [params]
 * @returns {string} the translation, the key itself when it is missing, so a gap is
 *   visible rather than silently blank.
 */
/**
 * One counted phrase.
 *
 * A phrase whose wording depends on the number needs both the number - so the language's
 * plural rule can pick a form - and the formatted text, so the digits read the way that
 * language writes them. Passing them together keeps every call site to one line.
 *
 * @param {string} key
 * @param {number} value
 * @returns {string}
 */
function counted(key, value) {
  return t(key, { count: value, formatted: exact(value) });
}

/** Fill `{name}` placeholders from `params`. */
function fill(value, params) {
  if (params === undefined) return value;
  return value.replace(/\{(\w+)\}/g, (match, name) => (
    params[name] === undefined ? match : String(params[name])
  ));
}

function t(key, params) {
  // Prefer exact flat key (e.g. "signin.stepAuthenticate") used by current locales.
  let value = Object.prototype.hasOwnProperty.call(state.strings, key)
    ? state.strings[key]
    : undefined;
  // Fallback: walk dotted keys into nested locale objects if present.
  if (value === undefined) {
    value = state.strings;
    for (const part of key.split('.')) {
      if (value === null || typeof value !== 'object') { value = undefined; break; }
      value = value[part];
    }
  }
  if (typeof value === 'string') return fill(value, params);

  /*
   * A plural entry is an object of forms - `{ one, few, many, other }` - chosen by the
   * language's own rules rather than by a count comparison, because the rules differ:
   * Polish has a "few" for 2-4 that English does not, and it also needs "many" for 5+.
   * `Intl.PluralRules` is the browser's own implementation of exactly that.
   *
   * A language may supply only the forms it needs; `other` is the fallback, and English
   * is guaranteed to have it.
   */
  if (value !== null && typeof value === 'object') {
    const count = Number(params?.count);
    if (!Number.isFinite(count)) return key;
    const form = new Intl.PluralRules(state.locale).select(count);
    const chosen = value[form] ?? value.other;
    return typeof chosen === 'string' ? fill(chosen, params) : key;
  }
  return key;
}

/** Re-apply translations to the static shell. */
function applyStaticText() {
  for (const node of document.querySelectorAll('[data-i18n]')) {
    node.textContent = t(node.dataset.i18n);
  }
  for (const node of document.querySelectorAll('[data-i18n-attr]')) {
    // `data-i18n-attr="title:key,aria-label:key2"` - attributes a translator must reach.
    for (const pair of node.dataset.i18nAttr.split(',')) {
      const [attribute, key] = pair.split(':').map((part) => part.trim());
      if (attribute !== '' && key !== undefined) node.setAttribute(attribute, t(key));
    }
  }
  document.documentElement.lang = state.locale;
}

/**
 * Fill the language menu with every language, as flags.
 *
 * Built once and toggled, rather than rebuilt on each open: the entries never change, and
 * a menu that is re-created on every click loses the focus ring mid-interaction.
 */
function renderLocaleMenu() {
  const menu = $('locale-menu');
  if (menu === null) return;
  menu.replaceChildren(...LOCALES.map((entry) => {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'picker__option';
    option.dataset.locale = entry.code;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(entry.code === state.locale));
    // The flag is the whole visible label: a menu of flags is narrower than a menu of
    // flags and names, and the name is still reachable as a tooltip and to a screen
    // reader. Built as nodes rather than as HTML, so text cannot be mistaken for markup.
    const flag = document.createElement('span');
    flag.className = 'picker__sign';
    flag.setAttribute('aria-hidden', 'true');
    flag.textContent = entry.flag;
    option.title = entry.label;
    option.setAttribute('aria-label', entry.label);
    option.append(flag);
    option.addEventListener('click', () => {
      closeLocaleMenu();
      void setLocale(entry.code);
    });
    return option;
  }));
}

/** Open or close the language menu. */
function closeLocaleMenu() {
  const menu = $('locale-menu');
  if (menu === null) return;
  menu.hidden = true;
  $('locale-button')?.setAttribute('aria-expanded', 'false');
}

function toggleLocaleMenu() {
  const menu = $('locale-menu');
  if (menu === null) return;
  const opening = menu.hidden;
  if (opening) {
    // Only one picker is open at a time. The invariant lives in the two toggles rather
    // than in their click handlers, so it holds no matter what opens them - it was
    // missing here, and the currency menu stayed open behind the language one.
    closeCurrencyMenu();
    renderLocaleMenu();
    menu.hidden = false;
    $('locale-button')?.setAttribute('aria-expanded', 'true');
    menu.querySelector('[data-locale]')?.focus();
  } else {
    closeLocaleMenu();
  }
}

/** The flag and name the switcher shows for the active language. */
function renderLocaleButton() {
  const entry = localeOf(state.locale);
  const flag = $('locale-flag');
  if (flag !== null) flag.textContent = entry.flag;
  const button = $('locale-button');
  if (button !== null) button.setAttribute('title', entry.label);
  for (const option of document.querySelectorAll('[data-locale]')) {
    option.classList.toggle('is-active', option.dataset.locale === state.locale);
  }
}

/**
 * Switch language.
 *
 * The whole view is re-rendered rather than patched: every string in it came from `t()`,
 * so a re-render is the one operation that cannot leave a half-translated screen behind.
 *
 * @param {string} code
 */
async function setLocale(code) {
  const entry = localeOf(code);
  if (entry.code === state.locale && Object.keys(state.strings).length > 0) return;
  if (!await loadLocale(entry.code)) return;
  localStorage.setItem(LOCALE_KEY, entry.code);
  rememberLocale(entry.code);
  applyStaticText();
  renderLocaleButton();
  // The currency tooltip is a translated name, so it is redrawn with everything else.
  renderCurrencyButton();
  renderAccountBadge();
  /*
   * A page the server drew carries its strings already, and those are not re-rendered here:
   * the document has to be asked for again in the new language. That is one request on a
   * deliberate language change, and it is the only way the server-rendered text can follow.
   */
  if (document.body?.dataset?.page !== undefined) {
    location.reload();
    return;
  }
  await render({ refreshAccount: false });
}

/**
 * The name of a currency in the language the dashboard is showing.
 *
 * `Intl.DisplayNames` is what makes this free: the browser already knows what a currency code
 * is called in every language it supports, so there is no table to translate and even a
 * language the dashboard does not ship gets a correct name. The English name in the table is
 * the fallback for a browser without the API.
 *
 * This used to be the English name in every language, on the reasoning that a currency is a
 * code with a sign and says the same thing everywhere. It does not: "British Pound" is
 * English, and it is what a Polish visitor read in the tooltip.
 *
 * @param {{code: string, label: string}} entry
 * @returns {string}
 */
function currencyName(entry) {
  try {
    return new Intl.DisplayNames([state.locale], { type: 'currency' }).of(entry.code) ?? entry.label;
  } catch {
    return entry.label;
  }
}

/**
 * Fill the currency menu with signs only.
 *
 * `¥` alone cannot tell JPY from CNY and `Fr` cannot tell CHF from anything else that
 * writes francs, so the code travels in the tooltip and the accessibility label instead
 * of widening the menu.
 */
function renderCurrencyMenu() {
  const menu = $('currency-menu');
  if (menu === null) return;
  menu.replaceChildren(...CURRENCIES.map((entry) => {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = 'picker__option';
    option.dataset.currency = entry.code;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(entry.code === state.currency));
    const sign = document.createElement('span');
    sign.className = 'picker__sign';
    sign.setAttribute('aria-hidden', 'true');
    sign.textContent = entry.sign;
    option.title = `${entry.code} ${currencyName(entry)}`;
    option.setAttribute('aria-label', `${entry.code} ${currencyName(entry)}`);
    option.append(sign);
    option.addEventListener('click', () => {
      closeCurrencyMenu();
      void setCurrency(entry.code);
    });
    return option;
  }));
}

function closeCurrencyMenu() {
  const menu = $('currency-menu');
  if (menu === null) return;
  menu.hidden = true;
  $('currency-button')?.setAttribute('aria-expanded', 'false');
}

function toggleCurrencyMenu() {
  const menu = $('currency-menu');
  if (menu === null) return;
  const opening = menu.hidden;
  if (opening) {
    closeLocaleMenu();
    renderCurrencyMenu();
    menu.hidden = false;
    $('currency-button')?.setAttribute('aria-expanded', 'true');
    menu.querySelector('[data-currency]')?.focus();
  } else {
    closeCurrencyMenu();
  }
}

/** The sign the picker shows for the active currency. */
function renderCurrencyButton() {
  const entry = currencyOf(state.currency);
  const sign = $('currency-sign');
  if (sign !== null) sign.textContent = entry.sign;
  const button = $('currency-button');
  if (button !== null) button.setAttribute('title', `${currencyName(entry)} (${entry.code})`);
  for (const option of document.querySelectorAll('[data-currency]')) {
    option.classList.toggle('is-active', option.dataset.currency === state.currency);
  }
}

/**
 * Switch currency.
 *
 * The rates are fetched before the view is redrawn, so an amount is never painted in one
 * currency and then corrected in another. If they cannot be fetched, the dashboard says so
 * and keeps showing the USD figures the server sent.
 *
 * @param {string} code
 */
async function setCurrency(code) {
  const entry = currencyOf(code);
  if (entry.code === state.currency) {
    closeCurrencyMenu();
    return;
  }
  state.currency = entry.code;
  try {
    localStorage.setItem(CURRENCY_KEY, entry.code);
  } catch {
    /* the choice just will not survive a reload */
  }
  renderCurrencyButton();
  const ready = await loadRates();
  if (!ready && entry.code !== 'USD') toast(t('currency.unavailable'), 'error');
  await render({ refreshAccount: false });
}

/**
 * Render the account pill and the single auth button in the top bar.
 *
 * One control, two states: "Log in" while logged out, a filled red

 */
function renderAccountBadge() {
  const badge = $('account-badge');
  const text = $('account-badge-text');
  const button = $('auth-button');
  const account = state.account;

  if (account === undefined) {
    badge.className = 'badge badge--gray';
    text.textContent = t('common.checking');
    button.hidden = true;
    return;
  }

  /*
   * The control appears only when it has something to do. Signed out there is nothing:
   * the overview *is* the sign-in form, so a "Log in" button beside it was a second door
   * to the same room. Signed in it is the way out, and it stays in the top bar where the
   * visitor last saw it.
   */
  button.hidden = !account.signedIn;
  if (account.signedIn) {
    // The balance and nothing else. The account is identified by the key it was signed in
    // with, which the visitor already knows, so a name here only repeated what they typed.
    const balance = account.allowance?.balance;
    /*
     * No balance is shown as a dash, not as the label. The label used to be the fallback, so
     * an account whose allowance had never been read displayed "Credits balance" in the same
     * place a number belongs - which reads as a value, and hid the fact that the reading had
     * failed. `balanceLow` is only meaningful once there is a balance to compare.
     */
    if (balance) {
      badge.className = account.balanceLow ? 'badge badge--amber' : 'badge badge--green';
      text.textContent = t('common.creditsAmount', { amount: balance });
    } else {
      badge.className = 'badge badge--gray';
      // A plain hyphen, which is what the rest of the dashboard uses for "no value".
      // An em dash was here first, and it is the one character this project has banned.
      text.textContent = '-';
      badge.setAttribute('title', t('account.balanceUnknown'));
    }
  } else {
    badge.className = 'badge badge--red';
    text.textContent = t('common.loggedOut');
  }
}

/**
 * Say why this account cannot be used, when DeepAI named a reason.
 *
 * Not "no balance": a dash is also what a slow read looks like. When DeepAI answers
 * `social_login_required` it has named the cause - DeepAI Code is for accounts signed in with
 * Google or Apple - and that is the one thing that tells the reader what to do.
 *
 * @param {{ issue?: string|null }} account
 * @returns {string} markup, empty when there is nothing to explain
 */
function accessIssueNote(account) {
  if (typeof account.issue !== 'string' || account.issue === '') return '';
  const reason = account.issue === 'social-login-required'
    ? t('account.socialLoginRequired')
    : t('account.issueUnavailable');
  return `<p class="tiny muted mt-2" id="account-issue">${esc(reason)}</p>`;
}

/** The top-bar action: log out. */
async function onAuthButton() {
  if (state.account?.signedIn === true) await logOutEverywhere();
}

/** Log out and repaint the current view. */
async function logOutEverywhere() {
  try {
    await api('/logout', { method: 'POST' });
    toast(t('common.loggedOut'));
  } catch (error) {
    toast(String(error.message ?? error), 'error');
  }
  await loadAccount();
  await render({ refreshAccount: false });
}

/**
 * Read everything the dashboard shows, in one request.
 *
 * The balance is refreshed from DeepAI as part of the same response (`?refresh=1`), so a
 * changed allowance is never stale. `refresh: false` skips the upstream check when a local
 * mutation only needs the rows read again.
 *
 * @param {{refresh?: boolean}} [options]
 * @returns {Promise<void>}
 */
async function loadAccount({ refresh = true } = {}) {
  try {
    const data = await api(`/dashboard${refresh ? '?refresh=1' : ''}`);
    state.dashboard = data;
    state.account = data.account;
    /*
     * A failed balance read is reported in the same response rather than as a second request,
     * and it must not log the user out: the session is good and the cached numbers still work.
     * The code rides along for the caller that wants to say it out loud.
     */
    state.refreshIssue = typeof data.refreshIssue === 'string' ? data.refreshIssue : undefined;
  } catch (error) {
    state.dashboard = null;
    state.refreshIssue = undefined;
    state.account = { signedIn: false, username: '', error: String(error.message ?? error) };
  }
  renderAccountBadge();
}

/**
 * The catalog, as the server drew it into this document.
 *
 * There is no model endpoint to ask: the model picker arrives with the page inside a
 * `<template>`, and the pills in it carry the ids and tiers as data attributes. Reading it is
 * what fills `state.models`, which is all the request table (for its tier badges) and the key
 * form need to know.
 *
 * @returns {Array<{id: string, displayName: string, premier: boolean}>}
 */
function readCatalog() {
  const template = $('model-pills');
  if (template === null || template.content === undefined) return [];
  state.models = [...template.content.querySelectorAll('.pill')].map((node) => ({
    id: node.dataset?.model ?? '',
    displayName: node.textContent ?? '',
    premier: node.dataset?.premier === 'true',
  }));
  return state.models;
}

/* ------------------------------------------------------------------- views */

const routes = {
  home: renderHome,
  keys: renderKeys,
};


/** A metric card. */
function metricCard({ eyebrow, value, label, foot }) {
  return `
    <div class="card">
      <div class="eyebrow">${esc(eyebrow)}</div>
      <div class="metric__value mt-2">${value}</div>
      <div class="metric__label">${esc(label)}</div>
      ${foot ? `<div class="metric__foot">${foot}</div>` : ''}
    </div>`;
}

/** A 14-day token sparkline. */
function sparkline(daily) {
  const max = Math.max(1, ...daily.map((day) => day.tokens));
  const peak = daily.reduce((best, day) => (day.tokens > best.tokens ? day : best), daily[0]);
  return `
    <div class="spark" title="${t('home.sparkTitle')}">
      ${daily.map((day) => {
        const height = Math.max(2, Math.round((day.tokens / max) * 44));
        const isPeak = day === peak && peak.tokens > 0;
        return `<div class="spark__bar" data-peak="${isPeak}" style="height:${height}px"
          title="${esc(day.label)}: ${counted('home.sparkTokens', day.tokens)}, ${counted('home.sparkRequests', day.requests)}"></div>`;
      }).join('')}
    </div>`;
}

/** Usage table for a per-model breakdown; hides models without usage. */
function modelUsageRows(models, emptyText) {
  const used = models.filter((model) => model.requests > 0 && model.totalTokens > 0);
  if (used.length === 0) {
    return `<tr><td colspan="4"><div class="empty"><div class="empty__title">${t('home.noUsage')}</div>${esc(emptyText)}</div></td></tr>`;
  }
  const max = Math.max(...used.map((model) => model.totalTokens));
  return used.map((model) => `
    <tr>
      <td>
        <div class="model-row__name truncate">${esc(model.model)}</div>
        <div class="tiny muted">${esc(t('models.lastUsed', { when: ago(model.lastUsedAt) }))}</div>
      </td>
      <td class="num">${exact(model.requests)}</td>
      <td class="num">${exact(model.totalTokens)}</td>
      <td style="width:120px">
        <div class="bar"><div class="bar__fill" style="width:${Math.round((model.totalTokens / max) * 100)}%"></div></div>
      </td>
    </tr>`).join('');
}

/**
 * Whether a model is on the paid tier, from the cached catalog.
 * Unknown models (removed from the catalog since) are left unmarked rather than
 * guessed at.
 */
function isPremiumModel(modelId) {
  const model = state.models.find((entry) => entry.id === modelId);
  return model === undefined ? undefined : model.premier === true;
}

/** Requests table. */
function requestRows(requests, showKey = true) {
  if (requests.length === 0) {
    return `<tr><td colspan="${showKey ? 7 : 6}"><div class="empty"><div class="empty__title">${t('home.noRequests')}</div>${t('home.sendRequest')} <code>/v1/chat/completions</code> ${t('home.sendRequestTail')}</div></td></tr>`;
  }
  return requests.map((item) => {
    const premium = isPremiumModel(item.model);
    return `
    <tr>
      <td class="tiny muted" title="${esc(when(item.createdAt))}">${esc(ago(item.createdAt))}</td>
      <td class="truncate" style="max-width:180px">
        <span class="row" style="gap:6px">
          <span class="truncate">${esc(item.model)}</span>
          ${premium === true
            ? `<span class="badge badge--violet" title="${t('common.billedInCredits')}">${t('common.premium')}</span>`
            : premium === false
              ? `<span class="badge badge--gray" title="${t('common.unmetered')}">${t('common.free')}</span>`
              : ''}
        </span>
      </td>
      ${showKey ? `<td class="truncate tiny" style="max-width:130px">${esc(item.keyName || '-')}</td>` : ''}
      <td class="num">${item.totalTokens > 0 ? exact(item.totalTokens) : '-'}</td>
      <td class="num tiny muted">${item.inputTokens}/${item.outputTokens}${item.reasoningTokens > 0 ? `<span title="${t('home.reasoningTokens')}">, r${tokens(item.reasoningTokens)}</span>` : ''}</td>
      <td class="num tiny muted">${esc(duration(item.durationMs))}</td>
      <td>${item.ok
        ? `<span class="badge badge--green"><span class="dot"></span>${item.status}</span>`
        : `<span class="badge badge--red" title="${esc(item.errorCode ?? '')}">${item.status || 'error'}</span>`}</td>
    </tr>`;
  }).join('');
}

/** Sign-in / account card, shared by the overview. */
function accountCard() {
  const account = state.account ?? {};
  if (!account.signedIn) {
    return `
      <div class="card" data-masonry-card>
        <div class="row row--between">
          <div>
            <div class="card__title">${t('account.title')}</div>
            <div class="card__sub">${t('account.subtitle')}</div>
          </div>
          <span class="badge badge--red"><span class="dot"></span>${t('account.notSignedIn')}</span>
        </div>
        <div class="mt-3 stack">
          <div class="note">${t('account.lead')}</div>
          ${signInRoutes('account-')}
        </div>
      </div>`;
  }
  /*
   * Which DeepAI account this is, in DeepAI's own naming, and on every signed-in card.
   *
   * One email can exist at DeepAI twice - as a password account and as a Google account - and
   * those are not the same account, with different credits and different DeepAI Code access. A
   * card that says only "signed in" leaves the reader unable to tell which one the gateway
   * landed on, and unable to see that the access they have belongs to the other.
   */
  const allowance = account.allowance;
  const balance = Number(allowance?.balance);
  const granted = Number(allowance?.granted);
  const used = Number.isFinite(balance) && Number.isFinite(granted) ? Math.max(0, granted - balance) : undefined;
  const pct = Number.isFinite(used) && granted > 0 ? Math.min(100, Math.round((used / granted) * 100)) : undefined;

  return `
    <div class="card" data-masonry-card>
      <div class="row row--between">
        <div>
          <div class="card__title">${t('account.title')}</div>
          <div class="card__sub" id="account-identity">${esc(t('account.signedInAs'))}:
            <span class="mono">${esc(String(account.username ?? '-'))}</span></div>
          ${account.isPro ? `<div class="card__sub">${t('account.pro')}</div>` : ''}
        </div>
        <span class="badge ${account.balanceLow ? 'badge--amber' : 'badge--green'}"><span class="dot"></span>${account.balanceLow ? t('account.lowBalance') : t('account.active')}</span>
      </div>
      ${allowance && allowance.balance !== null ? `
        <div class="mt-3">
          <div class="row row--between tiny muted">
            <span>${t('account.credits')}</span>
            <span class="mono">${esc(allowance.balance)} / ${esc(allowance.granted ?? '-')}</span>
          </div>
          ${pct !== undefined ? `<div class="bar mt-2"><div class="bar__fill ${account.balanceLow ? 'bar__fill--warn' : ''}" style="width:${pct}%"></div></div>` : ''}
          <div class="tiny muted mt-2">${t('account.resets', { when: allowance.refreshAt ? when(Date.parse(allowance.refreshAt)) : '-' })}</div>
        </div>` : ''}
      <div class="row mt-3 row--wrap">
        <button class="btn btn--secondary btn--sm" id="refresh-allowance">${t('account.refresh')}</button>
        <button class="btn btn--danger btn--sm" id="forget-account">${t('account.forget')}</button>
        <span class="spacer"></span>
        <span class="tiny muted">${esc(keyQuotaLabel(account.keyQuota))}</span>
      </div>
      ${accessIssueNote(account)}
      <div class="tiny muted mt-2">
        ${t('account.sessionNote', { when: account.sessionExpiresAt ? when(account.sessionExpiresAt) : t('common.never') })}
      </div>
      <div class="auth-activity" id="auth-events"></div>
    </div>`;
}

/**
 * Finish a sign-in: take the account, redraw, and make sure the balance is known.
 *
 * Every route ends here, and the balance is the reason it exists. Signing in stores the key
 * and asks DeepAI for the allowance in the background - so when that read fails, which is
 * the case this whole path was built around, the dashboard showed an account with no
 * balance and no explanation: a dash where a number belongs, and nothing to say why.
 *
 * So the read is retried once, in the open, and a failure is reported with the same
 * translated message the Refresh button uses. It is one request, only when there is no
 * balance to show, and only after a sign-in.
 *
 * @returns {Promise<void>}
 */
async function afterSignIn() {
  await loadAccount();
  await render({ refreshAccount: false });
  if (state.account?.signedIn !== true) return;
  /*
   * The sign-in itself worked, and the balance read may not have - and that difference has to
   * be said, because the dash where Credits belong is otherwise the only sign. The session
   * stays (a failed read is not a failed sign-in); the reason is translated from its code,
   * exactly as the refresh button reports it.
   */
  if (state.refreshIssue !== undefined) {
    toast(refreshError({ code: state.refreshIssue }), 'error');
    state.refreshIssue = undefined;
  }
}

/**
 * The sentence to show for a failed sign-in.
 *
 * A failure arrives either as a thrown `ApiError` (which is what `api()` does for `ok:false`)
 * or as a returned object, and both carry the server's `code` when there is one. The code is
 * translated; an unknown one falls back to a sign-in sentence, not to `error.refresh`.
 * Using the refresh fallback here named the wrong operation: a refused sign-in read as
 * "Could not refresh", which sent the reader looking at the balance instead of the login.
 *
 * @param {unknown} error - a thrown ApiError.
 * @returns {string}
 */
function failureMessage(error) {
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : undefined;
  if (code !== undefined) {
    const key = `account.refreshError.${code}`;
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return t('error.signin');
}

/**
 * Why the balance could not be read, in the visitor's language.
 *
 * The server answers with a code and an English sentence, and only the code is translated
 * here. The sentence is never shown, not even when the code is unknown: it is the server's
 * internal wording ("the key was rejected"), which reads as a fault in the visitor's key and
 * is in one language while the dashboard may be in another. An unknown code gets the
 * generic translated line, and the detail stays in the log and the account's event trail,
 * where it belongs.
 *
 * @param {{code?: string}} result
 * @returns {string}
 */
function refreshError(result) {
  const code = typeof result?.code === 'string' && result.code !== '' ? result.code : 'unreachable';
  const key = `account.refreshError.${code}`;
  const translated = t(key);
  return translated === key ? t('error.refresh') : translated;
}

/** One-line summary of the key quota. */
function keyQuotaLabel(quota) {
  if (quota === undefined || quota === null) return '';
  return t('account.keysUsed', { used: exact(quota.used), max: exact(quota.max) });
}

/** Fill the small auth-event list inside the account card. */
function renderAuthEvents(events) {
  const target = $('auth-events');
  if (target === null) return;
  const title = `<div class="eyebrow">${esc(t('account.activityTitle'))}</div>`;
  if (events.length === 0) {
    target.innerHTML = `${title}<div class="tiny muted mt-2">${esc(t('account.activityEmpty'))}</div>`;
    return;
  }
  /*
   * A table, not a sentence: five refreshes in a row read as one long repeated line, and
   * the times were the only part that changed. The last five events are enough to answer
   * "what happened here" without turning a small card into a log viewer.
   *
   * The server names its own events; each is labelled here so the trail reads in the
   * visitor's language rather than in the vocabulary of the database.
   */
  target.innerHTML = `${title}
    <div class="auth-activity__scroll mt-2">
      <table class="table table--activity">
        <thead><tr><th>${esc(t('metric.when'))}</th><th>${esc(t('account.activityEvent'))}</th></tr></thead>
        <tbody>${events.map((event) => `
          <tr>
            <td class="tiny muted" title="${esc(when(event.createdAt))}">${esc(ago(event.createdAt))}</td>
            <td>${esc(t(`authEvent.${event.event}`))}</td>
          </tr>`).join('')}</tbody>
      </table>
    </div>`;
}

/**
 * "Money saved" panel.
 *
 * Prices the same token counts against the public APIs these models mirror, so
 * the number answers "what would this traffic have cost elsewhere".
 */
function savingsCard(savings) {
  if (savings === undefined) return '';
  const { month, today, all } = savings;
  const unpriced = month.unpricedModels ?? [];
  const pricing = savings.pricing ?? {};
  const live = pricing.source === 'live';
  const asOf = pricing.capturedAt ? new Date(pricing.capturedAt).toLocaleString() : 'unknown';

  const rows = month.perModel
    .filter((entry) => entry.tokens > 0)
    .slice(0, 6)
    .map((entry) => `
      <tr>
        <td class="truncate" style="max-width:200px">${esc(entry.model)}</td>
        <td class="num">${tokens(entry.tokens)}</td>
        <td class="num">${entry.priced ? esc(money(entry.usd)) : `<span class="muted" title="${t('pricing.noEquivalent')}">n/a</span>`}</td>
      </tr>`)
    .join('');

  return `
    <div class="card">
      <div class="row row--between">
        <div>
          <div class="card__title">${t('home.moneySaved')}</div>
          <div class="card__sub">${t('home.moneySavedSub')}</div>
          ${moneyNote()}
        </div>
        <div class="row" style="gap:8px">
          <span class="badge ${live ? 'badge--green' : 'badge--amber'}"
                title="${esc(live ? t('pricing.live') : t('pricing.bundled', { source: pricing.source ?? 'bundled' }))}">
            <span class="dot"></span>${live ? t('pricing.liveRates') : t('pricing.cachedRates')}
          </span>
          <span class="badge badge--gray">${esc(t('home.monthThisMonth', { amount: money(month.usd) }))}</span>
        </div>
      </div>

      <div class="grid grid--3 mt-3">
        <div>
          <div class="eyebrow">${t('metric.today')}</div>
          <div class="metric__value" style="font-size:22px">${esc(money(today.usd))}</div>
        </div>
        <div>
          <div class="eyebrow">${t('metric.thisMonth')}</div>
          <div class="metric__value" style="font-size:22px">${esc(money(month.usd))}</div>
        </div>
        <div>
          <div class="eyebrow">${t('metric.allTime')}</div>
          <div class="metric__value" style="font-size:22px">${esc(money(all.usd))}</div>
        </div>
      </div>

      ${rows === '' ? '' : `
        <div class="table-wrap mt-3">
          <table class="table">
            <thead><tr><th>${t('metric.model')}</th><th class="num">${t('metric.tokens')}</th><th class="num">${t('metric.equivalent')}</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`}

      <div class="row row--between mt-3">
        <p class="tiny muted" style="margin:0;max-width:70ch">
          ${esc(t('pricing.pricedAgainst', { when: asOf }))}
          ${unpriced.length > 0 ? esc(t('pricing.notPriced', { models: unpriced.join(', ') })) : ''}
          ${esc(t('pricing.cacheNote'))}
        </p>
        <button class="btn btn--secondary btn--sm" id="refresh-pricing">${t('pricing.refresh')}</button>
      </div>
    </div>`;
}

/** Wire the account card buttons. */
function wireAccountCard(rerender) {
  // The same sign-in controls as the log-in screen, so the two cannot drift apart.
  wireSignInForms(rerender);

  $('refresh-allowance')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = t('pricing.refreshing');
    // One request: the dashboard endpoint performs the same live balance read the old
    // `/account/refresh` call did, and returns the account with the fresh allowance.
    await loadAccount();
    if (state.refreshIssue !== undefined) {
      toast(refreshError({ code: state.refreshIssue }), 'error');
    } else if (state.account?.allowance) {
      toast(t('account.balanceToast', { amount: state.account.allowance.balance }));
    } else {
      toast(t('error.refresh'), 'error');
    }
    rerender();
  });

  // Removing the account is destructive, so it gets its own confirm step.
  $('forget-account')?.addEventListener('click', async () => {
    const confirmed = await confirmAction({
      title: t('account.removeTitle'),
      lines: [
        t('account.removeLine1'),
        t('account.removeLine2'),
        t('account.removeLine3'),
      ],
      confirmLabel: t('account.removeConfirm'),
      danger: true,
    });
    if (!confirmed) return;
    try {
      await api('/account/forget', { method: 'POST' });
      toast(t('account.removed'));
      await loadAccount();
      await render({ refreshAccount: false });
    } catch (error) {
      toast(String(error.message ?? error), 'error');
    }
  });
}

/* -------------------------------------------------------------------- home */

/**
 * Lay the overview cards out by what they actually contain.
 *
 * A grid gives every card in a row the same height but cannot move a card to the column
 * with the shortest stack, so a short table leaves a hole under itself while the column
 * beside it runs long. This measures each card at its real width, splits the source order
 * into the contiguous split whose two stacks are closest in height, and then stretches the
 * cards in the shorter stack until both stacks end on the same line. Source order is kept
 * inside each column, and at narrow widths the cards simply stack in one column.
 */
function layoutHomeMasonry() {
  const root = $('home-masonry');
  if (root === null) return;

  const cards = [...root.querySelectorAll('.card[data-masonry-card]')];
  if (cards.length === 0) return;

  // Undo a previous pass before measuring, or a card would inherit the stretch it just got.
  for (const card of cards) {
    card.style.removeProperty('flex-grow');
  }
  root.replaceChildren(...cards);

  const wide = window.matchMedia('(min-width: 1081px)').matches;
  root.dataset.columns = wide ? '2' : '1';
  if (!wide) return;

  const gap = Number.parseFloat(window.getComputedStyle?.(root).rowGap ?? '') || 14;
  const columnWidth = (root.clientWidth - gap) / 2;
  if (!(columnWidth > 0)) return;

  const columns = [document.createElement('div'), document.createElement('div')];
  for (const column of columns) {
    column.className = 'home-masonry__col';
    root.appendChild(column);
  }

  /*
   * Measure in a column at the final width, one card at a time. Measuring the whole
   * gallery first would report heights from the wide layout, and a table that wraps to
   * two lines in a half-width column would be counted as one line.
   */
  const heights = [];
  for (const card of cards) {
    columns[0].appendChild(card);
    heights.push(card.getBoundingClientRect().height);
  }

  const total = heights.reduce((sum, height) => sum + height, 0);
  let split = 1;
  let leftHeight = 0;
  let bestDelta = Infinity;
  for (let index = 1; index < cards.length; index += 1) {
    leftHeight += heights[index - 1];
    const leftTotal = leftHeight + gap * (index - 1);
    const rightTotal = total - leftHeight + gap * (cards.length - index - 1);
    const delta = Math.abs(leftTotal - rightTotal);
    if (delta < bestDelta) {
      bestDelta = delta;
      split = index;
    }
  }

  const groups = [cards.slice(0, split), cards.slice(split)];
  const groupHeights = [heights.slice(0, split), heights.slice(split)];
  const natural = groupHeights.map(
    (list) => list.reduce((sum, height) => sum + height, 0) + gap * Math.max(0, list.length - 1),
  );
  // Both columns end on one line: the shorter stack takes the difference.
  const target = Math.ceil(Math.max(...natural));
  for (let index = 0; index < columns.length; index += 1) {
    const group = groups[index];
    const list = groupHeights[index];
    columns[index].replaceChildren(...group);
    columns[index].style.height = `${target}px`;
    for (let cardIndex = 0; cardIndex < group.length; cardIndex += 1) {
      // Grow by natural height, so the extra space is shared in proportion to content.
      group[cardIndex].style.flexGrow = String(Math.max(1, list[cardIndex]));
    }
  }
}

let homeLayoutTimer = null;

/** Re-run the measured layout after the viewport or a font settles. */
function scheduleHomeLayout() {
  if (homeLayoutTimer !== null) clearTimeout(homeLayoutTimer);
  homeLayoutTimer = setTimeout(() => {
    homeLayoutTimer = null;
    layoutHomeMasonry();
  }, 60);
}

window.addEventListener('resize', scheduleHomeLayout, { passive: true });

async function renderHome() {
  if (needsLogin()) return;
  view.innerHTML = `<div class="loading"><span class="spinner"></span>${t('home.loading')}</div>`;

  // The overview was six requests - account, live balance, account again, summary, recent
  // requests and events. `loadAccount` now fetches one dashboard payload holding all of it,
  // and this view reads that copy instead of asking again.
  if (state.dashboard?.usage === undefined) await loadAccount();
  if (needsLogin()) return;
  const data = state.dashboard?.usage;
  if (data === undefined) {
    view.innerHTML = `<div class="note note--error">${esc(t('error.usage', { message: t('account.issueUnavailable') }))}</div>`;
    return;
  }
  const recent = { requests: state.dashboard?.recent ?? [] };

  const { today, month, all } = data;
  const modelsUsedMonth = data.modelsMonth.filter((model) => model.totalTokens > 0);

  view.innerHTML = `
    <div class="page__head">
      <h1 class="page__title">${t('home.title')}</h1>
    </div>

    <div class="stack">
      <div class="grid grid--4">
        ${metricCard({
          eyebrow: t('metric.tokensThisMonth'),
          value: tokens(month.totalTokens),
          label: t('metric.tokensThisMonthFoot'),
          foot: `${counted('metric.requestsCount', month.requests)}, ${counted('metric.failedCount', month.failedRequests)}`,
        })}
        ${metricCard({
          eyebrow: t('metric.tokensToday'),
          value: tokens(today.totalTokens),
          label: t('metric.tokensTodayFoot'),
          foot: `${counted('metric.requestsCount', today.requests)}, ${counted('metric.failedCount', today.failedRequests)}`,
        })}
        ${metricCard({
          eyebrow: t('metric.allTime'),
          value: tokens(all.totalTokens),
          label: t('metric.allTimeFoot'),
          foot: `${counted('metric.requestsCount', all.requests)}, ${t('metric.averageDuration', { duration: duration(all.avgDurationMs) })}`,
        })}
        ${metricCard({
          eyebrow: t('metric.cacheReads'),
          value: tokens(month.cacheReadTokens),
          label: t('metric.cacheReadsFoot'),
          foot: t('metric.cacheDetail', { reasoning: exact(month.reasoningTokens), writes: exact(month.cacheWriteTokens) }),
        })}
      </div>

      ${savingsCard(data.savings)}

 <div class="home-masonry" id="home-masonry">
 <div class="card card--flush" data-masonry-card>
 <div class="card__head">
 <div>
 <div class="card__title">${t('home.byModel')}</div>
 <div class="card__sub">${t('home.byModelSub')}</div>
 </div>
 <span class="badge badge--gray">${counted('home.modelsActive', modelsUsedMonth.length)}</span>
 </div>
 <div class="table-wrap">
 <table class="table">
 <thead><tr>
 <th>${t('metric.model')}</th><th class="num">${t('metric.requests')}</th><th class="num">${t('metric.tokens')}</th><th></th>
 </tr></thead>
 <tbody>${modelUsageRows(data.modelsMonth, t('home.modelsEmpty'))}</tbody>
 </table>
 </div>
 </div>

 ${accountCard()}

 <div class="card" data-masonry-card>
 <div class="eyebrow">${t('home.last14')}</div>
 <div class="mt-3 spark-wrap">${sparkline(data.daily)}</div>
 <div class="row row--between tiny muted mt-2">
 <span>${esc(data.daily[0]?.label ?? '')}</span>
 <span>${esc(data.daily.at(-1)?.label ?? '')}</span>
 </div>
 </div>

 <div class="card" data-masonry-card>
 <div class="eyebrow">${t('home.useIt')}</div>
 <div class="tiny muted mt-2">${t('home.useItSub')}</div>
 <div class="eyebrow mt-3">OpenAI</div>
 <div class="stack mt-2" id="home-snippets-openai"></div>
 <div class="eyebrow mt-3">Anthropic</div>
 <div class="tiny muted mt-2">${t('home.useItAnthropicSub')}</div>
 <div class="stack mt-2" id="home-snippets-anthropic"></div>
 </div>
 </div>

      <div class="card card--flush mt-3">
        <div class="card__head">
          <div>
            <div class="card__title">${t('home.recent')}</div>
            <div class="card__sub">${t('home.recentSub')}</div>
          </div>
          <div class="row" style="gap:6px">
            <a class="btn btn--ghost btn--sm" href="/api/usage/export?format=csv" download>${t('home.export')}</a>
            <a class="btn btn--ghost btn--sm" href="#/keys">${t('home.manageKeys')}</a>
          </div>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr>
              <th>${t('metric.when')}</th><th>${t('metric.model')}</th><th>${t('metric.key')}</th><th class="num">${t('metric.tokens')}</th>
              <th class="num hide-sm">${t('metric.inOut')}</th><th class="num hide-sm">${t('metric.time')}</th><th>${t('metric.status')}</th>
            </tr></thead>
            <tbody>${requestRows(recent.requests, true)}</tbody>
          </table>
        </div>
      </div>
    </div>`;

 // Snippets need real nodes so their copy buttons work.
 const base = `${location.origin}/v1`;
 const openai = $('home-snippets-openai');
 openai.appendChild(snippet(`OPENAI_BASE_URL=${base}
OPENAI_API_KEY=sk-...`));
 openai.appendChild(snippet(`curl ${base}/chat/completions \\
 -H "Authorization: Bearer sk-..." \\
 -H "content-type: application/json" \\
 -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"hi"}]}'`));
 const anthropic = $('home-snippets-anthropic');
 anthropic.appendChild(snippet(`ANTHROPIC_BASE_URL=${location.origin}
ANTHROPIC_API_KEY=sk-...`));
 anthropic.appendChild(snippet(`curl ${base}/messages \\
 -H "x-api-key: sk-..." \\
 -H "anthropic-version: 2023-06-01" \\
 -H "content-type: application/json" \\
 -d '{"model":"deepseek-v4.1-flash","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'`));
 layoutHomeMasonry();
 document.fonts?.ready.then(scheduleHomeLayout);
 // The trail arrived with the dashboard; painting it is no extra request.
 if (state.account?.signedIn) renderAuthEvents(state.dashboard?.events ?? []);

  wireAccountCard(() => renderHome());

  $('refresh-pricing')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = t('pricing.refreshing');
    try {
      const result = await api('/pricing/refresh', { method: 'POST' });
      toast(result.ok
        ? t('error.ratesRefreshed', { count: result.matched.length })
        : t('error.ratesFailed', { message: result.error }), result.ok ? 'ok' : 'error');
    } catch (error) {
      toast(String(error.message ?? error), 'error');
    }
    renderHome();
  });
}

/* -------------------------------------------------------------------- keys */

async function renderKeys() {
  if (needsLogin()) return;
  view.innerHTML = `<div class="loading"><span class="spinner"></span>${t('keys.loading')}</div>`;
  // The keys came with the dashboard payload; a route change already loaded it.
  if (!Array.isArray(state.dashboard?.keys)) await loadAccount();
  if (needsLogin()) return;
  const payload = state.dashboard;
  if (!Array.isArray(payload?.keys)) {
    view.innerHTML = `<div class="note note--error">${esc(t('error.keys', { message: t('account.issueUnavailable') }))}</div>`;
    return;
  }
  const keys = payload.keys;
  const quota = payload.quota ?? { used: keys.length, max: 5, remaining: 0, atLimit: false };
  // A key change alters the same payload the page is drawn from, so re-read it once and
  // repaint. No separate `/keys` request, and no balance round trip either.
  const refresh = async () => {
    await loadAccount({ refresh: false });
    await renderKeys();
  };

  const limitCell = (key) => {
    const parts = [];
    if (key.limitTokens !== null) {
      const pct = Math.min(100, Math.round((key.usage.totalTokens / key.limitTokens) * 100));
      parts.push(`
        <div class="tiny mono">${exact(key.usage.totalTokens)} / ${exact(key.limitTokens)} tokens</div>
        <div class="bar mt-2"><div class="bar__fill ${pct >= 100 ? 'bar__fill--over' : pct >= 80 ? 'bar__fill--warn' : ''}" style="width:${pct}%"></div></div>`);
    }
    if (key.limitRequests !== null) {
      const pct = Math.min(100, Math.round((key.usage.requests / key.limitRequests) * 100));
      parts.push(`
        <div class="tiny mono mt-2">${exact(key.usage.requests)} / ${exact(key.limitRequests)} requests</div>
        <div class="bar mt-2"><div class="bar__fill ${pct >= 100 ? 'bar__fill--over' : pct >= 80 ? 'bar__fill--warn' : ''}" style="width:${pct}%"></div></div>`);
    }
    if (parts.length === 0) return `<span class="tiny muted">${t('common.unlimited')}</span>`;
    const windowLabel = key.limitWindow === 'total'
      ? t('metric.inTotal')
      : t('metric.perWindow', { window: t(`window.${key.limitWindow}`) });
    return `${parts.join('')}<div class="tiny muted mt-2">${windowLabel}</div>`;
  };

  const statusBadge = (status) => {
    const map = {
      active: 'badge--green', limited: 'badge--amber', expired: 'badge--amber', revoked: 'badge--red',
    };
    // The status comes from the server as a stable code; the label is translated here.
    return `<span class="badge ${map[status] ?? 'badge--gray'}"><span class="dot"></span>${esc(t(`status.${status}`))}</span>`;
  };

  const modelNames = (ids) => ids.map((id) => (
    state.models.find((model) => model.id === id)?.displayName ?? id
  ));

  const modelCell = (key) => {
    const category = key.modelCategory
      ?? (key.modelsRestricted === true ? 'custom' : 'all');
    if (category === 'free') return `<span class="tiny muted">${t('models.freeTier')}</span>`;
    if (category === 'paid') return `<span class="tiny muted">${t('models.paidTier')}</span>`;
    if (category !== 'custom') return `<span class="tiny muted">${t('common.allModels')}</span>`;
    if (key.allowedModels.length === 0) return `<span class="badge badge--red">${t('common.none')}</span>`;
    /*
     * The count alone made a restricted key look the same whichever models it held. The names
     * are shown for the first two, and the rest stay behind the title, so a table row stays a
     * row rather than turning into the key's whole allow-list.
     */
    const names = modelNames(key.allowedModels);
    const shown = names.slice(0, 2).join(', ');
    const more = names.length > 2 ? ` +${names.length - 2}` : '';
    return `<span class="tiny muted" title="${esc(names.join(', '))}">${esc(shown)}${esc(more)}</span>`;
  };

  const row = (key) => `
    <tr>
      <td>
        <div class="model-row__name">${esc(key.name)}</div>
        <div class="tiny muted mono">${esc(key.prefix)}...</div>
      </td>
      <td class="tiny muted">${esc(key.owner || '-')}</td>
      <td>${statusBadge(key.status)}</td>
      <td class="tiny muted">${key.expiresAt === null ? t('form.expiryNever') : esc(when(key.expiresAt))}</td>
      <td>${modelCell(key)}</td>
      <td style="min-width:170px">${limitCell(key)}</td>
      <td class="tiny muted hide-sm">${esc(ago(key.lastUsedAt))}</td>
      <td>
        <div class="row" style="gap:6px">
          <button class="btn btn--secondary btn--sm" data-action="edit" data-id="${esc(key.id)}">${t('common.edit')}</button>
          <button class="btn btn--danger-ghost btn--sm" data-action="revoke" data-id="${esc(key.id)}">${t('common.revoke')}</button>
        </div>
      </td>
    </tr>`;

  view.innerHTML = `
    <div class="page__head">
      <h1 class="page__title">${t('keys.title')}</h1>
      <p class="page__sub">${t('keys.subtitle')}</p>
    </div>

    <div class="stack">
      <div class="row row--between">
        <span class="eyebrow">${t('account.keysUsed', { used: exact(keys.length), max: exact(quota.max) })}</span>
        <button class="btn btn--primary" id="new-key" ${quota.atLimit ? `disabled title="${t('keys.revokeFirst')}"` : ''}>${t('keys.create')}</button>
      </div>

      ${quota.atLimit
        ? `<div class="note note--warning">${t('keys.maxReached', { max: exact(quota.max) })}</div>`
        : ''}

      <div class="card card--flush">
        <div class="table-wrap">
          <table class="table">
            <thead><tr>
              <th>${t('metric.key')}</th><th>${t('metric.owner')}</th><th>${t('metric.status')}</th><th>${t('metric.expires')}</th><th>${t('models.title')}</th><th>${t('metric.limits')}</th>
              <th class="hide-sm">${t('metric.lastUsed')}</th><th></th>
            </tr></thead>
            <tbody>${keys.length === 0
              ? `<tr><td colspan="8"><div class="empty"><div class="empty__title">${t('keys.empty')}</div>${
                  state.account?.signedIn === true
                    ? t('keys.emptyCta')
                    : t('keys.emptyLogin')
                }</div></td></tr>`
              : keys.map(row).join('')}</tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="eyebrow">${t('keys.authTitle')}</div>
        <div class="tiny muted mt-2">${t('keys.authEvery')} <code>/v1</code> ${t('keys.authRequestNeedsKey')} <code>/v1/models</code> ${t('keys.authListsOnly')}</div>
        <div class="eyebrow mt-3">OpenAI</div>
        <div class="stack mt-2" id="auth-snippets-openai"></div>
        <div class="eyebrow mt-3">Anthropic</div>
        <div class="tiny muted mt-2">${t('keys.authAnthropicSub')}</div>
        <div class="stack mt-2" id="auth-snippets-anthropic"></div>
      </div>
    </div>`;

  const base = `${location.origin}/v1`;
  const openai = $('auth-snippets-openai');
  openai.appendChild(snippet(`curl ${base}/chat/completions \\
    -H "Authorization: Bearer sk-..." \\
    -H "content-type: application/json" \\
    -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"hi"}]}'`));
  openai.appendChild(snippet(`OPENAI_BASE_URL=${base}\nOPENAI_API_KEY=sk-...`));
  const anthropic = $('auth-snippets-anthropic');
  anthropic.appendChild(snippet(`curl ${base}/messages \\
    -H "x-api-key: sk-..." \\
    -H "anthropic-version: 2023-06-01" \\
    -H "content-type: application/json" \\
    -d '{"model":"deepseek-v4.1-flash","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'`));
  anthropic.appendChild(snippet(`ANTHROPIC_BASE_URL=${location.origin}\nANTHROPIC_API_KEY=sk-...`));

  $('new-key').addEventListener('click', () => openKeyModal(undefined, refresh));

  view.querySelectorAll('[data-action]').forEach((button) => {
    button.addEventListener('click', async () => {
      const id = button.dataset.id;
      const action = button.dataset.action;
      const key = keys.find((item) => item.id === id);
      if (action === 'edit') {
        openKeyModal(key, refresh);
        return;
      }

      if (action === 'revoke') {
        const confirmed = await confirmAction({
          title: t('keys.revokeTitle'),
          lines: [
            // The name is the visitor's own text, and `confirmAction` sets it as text, so it
            // cannot become markup. It is passed as a parameter rather than joined in, so a
            // translation can put it where its own grammar wants it.
            t('keys.revokeLine1', { name: key.name }),
            t('keys.revokeLine2'),
            t('keys.revokeLine3'),
          ],
          confirmLabel: t('keys.revokeConfirm'),
          danger: true,
        });
        if (!confirmed) return;
        await api(`/keys/${id}/revoke`, { method: 'POST' });
        toast(t('keys.revoked'));
        return refresh();
      }
    });
  });
}

/** Create/edit dialog for one key. */
function openKeyModal(existing, onDone) {
  const form = document.createElement('div');
  form.className = 'stack';

  const name = document.createElement('input');
  name.className = 'input';
  name.placeholder = t('form.namePlaceholder');
  name.value = existing?.name ?? '';

  // --- Limits -------------------------------------------------------------
  // `unlimited` is the default: no token or request cap at all.
  const window_ = document.createElement('select');
  window_.className = 'select';
  for (const [value, label] of [
    ['unlimited', t('common.unlimited')],
    ['hour', t('form.perHour')],
    ['day', t('form.perDay')],
    ['month', t('form.perMonth')],
    ['total', t('form.perTotal')],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    window_.appendChild(option);
  }
  window_.value = existing?.limitWindow ?? 'unlimited';

  const limitTokens = document.createElement('input');
  limitTokens.className = 'input';
  limitTokens.type = 'number';
  limitTokens.min = '0';
  limitTokens.placeholder = t('form.noLimit');
  limitTokens.value = existing?.limitTokens ?? '';

  const limitRequests = document.createElement('input');
  limitRequests.className = 'input';
  limitRequests.type = 'number';
  limitRequests.min = '0';
  limitRequests.placeholder = t('form.noLimit');
  limitRequests.value = existing?.limitRequests ?? '';

  const tokensField = field(t('form.tokenLimit'), limitTokens, t('form.tokenLimitHint'));
  const requestsField = field(t('form.requestLimit'), limitRequests, t('form.requestLimitHint'));

  // --- Expiry -------------------------------------------------------------
  const expiryMode = document.createElement('select');
  expiryMode.className = 'select';
  for (const [value, label] of [['never', t('form.expiryNever')], ['date', t('form.expiryOnDate')]]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    expiryMode.appendChild(option);
  }
  expiryMode.value = existing?.expiresAt ? 'date' : 'never';

  const expiryDate = document.createElement('input');
  expiryDate.className = 'input';
  expiryDate.type = 'date';
  const originalExpiryDate = existing?.expiresAt
    ? new Date(existing.expiresAt).toISOString().slice(0, 10)
    : '';
  if (existing?.expiresAt) expiryDate.value = originalExpiryDate;
  const expiryField = field(t('form.expiryDate'), expiryDate, t('form.expiryHint'));

  /*
   * A date field has no time, so a new expiry means the end of that day. An existing expiry
   * keeps its exact instant while the displayed date is unchanged: without this, opening an
   * expired key and pressing Save would quietly move its expiry to 23:59 and revive it.
   */
  const expiryAt = () => {
    if (expiryMode.value !== 'date' || expiryDate.value === '') return null;
    if (existing?.expiresAt !== null && existing?.expiresAt !== undefined
        && expiryDate.value === originalExpiryDate) {
      return existing.expiresAt;
    }
    return new Date(`${expiryDate.value}T23:59:59`).getTime();
  };

  // --- Models -------------------------------------------------------------
  // Free models are preselected: a new key is useful immediately, and the
  // operator opts in to the billed ones deliberately. The quick actions are
  // the only way to widen or clear the selection.
  /*
   * The pills are drawn by the server into the document and cloned here, so the form knows the
   * catalog without asking for it: a model endpoint would be the same list under another name,
   * and open to whoever wanted one.
   */
  const pillTemplate = $('model-pills');
  const catalog = pillTemplate === null || pillTemplate.content === undefined
    ? []
    : [...pillTemplate.content.querySelectorAll('.pill')].map((node) => ({
      id: node.dataset?.model ?? '',
      premier: node.dataset?.premier === 'true',
      node,
    }));
  const freeIds = catalog.filter((model) => !model.premier).map((model) => model.id);
  const paidIds = catalog.filter((model) => model.premier).map((model) => model.id);

  let category = existing?.modelCategory
    ?? (existing === undefined ? 'free' : (existing.modelsRestricted === true ? 'custom' : 'all'));
  if (!['all', 'free', 'paid', 'custom'].includes(category)) category = 'all';
  const selected = new Set(
    existing === undefined || category !== 'custom'
      ? []
      : (existing.allowedModels ?? []),
  );

  const modelList = document.createElement('div');
  modelList.className = 'pill-list';
  const pills = new Map();
  /*
   * `data-on` paints a pill; `aria-pressed` says the same thing to a screen reader, which
   * cannot see a colour. Both are kept in one place so a click and a quick pick cannot
   * disagree about what is selected.
   *
   * A free or paid key has no list of its own: its set is the catalog's own tier, resolved now
   * and again on every request. Painting those pills from `selected` would show an empty list
   * for a key that may use the whole tier, so the category decides the paint for those modes.
   */
  const paintPill = (id, pill, premier) => {
    const on = category === 'all'
      || (category === 'free' && !premier)
      || (category === 'paid' && premier)
      || (category === 'custom' && selected.has(id));
    pill.dataset.on = String(on);
    pill.setAttribute('aria-pressed', String(on));
  };
  const paintAll = () => {
    for (const [id, pill] of pills) {
      const model = catalog.find((item) => item.id === id);
      paintPill(id, pill, model?.premier === true);
    }
  };
  const syncAccess = () => {
    const modes = [
      [freeButton, 'free'], [paidButton, 'paid'], [allButton, 'all'], [customButton, 'custom'],
    ];
    for (const [button, mode] of modes) {
      const on = category === mode;
      button.dataset.on = String(on);
      button.setAttribute('aria-pressed', String(on));
    }
    if (category === 'all') accessNote.textContent = t('form.categoryAll');
    else if (category === 'free') accessNote.textContent = t('form.categoryFree');
    else if (category === 'paid') accessNote.textContent = t('form.categoryPaid');
    else if (selected.size === 0) accessNote.textContent = t('form.categoryCustomNone');
    else accessNote.textContent = t('form.categoryCustom', { count: selected.size });
  };
  for (const model of catalog) {
    const pill = model.node.cloneNode(true);
    pill.title = t(model.premier ? 'models.pillPremium' : 'models.pillFree');
    paintPill(model.id, pill, model.premier);
    pill.addEventListener('click', () => {
      /*
       * Touching any pill means an explicit list. Coming from a tier starts from that tier's
       * models, so deselecting one does what the visitor sees; coming from "all" starts empty,
       * because picking one model is how a narrow key is made.
       */
      if (category !== 'custom') {
        const base = category === 'free' ? freeIds : category === 'paid' ? paidIds : [];
        category = 'custom';
        selected.clear();
        for (const id of base) selected.add(id);
      }
      if (selected.has(model.id)) selected.delete(model.id);
      else selected.add(model.id);
      paintAll();
      syncAccess();
    });
    pills.set(model.id, pill);
    modelList.appendChild(pill);
  }
  if (catalog.length === 0) {
    const hint = document.createElement('span');
    hint.className = 'tiny muted';
    hint.textContent = t('models.unavailable');
    modelList.appendChild(hint);
  }

  const quickPicks = document.createElement('div');
  quickPicks.className = 'row';
  quickPicks.style.gap = '6px';
  const quick = (key, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn--secondary btn--sm';
    button.textContent = t(key);
    button.addEventListener('click', onClick);
    return button;
  };
  const freeButton = quick('form.selectFree', () => {
    category = 'free';
    paintAll();
    syncAccess();
  });
  // The mirror of "select free": an explicitly billed key, for a caller that is meant to use
  // the Premium models and should not silently fall back to a free one.
  const paidButton = quick('form.selectPaid', () => {
    category = 'paid';
    paintAll();
    syncAccess();
  });
  const allButton = quick('common.allModels', () => {
    category = 'all';
    paintAll();
    syncAccess();
  });
  allButton.title = t('form.unrestricted');
  /*
   * "Selected models" is the explicit list, and it starts empty. That is the old "clear": a key
   * with no models selected, which is a real choice and not the same as an unrestricted key.
   */
  const customButton = quick('form.selectCustom', () => {
    category = 'custom';
    selected.clear();
    paintAll();
    syncAccess();
  });
  quickPicks.append(freeButton, paidButton, allButton, customButton);

  const accessNote = document.createElement('div');
  accessNote.className = 'tiny muted';
  syncAccess();

const modelsField = field(t('form.modelAccess'), modelList);

// --- Conditional visibility --------------------------------------------
  // Fields that cannot apply are removed from the form rather than disabled,
  // so the dialog only shows decisions that actually matter.
  const expiryNote = document.createElement('div');
  expiryNote.className = 'note note--warning';
  expiryNote.textContent = t('form.expiryPassed');
  expiryNote.hidden = true;

  /*
   * An expired key is kept, not deleted: the list still shows when it ended, the row can be
   * extended, and the request path refuses it with `key_expired` until then. The note makes
   * that state visible in the editor instead of leaving a past date to look like a typo.
   */
  const syncExpiry = () => {
    const value = expiryAt();
    expiryNote.hidden = value === null || !Number.isFinite(value) || value > Date.now();
  };

  const syncVisibility = () => {
    const limited = window_.value !== 'unlimited';
    tokensField.hidden = !limited;
    requestsField.hidden = !limited;
    expiryField.hidden = expiryMode.value !== 'date';
    syncExpiry();
  };
  window_.addEventListener('change', syncVisibility);
  expiryMode.addEventListener('change', syncVisibility);
  expiryDate.addEventListener('change', syncExpiry);
  syncVisibility();

  const error = document.createElement('div');
  error.className = 'note note--error';
  error.hidden = true;

  const submit = document.createElement('button');
  submit.className = 'btn btn--primary';
  submit.textContent = existing ? 'Save changes' : t('keys.create');
  const cancel = document.createElement('button');
  cancel.className = 'btn btn--secondary';
  cancel.textContent = t('common.cancel');
  cancel.addEventListener('click', closeModal);

  const actions = document.createElement('div');
  actions.className = 'row';
  actions.style.justifyContent = 'flex-end';
  actions.append(cancel, submit);

  form.append(
    field(t('form.name'), name, t('form.nameHint')),
    field(t('form.limitWindow'), window_, t('form.limitWindowHint')),
    tokensField,
    requestsField,
    field(t('form.expires'), expiryMode),
    expiryField,
    expiryNote,
    quickPicks,
    accessNote,
    modelsField,
    error,
    actions,
  );

  openModal(existing ? t('keys.editTitle') : t('keys.createTitle'), form);

  submit.addEventListener('click', async () => {
    error.hidden = true;
    const limited = window_.value !== 'unlimited';
    const body = {
      name: name.value.trim(),
      limitWindow: window_.value,
      limitTokens: !limited || limitTokens.value === '' ? null : Number(limitTokens.value),
      limitRequests: !limited || limitRequests.value === '' ? null : Number(limitRequests.value),
      expiresAt: expiryAt(),
      // "All models" means unrestricted (future models included); anything
      // else is an explicit list, and an empty list allows nothing.
      modelCategory: category,
      modelsRestricted: category !== 'all',
      allowedModels: category === 'custom' ? [...selected] : [],
    };
    if (body.name === '') {
      error.textContent = t('keys.nameRequired');
      error.hidden = false;
      return;
    }
    submit.disabled = true;
    try {
      if (existing) {
        await api(`/keys/${existing.id}`, { method: 'PATCH', body });
        closeModal();
        toast(t('keys.updated'));
        onDone();
      } else {
        const created = await api('/keys', { method: 'POST', body });
        showCreatedKey(created.plaintext, created.key.name, onDone);
      }
    } catch (caught) {
      error.textContent = String(caught.message ?? caught);
      error.hidden = false;
      submit.disabled = false;
    }
  });
}

/** One-time reveal of a freshly created key. */
function showCreatedKey(plaintext, name, onDone) {
  const wrap = document.createElement('div');
  wrap.className = 'stack';

  const note = document.createElement('div');
  note.className = 'note note--warning';
  note.textContent = t('keys.copyNow');

  const done = document.createElement('button');
  done.className = 'btn btn--primary';
  done.textContent = t('common.done');
  done.addEventListener('click', closeModal);

  const actions = document.createElement('div');
  actions.className = 'row';
  actions.style.justifyContent = 'flex-end';
  actions.appendChild(done);

  wrap.append(note, snippet(plaintext), actions);
  /*
   * The key exists by the time this is drawn, so every way out of this dialog has to end the
   * same way - Escape, the backdrop, the close button and "Done" all mean the key has been
   * seen. Only "Done" used to say so, and closing the reveal with Escape left the list without
   * the key that had just been created, until the page was reloaded.
   *
   * The work is in the close callback rather than in the button, because the button is not the
   * only exit: it is the exit the author remembered.
   */
  openModal(t('keys.createdTitle', { name }), wrap, () => {
    toast(t('keys.createdTitle', { name }));
    onDone();
  });
}

/* ------------------------------------------------------------------ router */

function currentRoute() {
  const hash = location.hash.replace(/^#\/?/, '');
  return hash === '' ? 'home' : hash.split('/')[0];
}

/**
 * Repaint for the current route.
 *
 * The account is re-read on every navigation: it is user-initiated, cheap, and
 * keeps the top-bar control honest when the session changed elsewhere (another
 * tab, an expired key, a `/logout` typed into the address bar).
 */
async function render({ refreshAccount = true } = {}) {
  if (refreshAccount) await loadAccount();

  /*
   * A page the server drew is already on screen.
   *
   * The Models page is a document, not a route this client paints: the server sends its
   * markup with the shell. With no hash the client has nothing to add - repainting here would
   * replace the catalog with the overview - so it only settles the top bar and the active
   * link. Choosing any hash route from there navigates for real.
   */
  const serverPage = document.body?.dataset?.page;
  if (serverPage !== undefined && location.hash === '') {
    for (const link of document.querySelectorAll('.nav__link')) {
      link.classList.toggle('is-active', link.dataset.route === serverPage);
    }
    return;
  }

  const route = currentRoute();
  /*
   * `#/models` was the old address of a client-rendered catalog. It is a page now, and a
   * bookmark from before this change should land on it rather than on the overview - the
   * hash route has no handler left, so it is forwarded instead of silently ignored.
   */
  if (route === 'models') {
    location.replace('/models');
    return;
  }
  for (const link of document.querySelectorAll('.nav__link')) {
    link.classList.toggle('is-active', link.dataset.route === route);
  }
  const handler = routes[route] ?? renderHome;
  try {
    await handler();
  } catch (error) {
    view.innerHTML = `<div class="note note--error">${esc(error.message ?? error)}</div>`;
  }
}

window.addEventListener('hashchange', () => { void render(); });

// A page restored from the back/forward cache can carry a stale account state.
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  // A restored page resumes with whatever timer state it had, so the poll is re-settled here
  // rather than trusted to have survived the cache.
  syncAccountPoll();
  void render();
});

/*
 * The balance is re-read on a timer, but only while somebody could be reading it.
 *
 * It used to tick unconditionally, so a dashboard left open in a background tab asked for
 * the account every minute for as long as the browser stayed open - for a number nobody was
 * looking at, and once more per additional tab. Nothing about that read is worth doing off
 * screen: the tab that is on screen is the only one showing the result. So the timer is
 * stopped when the tab goes to the background and started again when it returns, and coming
 * back reads the account straight away instead of waiting out the rest of the interval.
 */
const ACCOUNT_POLL_MS = 60_000;

/** The running timer, or null when the poll is stopped. */
let accountPoll = null;

/**
 * Whether this tab is on screen.
 *
 * `visibilityState` is `hidden` for a background tab, a minimised window and a locked screen,
 * which is what "left open somewhere" means. Anything else counts as on screen, so a browser
 * that does not report it keeps polling rather than showing a balance that never moves.
 *
 * @returns {boolean}
 */
function isOnScreen() {
  return document.visibilityState !== 'hidden';
}

/** Start the poll, or stop it, so that it runs exactly when the tab is on screen. */
function syncAccountPoll() {
  if (isOnScreen()) {
    if (accountPoll === null) {
      accountPoll = setInterval(() => { void loadAccount(); }, ACCOUNT_POLL_MS);
    }
  } else if (accountPoll !== null) {
    clearInterval(accountPoll);
    accountPoll = null;
  }
}

// Coming back to the tab is the moment to re-check: the session may have ended while it was
// away, and the balance has had time to move.
document.addEventListener('visibilitychange', () => {
  syncAccountPoll();
  if (isOnScreen()) void loadAccount();
});

/* Kick off: language, account and catalog in parallel, then the first view. */
(async () => {
  // The language comes first: everything rendered below is a translated string, and a
  // view painted in the wrong language and then repainted is worse than a short wait.
  await loadLocale(detectLocale());
  // Pin the language for the server, which draws the Models page in it.
  rememberLocale(state.locale);
  applyStaticText();
  renderLocaleButton();
  // The currency is a display choice, so it is settled before anything shows an amount.
  loadStoredCurrency();
  renderCurrencyButton();
  // The catalog is part of this document, so there is nothing to fetch for it.
  readCatalog();
  await Promise.all([loadAccount(), loadRates()]);
  // DeepAI's callback redirects here with ?logged-in=1; confirm it once.
  if (new URLSearchParams(location.search).has('logged-in')) {
    if (state.account?.signedIn === true) toast(t('signin.loggedInToast'));
    history.replaceState(null, '', `${location.pathname}${location.hash}`);
  }
  await render({ refreshAccount: false });
  // Keep the balance fresh, for as long as this tab is the one being looked at.
  syncAccountPoll();
  // Every document load gets the notice; dismissing it is deliberately not remembered.
  showProjectNotice();
})();
