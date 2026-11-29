export const MODELS_LOCALE_COOKIE = 'dg_locale';

const TEXTS = {
  en: {
    title: 'Models',
    subtitle: 'Every model the upstream currently offers to this gateway. Availability follows your DeepAI account.',
    catalog: 'Models',
    available: 'Available now',
    free: 'Free',
    premier: 'Premier',
    unknown: 'Unknown',
    model: 'Model',
    tier: 'Tier',
    context: 'Context',
    maxOutput: 'Max output',
    reasoning: 'Reasoning',
    input: 'Input',
    rate: 'Rate',
    empty: 'The catalogue is empty right now. Reload in a moment.',
    error: 'The catalogue could not be loaded. The API still works if the upstream recovers; try again shortly.',
    dashboard: 'Dashboard',
    apiKeys: 'API Keys',
    toggleTheme: 'Toggle theme',
    updated: 'Catalogue updated {when}',
    version: 'Version {version}',
    unmetered: 'Unmetered',
    text: 'Text',
    textImage: 'Text, image',
    dash: '—',
  },
  pl: {
    title: 'Modele',
    subtitle: 'Wszystkie modele, które upstream obecnie oferuje temu gatewayowi. Dostępność zależy od Twojego konta DeepAI.',
    catalog: 'Modele',
    available: 'Dostępne teraz',
    free: 'Darmowe',
    premier: 'Premier',
    unknown: 'Nieznany',
    model: 'Model',
    tier: 'Poziom',
    context: 'Kontekst',
    maxOutput: 'Maks. wyjście',
    reasoning: 'Rozumowanie',
    input: 'Wejście',
    rate: 'Stawka',
    empty: 'Katalog jest teraz pusty. Odśwież za chwilę.',
    error: 'Nie udało się wczytać katalogu. API nadal działa, jeśli upstream wróci; spróbuj później.',
    dashboard: 'Panel',
    apiKeys: 'Klucze API',
    toggleTheme: 'Zmień motyw',
    updated: 'Katalog zaktualizowany {when}',
    version: 'Wersja {version}',
    unmetered: 'Bez opłat',
    text: 'Tekst',
    textImage: 'Tekst, obraz',
    dash: '—',
  },
};

