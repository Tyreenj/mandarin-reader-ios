// Shared behaviour for all pages: header, dialogs, speaker buttons, theme, keyboard shortcuts
// and local notifications.
document.addEventListener('DOMContentLoaded', () => {
  // Apply saved colour customisation
  fetch('/api/settings').then((r) => (r.ok ? r.json() : null)).then((data) => {
    if (data) Theme.setCustom(data.theme);
  }).catch(() => {});
});

// If something in the app itself breaks, say so on screen instead of silently doing nothing.
(function () {
  const report = (message) => {
    if (message && !/ResizeObserver|fetch|Load failed|abort|NetworkError/i.test(message) && window.UI) {
      UI.toast(`Something went wrong: ${String(message).slice(0, 160)}`);
    }
  };
  // Only our own files: errors from browser extensions are not the app's business.
  window.addEventListener('error', (e) => { if (String(e.filename || '').startsWith(location.origin)) report(e.message); });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    if (r && (r.name === 'TypeError' || r.name === 'ReferenceError') && String(r.stack || '').includes(location.origin)) report(r.message);
  });
})();

// ---------------- Small UI helpers ----------------
const UI = {
  toast(message) {
    let el = document.getElementById('mr-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'mr-toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    // A toast shown while a dialog is open must live inside it to be visible.
    (document.querySelector('dialog[open]') || document.body).appendChild(el);
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('show'), 3200);
  },

  // A panel over the page (bottom sheet on narrow screens). Returns {body, close, onClose}.
  sheet(title) {
    const dialog = document.createElement('dialog');
    dialog.className = 'sheet';
    dialog.innerHTML = `<div class="sheet-head"><h2></h2><button type="button" class="icon-btn" aria-label="Close">✕</button></div><div class="sheet-body"></div>`;
    dialog.querySelector('h2').textContent = title;
    document.body.appendChild(dialog);
    const handle = {
      el: dialog,
      body: dialog.querySelector('.sheet-body'),
      onClose: null,
      close: () => dialog.close(),
    };
    dialog.querySelector('.icon-btn').addEventListener('click', handle.close);
    // A tap on the backdrop closes it — but not a drag that merely ends there (e.g. on a slider).
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = e.target === dialog; });
    dialog.addEventListener('click', (e) => { if (e.target === dialog && pressedOutside) handle.close(); });
    dialog.addEventListener('close', () => {
      const toast = document.getElementById('mr-toast');
      if (toast && dialog.contains(toast)) document.body.appendChild(toast);
      dialog.remove();
      if (handle.onClose) handle.onClose();
    });
    dialog.showModal();
    return handle;
  },

  // Hands a file to the share sheet in the installed app (Files, iCloud Drive, AirDrop…); a browser
  // downloads it. Resolves false if the share sheet was closed without using it.
  async saveFile(text, name, type) {
    const plugins = (window.Capacitor && window.Capacitor.Plugins) || {};
    if (plugins.Filesystem && plugins.Share) {
      const { uri } = await plugins.Filesystem.writeFile({ path: name, data: text, directory: 'CACHE', encoding: 'utf8' });
      try { await plugins.Share.share({ title: name, files: [uri] }); }
      catch (e) { if (!/cancel/i.test(e.message || '')) throw e; return false; }
      return true;
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([text], { type }));
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    return true;
  },

  // Reads an error message from a failed response.
  async detail(res, fallback) {
    try { const data = await res.json(); return typeof data.detail === 'string' ? data.detail : fallback; }
    catch (e) { return fallback; }
  },
};
window.UI = UI;

// Any element with data-say="…" reads that text aloud when tapped (without triggering what's under it).
document.addEventListener('click', (e) => {
  const el = e.target.closest && e.target.closest('[data-say]');
  if (!el || !window.Speech) return;
  e.preventDefault();
  e.stopPropagation();
  Speech.say(el.dataset.say);
}, true);
window.sayButton = (text, label) =>
  `<button type="button" class="say-btn" data-say="${esc(text)}" aria-label="Read aloud"><i class="ic ic-speaker"></i>${label ? esc(label) : ''}</button>`;

// A generated book cover: a colour picked from the title, with the title running down it.
window.bookCover = (title) => {
  const chars = [...String(title || '')];
  const hue = [6, 158, 214, 28, 266, 338, 188][chars.reduce((sum, c) => sum + c.codePointAt(0), 0) % 7];
  const latin = !/[\u3400-\u9fff]/.test(title);
  return `<div class="cover${latin ? ' latin' : ''}" style="--hue:${hue}" aria-hidden="true"><span>${esc(chars.slice(0, latin ? 40 : 14).join(''))}</span></div>`;
};

