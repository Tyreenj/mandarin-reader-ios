// Server address + session token storage, light/dark theme, route guard, and a fetch() shim that
// sends every "/api/..." call to the user's Docker server with a Bearer token (through the
// offline layer in offline.js). Loaded synchronously in <head> of every page, before anything else.
(function () {
  const K_SERVER = 'mr_server_url';
  const K_TOKEN = 'mr_token';
  const K_USER = 'mr_username';

  const cap = () => (window.Capacitor && window.Capacitor.Plugins) || {};
  const prefs = () => cap().Preferences;

  // localStorage is read synchronously (fast, simple). Values are mirrored into native
  // Preferences so they survive if iOS ever purges web storage; we restore them on startup.
  function get(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function set(k, v) {
    try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) {}
    const p = prefs();
    if (p) { v ? p.set({ key: k, value: v }) : p.remove({ key: k }); }
  }

  // Text from books, imports and the AI is untrusted: escape it before putting it in HTML.
  window.esc = (s) => String(s == null ? '' : s)
    .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const Config = {
    get server() { return get(K_SERVER); },
    set server(v) { set(K_SERVER, v); },
    get token() { return get(K_TOKEN); },
    set token(v) { set(K_TOKEN, v); },
    get username() { return get(K_USER); },
    set username(v) { set(K_USER, v); },

    normalizeUrl(raw) {
      let u = (raw || '').trim();
      if (!u) return '';
      if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
      return u.replace(/\/+$/, '');
    },

    // Redirect to the right screen. isPublic = login/register pages.
    guard(isPublic) {
      if (!Config.server) { location.replace('server.html'); return; }
      if (!isPublic && !Config.token) { location.replace('login.html'); }
    },

    logout() {
      Config.token = '';
      Config.username = '';
      Theme.setCustom(null);
      location.replace('login.html');
    },

    banner(msg) {
      let el = document.getElementById('mr-net-banner');
      if (!el) {
        el = document.createElement('div');
        el.id = 'mr-net-banner';
        (document.body || document.documentElement).appendChild(el);
      }
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('show'), 5000);
    },
  };
  window.Config = Config;

  // The Chinese serif font, loaded without holding up the page (iPads have Songti built in anyway).
  const font = document.createElement('link');
  font.rel = 'stylesheet';
  font.media = 'print';
  font.onload = () => { font.media = 'all'; };
  font.href = 'https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;600;700&display=swap';
  document.head.appendChild(font);

  // ---------- appearance (light / dark / follow the system) ----------
  // The choice is per device. Custom colours come from the account settings: in dark mode only the
  // accent colours are used (lightened), because custom backgrounds are designed for light mode.
  const darkQuery = window.matchMedia ? matchMedia('(prefers-color-scheme: dark)') : null;
  const SURFACES = ['paper', 'paper_raised', 'ink'];
  const ACCENTS = ['seal', 'jade', 'amber'];
  const lighten = (hex, amount) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    const mix = (c) => Math.round(c + (255 - c) * amount);
    return '#' + [n >> 16, (n >> 8) & 255, n & 255].map((c) => mix(c).toString(16).padStart(2, '0')).join('');
  };
  const Theme = {
    get mode() { return get('mr_appearance') || 'system'; },
    set mode(v) { set('mr_appearance', v); Theme.apply(); },
    get dark() { return Theme.mode === 'dark' || (Theme.mode === 'system' && !!darkQuery && darkQuery.matches); },
    custom() { try { return JSON.parse(get('mr_theme') || 'null'); } catch (e) { return null; } },
    setCustom(theme) {
      try { theme ? localStorage.setItem('mr_theme', JSON.stringify(theme)) : localStorage.removeItem('mr_theme'); } catch (e) {}
      Theme.apply();
    },
    apply() {
      const root = document.documentElement;
      const dark = Theme.dark;
      const custom = Theme.custom() || {};
      root.dataset.theme = dark ? 'dark' : 'light';
      // Takes effect before any stylesheet has loaded, so a new page never flashes the other theme.
      root.style.colorScheme = dark ? 'dark' : 'light';
      root.style.backgroundColor = dark ? '#111214' : (custom.paper || '#F2F0E6');
      SURFACES.concat(ACCENTS).forEach((key) => {
        const prop = '--' + key.replace('_', '-');
        const value = custom[key];
        if (!value || (dark && SURFACES.includes(key))) root.style.removeProperty(prop);
        else root.style.setProperty(prop, dark ? lighten(value, 0.14) : value);
      });
      const bar = cap().StatusBar;
      if (bar) bar.setStyle({ style: dark ? 'DARK' : 'LIGHT' }).catch(() => {});
      window.dispatchEvent(new Event('themechange'));
    },
  };
  window.Theme = Theme;
  Theme.apply();
  if (darkQuery && darkQuery.addEventListener) darkQuery.addEventListener('change', () => Theme.apply());
  // A page brought back by the Back button, or open in another tab, must pick up a newer choice.
  window.addEventListener('pageshow', () => Theme.apply());
  window.addEventListener('storage', (e) => { if (!e.key || e.key === 'mr_appearance' || e.key === 'mr_theme') Theme.apply(); });

  // Browser preview (served by the server itself at /preview/): default to that server,
  // so there's nothing to type. The installed app never runs under this path.
  if (!Config.server && location.pathname.startsWith('/preview/')) Config.server = location.origin;

  if (prefs() && !get('mr_appearance')) {
    prefs().get({ key: 'mr_appearance' }).then((r) => {
      if (r && r.value) { try { localStorage.setItem('mr_appearance', r.value); } catch (e) {} Theme.apply(); }
    }).catch(() => {});
  }

  // Restore from native Preferences if web storage was wiped.
  if (!Config.server && prefs()) {
    Promise.all([K_SERVER, K_TOKEN, K_USER].map((k) => prefs().get({ key: k })))
      .then(([s, t, u]) => {
        if (s && s.value) {
          try {
            localStorage.setItem(K_SERVER, s.value);
            if (t && t.value) localStorage.setItem(K_TOKEN, t.value);
            if (u && u.value) localStorage.setItem(K_USER, u.value);
          } catch (e) {}
          location.reload();
        }
      }).catch(() => {});
  }

  // ---------- fetch shim ----------
  const nativeFetch = window.fetch.bind(window);

  // One authenticated request to the server. Rejects if the server can't be reached.
  async function send(path, init, timeoutMs) {
    init = Object.assign({}, init);
    const headers = new Headers(init.headers || {});
    if (Config.token) headers.set('Authorization', 'Bearer ' + Config.token);
    init.headers = headers;
    init.credentials = 'omit';
    let timer;
    if (timeoutMs && window.AbortController) {
      const ctrl = new AbortController();
      init.signal = ctrl.signal;
      timer = setTimeout(() => ctrl.abort(), timeoutMs);
    }
    let res;
    try { res = await nativeFetch(Config.server + path, init); }
    finally { clearTimeout(timer); }
    // Expired/invalid session -> back to login (but not for the login/register calls themselves).
    if (res.status === 401 && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/register')) {
      Config.token = '';
      location.replace('login.html');
      return new Promise(() => {});
    }
    return res;
  }

  window.fetch = function (input, init) {
    if (typeof input !== 'string' || !input.startsWith('/api/')) return nativeFetch(input, init);
    if (!Config.server) { location.replace('server.html'); return new Promise(() => {}); }
    return window.Offline ? window.Offline.request(input, init || {}, send) : send(input, init || {});
  };
  window.apiSend = send;
})();
