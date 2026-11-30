import { escapeHtml, interpolate } from './shell.js';

export function isFreeModel(model) {
  return model.premier === false || model.tier === 'free';
}

export function modelPrice(model) {
  const raw = model.theosPerRequest;
  if (raw === null || raw === undefined || raw === '') return null;
  const price = Number(raw);
  return Number.isFinite(price) ? price : null;
}

export function orderedModels(models) {
  return [...models].sort((left, right) => {
    const leftFree = isFreeModel(left);
    const rightFree = isFreeModel(right);
    if (leftFree !== rightFree) return leftFree ? -1 : 1;
    if (leftFree) return String(left.display_name ?? left.name).localeCompare(String(right.display_name ?? right.name));
    const leftPrice = modelPrice(left);
    const rightPrice = modelPrice(right);
    if (leftPrice === null && rightPrice !== null) return 1;
    if (leftPrice !== null && rightPrice === null) return -1;
    if (leftPrice !== null && rightPrice !== null && leftPrice !== rightPrice) return leftPrice - rightPrice;
    return String(left.display_name ?? left.name).localeCompare(String(right.display_name ?? right.name));
  });
}

function formatCompactNumber(value, locale) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '—';
  if (number >= 1_000_000) return (number / 1_000_000).toLocaleString(locale, { maximumFractionDigits: 1 }) + 'M';
  if (number >= 1_000) return (number / 1_000).toLocaleString(locale, { maximumFractionDigits: 0 }) + 'k';
  return number.toLocaleString(locale);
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
  return '<div class="card"><div class="eyebrow">' + escapeHtml(eyebrow) + '</div>'
    + '<div class="metric__value">' + escapeHtml(value) + '</div>'
    + '<div class="metric__label">' + escapeHtml(label) + '</div></div>';
}

function tierOf(model) {
  if (model.premier === true || model.tier === 'premier') return 'premier';
  if (model.premier === false || model.tier === 'free') return 'free';
  return 'unknown';
}

function renderModelRow(model, text, usage, signedIn, locale) {
  const tier = tierOf(model);
  const tierLabel = tier === 'premier' ? text('models.premier') : tier === 'free' ? text('models.free') : text('models.unknown');
  const badge = tier === 'premier' ? 'badge--violet' : tier === 'free' ? 'badge--green' : 'badge--gray';
  const free = tier === 'free';
  const price = modelPrice(model);
  const rate = free || price === 0
    ? text('common.unmetered')
    : typeof model.rateLabel === 'string' && model.rateLabel !== ''
      ? model.rateLabel
      : '—';
  const input = Array.isArray(model.inputModalities) && model.inputModalities.includes('image')
    ? text('models.inputTextImage')
    : text('models.inputText');
  const reasoning = model.reasoning === true ? text('common.yes') : text('common.no');
  const used = usage?.[model.id];
  return '<tr>'
    + '<td><div class="model-row"><div>'
    + '<div class="model-row__name">' + escapeHtml(model.display_name ?? model.name) + '</div>'
    + '<div class="tiny muted mono">' + escapeHtml(model.id) + '</div>'
    + (model.description ? '<div class="tiny muted mt-2">' + escapeHtml(model.description) + '</div>' : '')
    + '</div></div></td>'
    + '<td><span class="badge ' + badge + '">' + escapeHtml(tierLabel) + '</span></td>'
    + '<td class="num tiny muted">' + escapeHtml(formatCompactNumber(model.context_window, locale)) + '</td>'
    + '<td class="num tiny muted">' + escapeHtml(formatCompactNumber(model.maxTokens, locale)) + '</td>'
    + '<td class="hide-sm tiny muted">' + escapeHtml(reasoning) + '</td>'
    + '<td class="hide-sm tiny muted">' + escapeHtml(input) + '</td>'
    + '<td class="num tiny muted">' + escapeHtml(rate) + '</td>'
    + (signedIn ? '<td class="num tiny muted">' + escapeHtml(formatCompactNumber(used, locale)) + '</td>' : '')
    + '</tr>';
}

export function renderModelsView(input) {
  const text = input.text;
  const locale = input.locale ?? 'en';
  const models = orderedModels(Array.isArray(input.models) ? input.models : []);
  const free = models.filter((model) => tierOf(model) === 'free').length;
  const premier = models.filter((model) => tierOf(model) === 'premier').length;
  const signedIn = input.signedIn === true;
  const head = '<div class="page__head"><h1 class="page__title">' + escapeHtml(text('models.title')) + '</h1>'
    + '<p class="page__sub">' + escapeHtml(text('models.subtitle')) + '</p></div>';
  if (input.error) {
    return head + '<div class="note note--error"><div>' + escapeHtml(text('models.error')) + '</div>'
      + '<div class="tiny muted mono mt-2">' + escapeHtml(input.error) + '</div></div>';
  }
  const metrics = '<div class="grid grid--3">'
    + renderMetric(text('models.catalog'), text('models.available'), String(models.length))
    + renderMetric(text('models.free'), text('models.unmetered'), String(free))
    + renderMetric(text('models.premier'), text('models.billed'), String(premier))
    + '</div>';
  const table = models.length === 0
    ? '<div class="card empty mt-3">' + escapeHtml(text('models.empty')) + '</div>'
    : '<div class="card card--flush mt-3"><div class="table-wrap"><table class="table"><thead><tr>'
      + '<th>' + escapeHtml(text('overview.tableModel')) + '</th>'
      + '<th>' + escapeHtml(text('models.tableTier')) + '</th>'
      + '<th class="num">' + escapeHtml(text('models.context')) + '</th>'
      + '<th class="num">' + escapeHtml(text('models.maxOutput')) + '</th>'
      + '<th class="hide-sm">' + escapeHtml(text('models.reasoning')) + '</th>'
      + '<th class="hide-sm">' + escapeHtml(text('models.input')) + '</th>'
      + '<th class="num">' + escapeHtml(text('models.rate')) + '</th>'
      + (signedIn ? '<th class="num">' + escapeHtml(text('models.used')) + '</th>' : '')
      + '</tr></thead><tbody>'
      + models.map((model) => renderModelRow(model, text, input.usage ?? {}, signedIn, locale)).join('')
      + '</tbody></table></div></div>';
  const footer = '<div class="tiny muted mt-3">'
    + escapeHtml(interpolate(text('models.fetched'), { when: formatTimestamp(input.fetchedAt, locale) }))
    + ' · DeepAI Gateway ' + escapeHtml(input.version ?? '') + '</div>';
  return head + metrics + table + footer;
}
