const LOCALES = ['en', 'pl', 'de', 'es', 'hi'];
const COOKIE_NAME = 'dg_locale';

export function dashboardLocale(cookie, acceptLanguage) {
  const cookiePattern = new RegExp('(?:^|;\\s*)' + COOKIE_NAME + '=([a-z]{2})(?:;|$)');
  const match = cookiePattern.exec(String(cookie ?? ''));
  if (match !== null && LOCALES.includes(match[1])) return match[1];
  const header = String(acceptLanguage ?? '').toLowerCase();
  for (const part of header.split(',')) {
    const code = part.trim().split(';')[0].split('-')[0];
    if (LOCALES.includes(code)) return code;
  }
  return 'en';
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export function interpolate(template, params = {}) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (params[key] === undefined ? match : String(params[key])));
}

export function translator(messages, fallback) {
  return (key, params) => interpolate(messages[key] ?? fallback[key] ?? key, params);
}

export function renderShell(input) {
  const locale = LOCALES.includes(input.locale) ? input.locale : 'en';
  const signedIn = input.session?.signedIn === true;
  const account = signedIn ? input.session.user.email : input.text('common.signedOut');
  const badgeClass = signedIn ? 'badge badge--green' : 'badge badge--gray';
  const authButton = signedIn
    ? '<button class="btn btn--sm btn--signout" id="auth-button">' + escapeHtml(input.text('common.logOut')) + '</button>'
    : '<button class="btn btn--sm btn--signout" id="auth-button" hidden>' + escapeHtml(input.text('common.logOut')) + '</button>';
  const bootstrap = JSON.stringify(input.bootstrap ?? {}).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const pills = (input.pills ?? []).map((model) => '<button class="pill" type="button" data-model="' + escapeHtml(model.id) + '" aria-pressed="false">' + escapeHtml(model.name) + '</button>').join('');
  const page = input.page ?? 'dashboard';
  return input.template
    .replace(/<html lang="[^"]*"/, '<html lang="' + locale + '"')
    .replace(/<title>[\s\S]*?<\/title>/, '<title>' + escapeHtml(input.title ?? 'DeepAI Gateway') + '</title>')
    .replace(/<body[^>]*>/, '<body data-page="' + escapeHtml(page) + '">')
    .replace(/<span class="badge [^"]*" id="account-badge">/, '<span class="' + badgeClass + '" id="account-badge">')
    .replace(/<span id="account-badge-text"[^>]*>[\s\S]*?<\/span>/, '<span id="account-badge-text">' + escapeHtml(account) + '</span>')
    .replace(/<button class="btn btn--sm btn--signout" id="auth-button"[^>]*>[\s\S]*?<\/button>/, authButton)
    .replace(/<main class="page" id="view" aria-live="polite">[\s\S]*?<\/main>/, '<main class="page" id="view" aria-live="polite">' + (input.view ?? '') + '</main>')
    .replace(/<template id="model-pills">[\s\S]*?<\/template>/, '<template id="model-pills">' + pills + '</template>')
    .replace(/<script id="dashboard-bootstrap" type="application\/json">[\s\S]*?<\/script>/, '<script id="dashboard-bootstrap" type="application/json">' + bootstrap + '</script>');
}