// ---------------- Hardware-keyboard navigation (Magic Keyboard etc.) ----------------
// ⌘1–7 jump between sections, ⌘, opens Settings, "/" focuses catalogue search.
document.addEventListener('keydown', (e) => {
  const typing = e.target.matches && e.target.matches('input, textarea, select');
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
    const pages = { '1': 'catalogue', '2': 'words', '3': 'grammar', '4': 'chat', '5': 'stats', '6': 'write', '7': 'drills', ',': 'settings' };
    if (pages[e.key] && (document.querySelector('.sidebar') || document.body.classList.contains('reader-page'))) {
      e.preventDefault();
      location.href = pages[e.key] + '.html';
    }
    return;
  }
  if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const s = document.getElementById('searchInput');
    if (s) { e.preventDefault(); s.focus(); }
  }
});

// ---------------- Sideloaded installs ----------------
// An app installed from an .ipa stops opening when its signing runs out. AppDelegate.swift notes
// that date; it is shown on the home and settings screens, with a reminder the day before.
const Install = (() => {
  const NOTICE_ID = 1003;
  const DAY = 86400000;
  const plugin = (name) => (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins[name]) || null;

  // The date, or null (in a browser, or when installed some other way).
  async function expires() {
    const prefs = plugin('Preferences');
    if (!prefs) return null;
    try {
      const at = Date.parse((await prefs.get({ key: 'mr_signing_expires' })).value || '');
      return at ? new Date(at) : null;
    } catch (e) { return null; }
  }
  const when = (date) => `${date.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} at ${
    date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;

  async function remind() {
    const notifications = plugin('LocalNotifications');
    if (!notifications) return;
    try {
      await notifications.cancel({ notifications: [{ id: NOTICE_ID }] });
      const date = await expires();
      const at = date && new Date(date.getTime() - DAY);
      if (!at || at <= new Date() || (await notifications.checkPermissions()).display !== 'granted') return;
      await notifications.schedule({ notifications: [{
        id: NOTICE_ID, title: '读中文 stops opening tomorrow',
        body: 'Refresh it from your computer. Your progress stays.', schedule: { at, allowWhileIdle: true },
      }] });
    } catch (e) { console.error('[install] reminder failed', e); }
  }

  // Fills whichever of the two notices the screen has.
  async function show() {
    const banner = document.getElementById('installNotice'), section = document.getElementById('installSection');
    if (!banner && !section) return;
    const date = await expires();
    if (!date) return;
    if (banner && date - Date.now() < 2 * DAY) {
      banner.textContent = `This install stops opening on ${when(date)}. Refresh it with your sideloading tool; your progress stays.`;
      banner.classList.remove('hidden');
    }
    if (section) {
      document.getElementById('installWhen').textContent = when(date);
      section.classList.remove('hidden');
    }
  }
  show();

  return { expires, remind, show };
})();

// ---------------- Notifications ----------------
// Web Push doesn't exist inside a native iOS app shell, so reminders are scheduled as
// *local* notifications on the iPad. The server still stores the settings.
const Notify = (() => {
  const plugin = () => (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications) || null;
  const DAILY_ID = 1001;

  async function permission(request) {
    const p = plugin();
    if (!p) return 'unsupported';
    let st = await p.checkPermissions();
    if (st.display === 'prompt' && request) st = await p.requestPermissions();
    return st.display; // granted | denied | prompt
  }

  async function cancelAll() {
    const p = plugin();
    if (p) { try { await p.cancel({ notifications: [{ id: DAILY_ID }] }); } catch (e) {} }
  }

  async function scheduleDaily(time, body) {
    const p = plugin();
    if (!p) return false;
    const [hour, minute] = (time || '09:00').split(':').map(Number);
    await cancelAll();
    await p.schedule({
      notifications: [{
        id: DAILY_ID,
        title: '读中文 — Daily reminder',
        body,
        schedule: { on: { hour, minute }, allowWhileIdle: true },
      }],
    });
    return true;
  }

  // Re-sync from the server's saved settings (called on dashboard load, so the message
  // reflects how many words are currently due).
  async function sync() {
    Install.remind();
    try {
      if ((await permission(false)) !== 'granted') return;
      const s = await (await fetch('/api/push/settings')).json();
      if (!s.daily_reminder_enabled) { await cancelAll(); return; }
      let body = 'Time for your daily Mandarin practice!';
      if (s.due_words_alert_enabled) {
        const due = await (await fetch('/api/words/due')).json();
        if (due.length) body = `${due.length} word(s) ready to review.`;
      }
      await scheduleDaily(s.daily_reminder_time, body);
    } catch (e) { console.error('[notify] sync failed', e); }
  }

  return { permission, scheduleDaily, cancelAll, sync, available: () => !!plugin() };
})();
