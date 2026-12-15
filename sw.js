// Avenix Messenger Service Worker
// Fixed: never intercept or cache Supabase Auth/REST/Realtime or Cloudinary API requests

const CACHE_NAME = 'avenix-cache-v20261215';
const OFFLINE_URL = 'index.html';

const STATIC_DESTINATIONS = new Set(['style', 'script', 'image', 'font', 'manifest']);

function shouldBypassServiceWorker(request, url) {
  // Never intercept non-GET/HEAD requests
  if (request.method !== 'GET') return true;

  // Never intercept non-HTTP(S) schemes (e.g. chrome-extension://, blob:, data:)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return true;

  const host = url.hostname.toLowerCase();

  // Never intercept Supabase API / Auth / Storage / Realtime or Cloudinary uploads
  if (
    host.endsWith('.supabase.co') ||
    host.endsWith('.supabase.in') ||
    host.includes('cloudinary.com') ||
    url.pathname.startsWith('/auth/v1/') ||
    url.pathname.startsWith('/rest/v1/') ||
    url.pathname.startsWith('/realtime/v1/') ||
    url.pathname.startsWith('/storage/v1/') ||
    url.pathname.startsWith('/functions/v1/') ||
    url.pathname.startsWith('/cdn-cgi/')
  ) {
    return true;
  }

  // Never intercept requests carrying Authorization / apikey headers
  if (request.headers.has('authorization') || request.headers.has('apikey')) {
    return true;
  }

  // For cross-origin requests, only cache known static CDNs (fonts / jsdelivr)
  if (url.origin !== self.location.origin) {
    const allowedCdn =
      host === 'cdn.jsdelivr.net' ||
      host === 'fonts.googleapis.com' ||
      host === 'fonts.gstatic.com';
    if (!allowedCdn) return true;
  }

  return false;
}

function fetchWithTimeout(request, timeoutMs) {
  if (!timeoutMs || typeof AbortController === 'undefined') return fetch(request);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll([
        './',
        './index.html',
        './supabase-compat.js'
      ]).catch(() => {});
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((name) => name !== CACHE_NAME)
          .map((name) => caches.delete(name))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return;
  }

  if (shouldBypassServiceWorker(request, url)) {
    return;
  }

  const isHtmlNavigation =
    request.mode === 'navigate' ||
    request.destination === 'document' ||
    url.pathname === '/' ||
    url.pathname.endsWith('/index.html');

  // Network-first (with fast fallback timeout) for HTML, manifest.json & local JS bridge so updates apply immediately
  const isLocalCoreFile =
    url.origin === self.location.origin &&
    (url.pathname.endsWith('supabase-compat.js') || url.pathname.endsWith('manifest.json'));

  if (isHtmlNavigation || isLocalCoreFile) {
    event.respondWith(
      fetchWithTimeout(request, 6000)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => {
          return caches.match(request).then((cached) => {
            if (cached) return cached;
            if (isHtmlNavigation) return caches.match(OFFLINE_URL) || caches.match('./index.html');
            return Response.error();
          });
        })
    );
    return;
  }

  // Stale-while-revalidate for static assets (fonts, icons, SDK script)
  if (STATIC_DESTINATIONS.has(request.destination) || url.origin !== self.location.origin) {
    event.respondWith(
      caches.match(request).then((cachedResponse) => {
        const networkPromise = fetch(request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              const copy = networkResponse.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
            }
            return networkResponse;
          })
          .catch(() => cachedResponse || Response.error());

        return cachedResponse || networkPromise;
      })
    );
  }
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/* ===== Web Push (added) — fires when a push arrives from the send-push
   Edge Function while the app is closed or backgrounded. Uses the same
   notification tag as the in-page path so the OS deduplicates them. ===== */
self.addEventListener('push', (event) => {
  let payload = {
    title: 'Avenix Messenger',
    body: 'You have a new message',
    chatId: '',
    chatType: 'private'
  };
  try {
    if (event.data) {
      const parsed = event.data.json();
      payload = Object.assign(payload, parsed || {});
    }
  } catch (_) {
    try { if (event.data) payload.body = event.data.text(); } catch (__) {}
  }
  event.waitUntil(
    self.registration.showNotification(String(payload.title || 'Avenix Messenger'), {
      body: String(payload.body || 'You have a new message'),
      icon: '2.png',
      badge: '2.png',
      tag: 'avenix-chat-' + (payload.chatId || 'general'),
      renotify: true,
      data: {
        chatId: String(payload.chatId || ''),
        chatType: String(payload.chatType || 'private'),
        url: './'
      }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const payload = (event.notification && event.notification.data) || {};
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.postMessage({ type: 'AVENIX_NOTIFICATION_CLICK', data: payload });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(payload.url || './');
      }
    })
  );
});