export function modelsLocale(cookie, acceptLanguage) {
  const match = /(?:^|;\s*)dg_locale=(en|pl)(?:;|$)/.exec(cookie ?? '');
  if (match !== null) return match[1];
  const header = String(acceptLanguage ?? '').toLowerCase();
  if (header.split(',').some((part) => part.trim().split(';')[0].startsWith('pl'))) return 'pl';
  return 'en';
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function formatTemplate(template, params) {
  return template.replace(/\{(\w+)\}/g, (match, key) => (params[key] === undefined ? match : String(params[key])));
}

function formatCompactNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '—';
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(number >= 10_000_000 ? 0 : 1)}M`;
  if (number >= 1_000) return `${(number / 1_000).toFixed(number >= 10_000 ? 0 : 1)}k`;
  return String(number);
}

function formatTimestamp(value, locale) {
  if (!value) return '—';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
  } catch {
    return new Date(value).toISOString();
  }
}

function renderMetric(eyebrow, label, value) {
  return `<div class="card"><div class="eyebrow">${escapeHtml(eyebrow)}</div>`
    + `<div class="metric__value">${escapeHtml(value)}</div>`
    + `<div class="metric__label">${escapeHtml(label)}</div></div>`;
}

function renderModelRow(model, text) {
  const premier = model.tier === 'premier';
  const free = model.tier === 'free';
  const tier = premier ? text.premier : free ? text.free : text.unknown;
  const badge = premier ? 'badge--violet' : free ? 'badge--green' : 'badge--gray';
  const reasoning = model.reasoning === true ? 'none, low, medium, high' : text.dash;
  const input = Array.isArray(model.inputModalities) && model.inputModalities.includes('image') ? text.textImage : text.text;
  const rate = typeof model.rateLabel === 'string' && model.rateLabel !== '' ? model.rateLabel : text.dash;
  return '<tr>'
    + '<td><div class="model-row"><div>'
    + `<div class="model-row__name">${escapeHtml(model.name)}</div>`
    + `<div class="tiny muted mono">${escapeHtml(model.id)}</div>`
    + (model.description ? `<div class="tiny muted mt-2">${escapeHtml(model.description)}</div>` : '')
    + '</div></div></td>'
    + `<td><span class="badge ${badge}">${escapeHtml(tier)}</span></td>`
    + `<td class="num tiny muted">${escapeHtml(formatCompactNumber(model.context_window))}</td>`
    + `<td class="num tiny muted">${escapeHtml(formatCompactNumber(model.maxTokens))}</td>`
    + `<td class="tiny muted">${escapeHtml(reasoning)}</td>`
    + `<td class="tiny muted">${escapeHtml(input)}</td>`
    + `<td class="num tiny muted">${escapeHtml(rate)}</td>`
    + '</tr>';
}

export function renderModelsPage(input) {
  const locale = input.locale === 'pl' ? 'pl' : 'en';
  const text = TEXTS[locale];
  const models = Array.isArray(input.models) ? input.models : [];
  const free = models.filter((model) => model.tier === 'free').length;
  const premier = models.filter((model) => model.tier === 'premier').length;
  const body = input.error
    ? `<div class="page__head"><h1 class="page__title">${escapeHtml(text.title)}</h1>`
      + `<p class="page__sub">${escapeHtml(text.subtitle)}</p></div>`
      + `<div class="note note--error"><div>${escapeHtml(text.error)}</div>`
      + `<div class="tiny muted mono mt-2">${escapeHtml(input.error)}</div></div>`
    : `<div class="page__head"><h1 class="page__title">${escapeHtml(text.title)}</h1>`
      + `<p class="page__sub">${escapeHtml(text.subtitle)}</p></div>`
      + `<div class="grid grid--3">${renderMetric(text.catalog, text.available, String(models.length))}`
      + `${renderMetric(text.free, text.free, String(free))}${renderMetric(text.premier, text.premier, String(premier))}</div>`
      + (models.length === 0
        ? `<div class="card empty">${escapeHtml(text.empty)}</div>`
        : `<div class="card card--flush"><div class="table-wrap"><table class="table"><thead><tr>`
          + `<th>${escapeHtml(text.model)}</th><th>${escapeHtml(text.tier)}</th>`
          + `<th class="num">${escapeHtml(text.context)}</th><th class="num">${escapeHtml(text.maxOutput)}</th>`
          + `<th class="hide-sm">${escapeHtml(text.reasoning)}</th><th class="hide-sm">${escapeHtml(text.input)}</th>`
          + `<th class="num">${escapeHtml(text.rate)}</th></tr></thead><tbody>`
          + models.map((model) => renderModelRow(model, text)).join('')
          + '</tbody></table></div></div>');

  const footer = input.error
    ? ''
    : `<div class="tiny muted mt-3">${escapeHtml(formatTemplate(text.updated, { when: formatTimestamp(input.fetchedAt, locale) }))}`
      + ` · ${escapeHtml(formatTemplate(text.version, { version: input.version ?? '' }))}</div>`;

  return `<!DOCTYPE html>
<html lang="${locale}" data-theme="light">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(text.title)} · DeepAI Gateway</title>
<meta name="description" content="${escapeHtml(text.subtitle)}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/app.css">
<link rel="icon" type="image/png" sizes="32x32" href="/icon-black-32.png" id="favicon">
<link rel="apple-touch-icon" href="/icon-black.png">
<script src="/theme.js"></script>
</head>
<body>
<header class="topbar"><div class="topbar__inner">
<a class="brand" href="/#/">
<span class="brand__mark" aria-hidden="true">
<img class="brand__logo brand__logo--on-light" src="/icon-black.png" alt="" width="20" height="20">
<img class="brand__logo brand__logo--on-dark" src="/icon.png" alt="" width="20" height="20">
</span><span class="brand__name">DeepAI Gateway</span></a>
<nav class="nav"><a class="nav__link" href="/#/">${escapeHtml(text.dashboard)}</a>
<a class="nav__link" href="/#/keys">${escapeHtml(text.apiKeys)}</a>
<a class="nav__link is-active" href="/models">${escapeHtml(text.title)}</a></nav>
<div class="topbar__right"><button class="btn btn--ghost btn--icon" id="theme-toggle" aria-label="${escapeHtml(text.toggleTheme)}" title="${escapeHtml(text.toggleTheme)}">
<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4">
<path d="M8 1.5v1.6M8 12.9v1.6M14.5 8h-1.6M3.1 8H1.5M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1M12.6 12.6l-1.1-1.1M4.5 4.5 3.4 3.4"/>
<circle cx="8" cy="8" r="3.1"/></svg></button></div>
</div></header>
<main class="page">${body}${footer}</main>
</body>
</html>`;
}
