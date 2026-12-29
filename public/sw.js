/* Liga Tenisowa Kobiet – push only, no caching or interception of requests. */
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

function matchUrl(raw) {
  try {
    const url = new URL(raw, self.location.origin);
    if (url.origin !== self.location.origin || url.pathname !== '/') return '/';
    const match = url.searchParams.get('match');
    return match && match.length <= 120 ? '/?match=' + encodeURIComponent(match) : '/';
  } catch {
    return '/';
  }
}

self.addEventListener('push', event => {
  let data;
  try { data = event.data?.json(); } catch {}
  const body = typeof data?.body === 'string' ? data.body.slice(0, 180) : 'Masz nowe powiadomienie ligowe.';
  const tag = typeof data?.tag === 'string' && /^league-[0-9]+$/.test(data.tag) ? data.tag : 'league';
  event.waitUntil(self.registration.showNotification('Liga Tenisowa Kobiet', {
    body, tag, icon: '/icon-192.png', badge: '/badge-96.png',
    data: {url: matchUrl(data?.url || '/')}
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(matchUrl(event.notification.data?.url || '/'), self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin && client.url === target) {
        return client.focus();
      }
    }
    // Open the target rather than overwrite an existing unsaved result form.
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});
