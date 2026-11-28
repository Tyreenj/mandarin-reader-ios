document.addEventListener('DOMContentLoaded', () => {
  const btn = document.getElementById('logoutBtn');
  if (btn) {
    btn.addEventListener('click', async () => {
      await fetch('/api/auth/logout', { method: 'POST' });
      window.location = '/login';
    });
  }
  // Apply any saved theme customization (logged-in pages only)
  if (document.querySelector('.topnav')) {
    fetch('/api/settings').then(r => r.ok ? r.json() : null).then(data => {
      if (!data) return;
      const root = document.documentElement;
      Object.entries(data.theme).forEach(([key, val]) => {
        root.style.setProperty('--' + key.replace('_', '-'), val);
      });
    }).catch(() => {});
  }
  // Register service worker for push notifications (logged-in pages only)
  if (document.querySelector('.topnav') && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch((err) => console.error('[sw] registration failed:', err));
  }
});

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

async function enablePushNotifications() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      return { ok: false, error: 'Push notifications aren\'t supported in this browser. On iPhone, make sure you opened this from the Home Screen icon, not Safari directly.' };
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      return { ok: false, error: 'Notification permission was not granted.' };
    }
    const reg = await withTimeout(navigator.serviceWorker.ready, 10000, 'Service worker activation');
    const keyRes = await fetch('/api/push/vapid-public-key');
    if (!keyRes.ok) throw new Error(`Could not fetch VAPID key (status ${keyRes.status})`);
    const { key } = await keyRes.json();
    if (!key) throw new Error('Server returned an empty VAPID key');

    let subscription = await reg.pushManager.getSubscription();
    if (!subscription) {
      subscription = await withTimeout(
        reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) }),
        10000, 'Push subscription'
      );
    }
    const subJson = subscription.toJSON();
    const saveRes = await fetch('/api/push/subscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: subJson.endpoint, keys: subJson.keys }),
    });
    if (!saveRes.ok) throw new Error(`Server rejected subscription (status ${saveRes.status})`);
    return { ok: true };
  } catch (err) {
    console.error('[push] enable failed:', err);
    return { ok: false, error: `Could not enable notifications: ${err.message}` };
  }
}

async function disablePushNotifications() {
  if (!('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.ready;
  const subscription = await reg.pushManager.getSubscription();
  if (subscription) {
    const subJson = subscription.toJSON();
    await fetch('/api/push/unsubscribe', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: subJson.endpoint, keys: subJson.keys }),
    });
    await subscription.unsubscribe();
  }
}
