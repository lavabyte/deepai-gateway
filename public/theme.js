(function () {
  var THEME_KEY = 'deepai-gateway-theme';
  var colorSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

  function readStoredTheme() {
    try { return localStorage.getItem(THEME_KEY); } catch (error) { return null; }
  }

  function resolveTheme() {
    var value = readStoredTheme();
    if (value === 'light' || value === 'dark') return value;
    return colorSchemeQuery.matches ? 'dark' : 'light';
  }

  function updateFavicon(theme) {
    var favicon = document.getElementById('favicon');
    if (favicon !== null) favicon.href = theme === 'dark' ? '/icon-32.png' : '/icon-black-32.png';
  }

  function applyTheme(theme, remember) {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
    updateFavicon(theme);
    if (remember === true) {
      try { localStorage.setItem(THEME_KEY, theme); } catch (error) {}
    }
    window.dispatchEvent(new CustomEvent('gateway-theme', { detail: theme }));
  }

  function toggleTheme() {
    applyTheme(resolveTheme() === 'dark' ? 'light' : 'dark', true);
  }

  applyTheme(resolveTheme(), false);
  colorSchemeQuery.addEventListener('change', function () {
    var storedTheme = readStoredTheme();
    if (storedTheme !== 'light' && storedTheme !== 'dark') applyTheme(resolveTheme(), false);
  });

  function bindThemeToggle() {
    var toggleButton = document.getElementById('theme-toggle');
    if (toggleButton !== null) toggleButton.addEventListener('click', toggleTheme);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindThemeToggle);
  else bindThemeToggle();

  window.gatewayTheme = { current: current, apply: apply, toggle: toggle };
})();
