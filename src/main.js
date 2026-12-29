import { createClient } from '@supabase/supabase-js';
import './style.css';

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const app = document.querySelector('#app');

if (!url || !key) {
  app.innerHTML = `
    <main class="shell">
      <h1>🎾 Liga Tenisowa Kobiet</h1>
      <p>Brakuje ustawień Supabase w Vercel:
      VITE_SUPABASE_URL i VITE_SUPABASE_PUBLISHABLE_KEY.</p>
    </main>
  `;
  throw new Error('Missing Supabase environment variables');
}

const db = createClient(url, key, {
  auth: {
    detectSessionInUrl: true,
    persistSession: true,
    autoRefreshToken: true
  }
});

let session = null;
let players = [];
let matches = [];
let proposals = [];
let admin = false;
let currentPlayerId = null;
let tab = 'table';
let round = 1;
let notice = '';
let authMode = 'login';
let showAdminLogin = false;
let loadedUserId = null;
let loadSequence = 0;
let loadingData = false;
let recoveringPassword = false;
let dashboardRefreshError = '';
let lastDashboardDay = '';
let adminCategory = 'overdue';
let adminDataComplete = false;
// Kontakty z zabezpieczonego RPC tylko w pamięci bieżącej sesji.
let whatsappContacts = new Map();
let whatsappUnavailable = false;

const isPlayer = () => Boolean(session && !admin && currentPlayerId !== null);
const isActiveDashboard = () =>
  (isPlayer() && tab === 'mine') || (Boolean(session && admin) && tab === 'admin');
const ownMatch = m => isPlayer() &&
  [Number(m.player_a), Number(m.player_b)].includes(currentPlayerId);
const activeProposal = m => proposals.find(p =>
  String(p.match_id) === String(m.id) &&
  ['pending', 'rejected'].includes(p.status)
);

function clearPrivateState() {
  resetPushState();
  loadSequence++;
  loadingData = false;
  session = null;
  admin = false;
  currentPlayerId = null;
  proposals = [];
  whatsappContacts = new Map();
  whatsappUnavailable = false;
  loadedUserId = null;
  recoveringPassword = false;
  dashboardRefreshError = '';
  lastDashboardDay = '';
  adminCategory = 'overdue';
  adminDataComplete = false;
  tab = 'table';
  round = 1;
  notice = '';
  authMode = 'login';
  showAdminLogin = false;
}

async function signOut() {
  if (pushBusy) {
    window.alert('Poczekaj, aż zakończy się zmiana ustawień powiadomień.');
    return;
  }
  if (isPlayer()) {
    pushBusy = true;
    updatePushControls();
    try {
      await disablePushBeforeLogout();
    } catch {
      pushBusy = false;
      updatePushControls();
      window.alert('Nie udało się wyłączyć powiadomień na tym urządzeniu. Spróbuj ponownie przed wylogowaniem.');
      return;
    }
    pushBusy = false;
    pushState = 'off';
    updatePushControls();
  }
  const { error } = await db.auth.signOut();
  if (error) {
    window.alert(error.message);
    return;
  }
  clearPrivateState();
  render();
}

// ========================================
// FUNKCJE POMOCNICZE
// ========================================

const esc = s => String(s ?? '').replace(
  /[&<>"']/g,
  c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c])
);

const byId = id =>
  players.find(p => Number(p.id) === Number(id))?.name
  ?? `Zawodniczka ${id}`;

const parseSet = s => {
  const m = String(s ?? '').trim().match(
    /^(\d+)\s*[-:]\s*(\d+)$/
  );
  return m ? [+m[1], +m[2]] : null;
};

function roundBounds(number) {
  const start = new Date(Date.UTC(2026, 9, 5));
  start.setUTCDate(
    start.getUTCDate() + (number - 1) * 21
  );

  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 34);

  return { start, end };
}

function roundDates(number) {
  const { start, end } = roundBounds(number);
  const format = date => date.toLocaleDateString(
    'pl-PL',
    {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'UTC'
    }
  );

  return `${format(start)} – ${format(end)}`;
}

// Web Push: zgoda wyłącznie po świadomym kliknięciu zawodniczki.
const vapidKey = String(import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();
let pushState = 'checking';
let pushMessage = '';
let pushBusy = false;
let pushGeneration = 0;
let pushRegistration = null;
let pushCheckRunning = false;

function pushCapability() {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && !navigator.standalone && !window.matchMedia('(display-mode: standalone)').matches) return 'install';
  if (!window.isSecureContext || !('serviceWorker' in navigator) ||
      !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  if (!/^B[A-Za-z0-9_-]{86}$/.test(vapidKey)) return 'config';
  return 'ready';
}

function pushTimeout(promise, ms = 10000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout')), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function resetPushState() {
  pushGeneration++;
  pushState = 'checking';
  pushMessage = '';
  pushCheckRunning = false;
}

function pushCurrent(uid, generation) {
  return isPlayer() && !recoveringPassword && session?.user?.id === uid &&
    generation === pushGeneration;
}

function pushKeyBytes() {
  const s = vapidKey.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
}

function pushSameKey(sub) {
  const key = sub?.options?.applicationServerKey;
  if (!key) return false;
  const expected = pushKeyBytes();
  const existing = new Uint8Array(key);
  return existing.length === expected.length && existing.every((v, i) => v === expected[i]);
}

async function preparePush() {
  if (!pushRegistration) {
    // No caching/fetch interception. The worker only receives notifications.
    pushRegistration = pushTimeout(navigator.serviceWorker.register('/sw.js', {
      scope: '/', updateViaCache: 'none'
    })).then(reg => reg.active ? reg : pushTimeout(navigator.serviceWorker.ready))
      .catch(error => { pushRegistration = null; throw error; });
  }
  return pushRegistration;
}

async function pushRpc(name, args) {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data;
}

function renderPushControls() {
  const text = {
    checking: 'Sprawdzamy ustawienia powiadomień…',
    install: 'Na iPhonie lub iPadzie dodaj ligę do ekranu początkowego: w Safari wybierz Udostępnij → Do ekranu początkowego, a potem otwórz ikonę ligi (iOS/iPadOS 16.4 lub nowszy).',
    unsupported: 'Ta przeglądarka nie obsługuje powiadomień. Spróbuj w aktualnej wersji Chrome, Edge, Firefox lub z ikony ligi na urządzeniu Apple.',
    config: 'Powiadomienia nie są jeszcze skonfigurowane.',
    denied: 'Powiadomienia są zablokowane. Możesz zmienić zgodę w ustawieniach przeglądarki lub telefonu.',
    off: 'Przypomnienia 7 dni przed końcem kolejki i w dniu jej zakończenia oraz informacje o zgłoszeniu i zatwierdzeniu wyniku.',
    on: 'Powiadomienia ligowe są włączone na tym urządzeniu.',
    error: 'Nie udało się sprawdzić ustawień. Spróbuj ponownie.'
  }[pushState] || '';
  const button = pushBusy
    ? '<button type="button" class="outline" disabled>Proszę czekać…</button>'
    : pushState === 'on'
      ? '<button type="button" class="outline" data-push-action="disable">Wyłącz powiadomienia</button>'
      : pushState === 'off'
        ? '<button type="button" data-push-action="enable">Włącz powiadomienia</button>'
        : pushState === 'error'
          ? '<button type="button" class="outline" data-push-action="refresh">Spróbuj ponownie</button>'
          : '';
  return `<div class="push-copy"><strong>Powiadomienia na telefonie</strong>
    <p>${esc(text)}</p>
    ${pushMessage ? `<p class="push-feedback" role="status">${esc(pushMessage)}</p>` : ''}
    </div><div class="push-actions">${pushState === 'on' ? '<span class="push-enabled">● Włączone</span>' : ''}${button}</div>`;
}

function updatePushControls() {
  if (!isPlayer()) return;
  const el = document.getElementById('league-push-controls');
  if (el) el.innerHTML = renderPushControls();
}

async function inspectPush() {
  if (!isPlayer() || recoveringPassword || pushBusy || pushCheckRunning) return;
  const uid = session.user.id;
  const generation = pushGeneration;
  pushCheckRunning = true;
  try {
    const capability = pushCapability();
    if (capability !== 'ready') {
      pushState = capability;
    } else {
      const reg = await preparePush();
      const sub = await pushTimeout(reg.pushManager.getSubscription());
      const registered = sub && await pushRpc('league_push_status', {p_endpoint: sub.endpoint});
      if (!pushCurrent(uid, generation) || pushBusy) return;
      pushState = registered === true ? 'on' :
        Notification.permission === 'denied' ? 'denied' : 'off';
    }
  } catch {
    if (pushCurrent(uid, generation) && !pushBusy) pushState = 'error';
  } finally {
    if (pushCurrent(uid, generation)) {
      pushCheckRunning = false;
      if (!pushBusy) updatePushControls();
    }
  }
}

async function removePushSubscription(sub) {
  // Either the league registration is removed, or the provider subscription
  // is invalidated. Both normally succeed; do not silently fail both.
  let removed = false;
  let unsubscribed = false;
  try {
    await pushRpc('unregister_league_push', {p_endpoint: sub.endpoint});
    removed = true;
  } catch {}
  try {
    unsubscribed = await pushTimeout(sub.unsubscribe());
    if (!unsubscribed) {
      const reg = await navigator.serviceWorker.getRegistration('/');
      unsubscribed = !(await reg?.pushManager.getSubscription());
    }
  } catch {}
  if (!removed && !unsubscribed) throw new Error('Nie udało się wyłączyć powiadomień.');
}

async function togglePush(action) {
  if (!isPlayer() || recoveringPassword || pushBusy) return;
  if (action === 'refresh') { pushMessage = ''; return inspectPush(); }
  if (!['enable', 'disable'].includes(action) || pushCapability() !== 'ready') return;
  const uid = session.user.id;
  const generation = pushGeneration;
  pushBusy = true;
  pushMessage = '';
  updatePushControls();
  let created = null;
  try {
    if (action === 'enable') {
      // Permission request must run directly in a user-initiated handler.
      const permission = Notification.permission === 'granted' ? 'granted' :
        await Notification.requestPermission();
      if (!pushCurrent(uid, generation)) return;
      if (permission !== 'granted') {
        pushState = permission === 'denied' ? 'denied' : 'off';
        pushMessage = 'Nie włączono powiadomień.';
        return;
      }
    }
    const reg = await preparePush();
    let sub = await pushTimeout(reg.pushManager.getSubscription());
    if (!pushCurrent(uid, generation)) return;
    if (action === 'disable') {
      if (sub) await removePushSubscription(sub);
      if (pushCurrent(uid, generation)) {
        pushState = Notification.permission === 'denied' ? 'denied' : 'off';
        pushMessage = 'Powiadomienia zostały wyłączone na tym urządzeniu.';
      }
      return;
    }
    if (sub) {
      const mine = await pushRpc('league_push_status', {p_endpoint: sub.endpoint});
      if (!pushCurrent(uid, generation)) return;
      if (mine === true && pushSameKey(sub)) {
        pushState = 'on';
        return;
      }
      // Never reuse a subscription belonging to another account.
      await removePushSubscription(sub);
      if (await pushTimeout(reg.pushManager.getSubscription())) throw new Error('Stara subskrypcja jest nadal aktywna.');
      sub = null;
    }
    if (!pushCurrent(uid, generation)) return;
    sub = await pushTimeout(reg.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: pushKeyBytes()
    }));
    created = sub;
    if (!pushCurrent(uid, generation)) {
      await sub.unsubscribe().catch(() => {});
      return;
    }
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) throw new Error('Brak kluczy subskrypcji.');
    // Check the actual auth session before making the account-bound write.
    const live = await db.auth.getSession();
    if (live.error || live.data.session?.user?.id !== uid || !pushCurrent(uid, generation)) throw new Error('Sesja uległa zmianie.');
    await pushRpc('register_league_push', {
      p_endpoint: json.endpoint, p_p256dh: json.keys.p256dh, p_auth: json.keys.auth
    });
    if (!pushCurrent(uid, generation)) {
      await sub.unsubscribe().catch(() => {});
      return;
    }
    created = null;
    pushState = 'on';
    pushMessage = 'Gotowe! Powiadomienia ligowe są włączone.';
  } catch {
    if (created) await created.unsubscribe().catch(() => {});
    if (pushCurrent(uid, generation)) {
      pushState = 'error';
      pushMessage = 'Nie udało się zmienić ustawień. Spróbuj ponownie.';
    }
  } finally {
    pushBusy = false;
    if (pushCurrent(uid, generation)) updatePushControls();
    else if (isPlayer()) inspectPush();
  }
}

async function disablePushBeforeLogout() {
  if (!('serviceWorker' in navigator)) return;
  const reg = await pushTimeout(navigator.serviceWorker.getRegistration('/'));
  if (!reg || !reg.pushManager) return;
  const sub = await pushTimeout(reg.pushManager.getSubscription());
  if (sub) await removePushSubscription(sub);
  // Remove existing notifications from this device on logout.
  try { for (const n of await reg.getNotifications()) n.close(); } catch {}
}

function followPushLink() {
  if (!isPlayer() || recoveringPassword) return false;
  const u = new URL(location.href);
  const matchId = u.searchParams.get('match');
  if (matchId === null) return false;
  const match = matches.find(m => String(m.id) === matchId && ownMatch(m));
  u.searchParams.delete('match');
  history.replaceState(history.state, '', u.pathname + u.search + u.hash);
  if (!match) return false;
  tab = 'mine';
  return matchId;
}

function focusPushMatch(id) {
  if (id === false) return;
  requestAnimationFrame(() => {
    const card = [...document.querySelectorAll('[data-personal-match]')].find(el => el.dataset.personalMatch === id);
    if (!card || !isPlayer()) return;
    card.classList.add('push-match-focus');
    card.focus({preventScroll: true});
    card.scrollIntoView({block: 'center', behavior: 'smooth'});
  });
}

// ========================================
// WYŚWIETLANIE WYNIKÓW
// ========================================

function scoreText(m) {
  if (m.walkover === true) {
    const winner = Number(m.walkover_winner);
    const home = Number(m.player_a);
    const away = Number(m.player_b);

    if (winner === home) return 'Walkower 2:0';
    if (winner === away) return 'Walkower 0:2';

    return 'Walkower — brak zwyciężczyni';
  }

  return [m.s1, m.s2, m.st]
    .filter(v =>
      v !== null &&
      v !== undefined &&
      String(v).trim() !== ''
    )
    .join(' · ') || 'Do rozegrania';
}

// ========================================
// OBLICZANIE WYNIKU MECZU
// ========================================

function result(m) {
  // Walkower
  if (m.walkover === true) {
    const winner = Number(m.walkover_winner);
    const home = Number(m.player_a);
    const away = Number(m.player_b);

    if (
      m.walkover_winner === null ||
      m.walkover_winner === undefined ||
      m.walkover_winner === '' ||
      (winner !== home && winner !== away)
    ) {
      return null;
    }

    const homeWins = winner === home;

    return {
      winner,
      points: homeWins ? [3, -1] : [-1, 3],
      sets: homeWins ? [2, 0] : [0, 2],
      walkover: true
    };
  }

  // Zwykły wynik
  const a = parseSet(m.s1);
  const b = parseSet(m.s2);
  const t = parseSet(m.st);

  if (
    !a || !b ||
    a[0] === a[1] ||
    b[0] === b[1]
  ) {
    return null;
  }

  const wa =
    Number(a[0] > a[1]) +
    Number(b[0] > b[1]);

  const wb = 2 - wa;

  // Wynik 2:0
  if (wa === 2 || wb === 2) {
    if (t) return null;

    const homeWins = wa === 2;

    return {
      winner: homeWins ? m.player_a : m.player_b,
      points: homeWins ? [3, 0] : [0, 3],
      sets: homeWins ? [2, 0] : [0, 2],
      walkover: false
    };
  }

  // Wynik 2:1 po super tie-breaku
  if (!t || t[0] === t[1]) return null;

  const homeWins = t[0] > t[1];

  return {
    winner: homeWins ? m.player_a : m.player_b,
    points: homeWins ? [2, 1] : [1, 2],
    sets: homeWins ? [2, 1] : [1, 2],
    walkover: false
  };
}

// ========================================
// TABELA LIGOWA
// ========================================

function standings() {
  const rows = new Map(
    players.map(p => [
      Number(p.id),
      {
        id: p.id,
        name: p.name,
        played: 0,
        wins: 0,
        losses: 0,
        points: 0,
        setsWon: 0,
        setsLost: 0
      }
    ])
  );

  for (const m of matches) {
    const r = result(m);
    if (!r) continue;

    const a = rows.get(Number(m.player_a));
    const b = rows.get(Number(m.player_b));

    if (!a || !b) continue;

    a.played++;
    b.played++;

    a.points += r.points[0];
    b.points += r.points[1];

    a.setsWon += r.sets[0];
    a.setsLost += r.sets[1];

    b.setsWon += r.sets[1];
    b.setsLost += r.sets[0];

    if (Number(r.winner) === Number(m.player_a)) {
      a.wins++;
      b.losses++;
    } else {
      b.wins++;
      a.losses++;
    }
  }

  return [...rows.values()].sort((a, b) =>
    b.points - a.points ||
    (b.setsWon - b.setsLost) -
      (a.setsWon - a.setsLost) ||
    b.wins - a.wins ||
    a.name.localeCompare(b.name, 'pl')
  );
}

// ========================================
// NAGŁÓWEK
// ========================================

function header() {
  return `
    <header class="top">
      <div class="shell bar">
        <div class="brand">
          🎾
          <span>
            Liga Tenisowa
            <small>Kobiet</small>
          </span>
        </div>

        <div class="right">
          <span class="email">
            ${esc(session?.user?.email || '')}
          </span>

          ${
            session
              ? '<button class="outline" id="logout">Wyloguj</button>'
              : '<button class="outline" id="admin-login">Zaloguj się</button>'
          }
        </div>
      </div>
    </header>
  `;
}

// ========================================
// RENDEROWANIE STRONY
// ========================================
async function loadRegistrationRequests() {
  const container = document.querySelector(
    '#registration-requests'
  );

  const count = document.querySelector('#admin-registration-count');
  if (!admin || !session || (!container && !count)) return;
  const userId = session.user?.id;
  if (count) count.textContent = '…';

  let data, error;
  try {
    ({ data, error } = await db.rpc('get_registration_requests'));
  } catch (failure) {
    error = failure;
  }

  if (!admin || session?.user?.id !== userId ||
      (!container?.isConnected && !count?.isConnected)) return;

  if (error) {
    if (count?.isConnected) count.textContent = '—';
    if (container?.isConnected) container.textContent =
      'Nie udało się pobrać zgłoszeń. Odśwież panel lub otwórz zakładkę ponownie.';
    return;
  }

  const requests = Array.isArray(data) ? data : [];
  if (count?.isConnected) count.textContent = String(requests.length);
  if (!container?.isConnected) return;

  if (!requests.length) {
    container.innerHTML = `
      <p>Brak oczekujących zgłoszeń.</p>
    `;
    return;
  }

  container.innerHTML = requests.map(r => `
    <div class="panel">
      <h3>${esc(r.player_name)}</h3>

      <p>E-mail: ${esc(r.email || '')}</p>

      <p>Data zgłoszenia:
        ${new Date(r.created_at).toLocaleString('pl-PL')}
      </p>

      <button data-registration-approve="${esc(r.id)}">
        ✓ Akceptuj
      </button>

      <button data-registration-reject="${esc(r.id)}">
        ✕ Odrzuć
      </button>
    </div>
  `).join('');

  const actions = [
    {
      selector: '[data-registration-approve]',
      rpc: 'approve_player_registration',
      confirm: 'Czy na pewno akceptujesz tę rejestrację?'
    },
    {
      selector: '[data-registration-reject]',
      rpc: 'reject_player_registration',
      confirm: 'Czy na pewno odrzucasz tę rejestrację?'
    }
  ];

  actions.forEach(action => {
    container.querySelectorAll(action.selector)
      .forEach(button => {
        button.onclick = async () => {
          if (!admin) return;
          if (!window.confirm(action.confirm)) return;

          const id =
            button.dataset.registrationApprove ||
            button.dataset.registrationReject;

          container.querySelectorAll('button')
            .forEach(b => b.disabled = true);

          try {
            const { error } = await db.rpc(action.rpc, {
              p_request_id: id
            });

            if (error) {
              window.alert(error.message);
              return;
            }

            await loadRegistrationRequests();
          } finally {
            container.querySelectorAll('button')
              .forEach(b => b.disabled = false);
          }
        };
      });
  });
}
async function renderPlayerLink() {
  const userId = session?.user?.id;

  app.innerHTML = `
    <main class="auth-wrap">
      <div class="auth-card">
        <p>Sprawdzanie statusu rejestracji...</p>
      </div>
    </main>
  `;

  const { data, error } = await db.rpc(
    'get_my_registration_status'
  );

  if (session?.user?.id !== userId ||
      admin || currentPlayerId !== null) return;

  const request = data?.[0];
  const pending = request?.status === 'pending';

  app.innerHTML = `
    <main class="auth-wrap">
      <div class="auth-card">
        <div class="logo">🎾</div>

        <h1>${pending
          ? 'Oczekujesz na akceptację'
          : 'Przypisz swoje konto'}</h1>

        ${error ? `
          <p>${esc(error.message)}</p>
          <button id="refresh-registration">
            Spróbuj ponownie
          </button>
        ` : pending ? `
          <p><strong>${esc(request.player_name)}</strong></p>

          <p>Twoje zgłoszenie zostało przesłane
          do administratora ligi.</p>

          <p>Po zaakceptowaniu zgłoszenia
          uzyskasz dostęp do swojego konta.</p>

          <button id="refresh-registration">
            Sprawdź status zgłoszenia
          </button>
        ` : `
          ${request?.status === 'rejected' ? `
            <p>Twoje poprzednie zgłoszenie zostało
            odrzucone. Możesz wysłać nowe.</p>
          ` : ''}

          <p>Wybierz swoje imię i nazwisko
          i wyślij zgłoszenie do administratora.</p>

          <form id="player-link-form">
            <label>
              Imię i nazwisko
              <select name="player_id" required>
                <option value="">
                  Wybierz zawodniczkę
                </option>

                ${players.map(p => `
                  <option value="${p.id}">
                    ${esc(p.name)}
                  </option>
                `).join('')}
              </select>
            </label>

            <button type="submit">
              Wyślij zgłoszenie
            </button>
          </form>
        `}

        <button class="text-button" id="link-logout">
          Wyloguj się
        </button>

        <p class="message">${esc(notice)}</p>
      </div>
    </main>
  `;

  const form = document.querySelector('#player-link-form');

  if (form) {
    form.onsubmit = async (e) => {
      e.preventDefault();

      const fd = new FormData(e.target);
      const button = e.target.querySelector('button');
      button.disabled = true;

      try {
        const { error } = await db.rpc(
          'request_player_registration',
          {
            p_player_id: Number(fd.get('player_id'))
          }
        );

        if (error) {
          window.alert(error.message);
          return;
        }

        notice = 'Zgłoszenie zostało wysłane.';
        await load();
      } finally {
        button.disabled = false;
      }
    };
  }

  const refresh = document.querySelector(
    '#refresh-registration'
  );

  if (refresh) {
    refresh.onclick = async () => {
      refresh.disabled = true;
      await load();
    };
  }

  document.querySelector('#link-logout').onclick = signOut;
}
// WhatsApp — bez numerów w pliku źródłowym ani w publicznej tabeli.
function renderWhatsAppLink(m) {
  if (!ownMatch(m) || m.walkover === true || result(m) || activeProposal(m)) return '';
  const phone = whatsappContacts.get(String(m.id));
  if (typeof phone !== 'string' || !/^[1-9][0-9]{7,14}$/.test(phone)) return '';
  if ([m.s1, m.s2, m.st].some(v => v != null && String(v).trim() !== '')) return '';

  const message = 'Cześć! 😊 Kiedy możemy rozegrać nasz mecz ligowy?';
  const href = 'https://wa.me/' + phone + '?text=' + encodeURIComponent(message);

  return `<a class="whatsapp-link" href="${esc(href)}"
            target="_blank" rel="noopener noreferrer">
            <span aria-hidden="true">💬</span> Napisz na WhatsApp
          </a>`;
}

function renderMatchCard(m, personal = false, adminPanel = false) {
  const management = admin && adminPanel;
  const r = result(m);
  const proposal = activeProposal(m);
  const isHome = Number(m.player_a) === currentPlayerId;
  const won = r && Number(r.winner) === currentPlayerId;
  const pointDelta = r ? r.points[isHome ? 0 : 1] : null;
  const canAct = admin || ownMatch(m);
  const incoming = proposal && Number(proposal.submitted_by) !== currentPlayerId;
      return `
        <article class="match${management ? ' admin-match' : ''}${personal ? ' my-match' + (r ? (won ? ' my-match-win' : ' my-match-loss') : '') : ''}" ${personal ? `data-personal-match="${esc(m.id)}" tabindex="-1"` : ''}>
          <div class="match-head">
            <span>${personal || management ? 'Kolejka ' + esc(m.round) : 'Spotkanie ' + esc(m.id)}</span>
            <span class="${r ? (personal && !won ? 'my-lost' : 'finished') : 'pending'}">
             ${
  r
    ? (personal ? (won ? 'Wygrana' : 'Przegrana') : 'Zakończony')
    : proposal?.status === 'rejected'
      ? 'Wynik zakwestionowany'
      : proposal?.status === 'pending'
        ? (personal && incoming ? 'Do Twojego potwierdzenia' : 'Oczekuje na potwierdzenie')
        : 'Do rozegrania'
}
            </span>
          </div>

          ${personal ? `
            <div class="my-opponent">${esc(byId(isHome ? m.player_b : m.player_a))}</div>
            <div class="my-match-meta">${isHome ? 'Gospodyni' : 'Gościni'} · ${esc(roundDates(Number(m.round)))}</div>
            ${!r && !proposal ? `<div class="my-deadline ${deadlineInfo(m).tone}">${esc(deadlineInfo(m).label)}</div>` : ''}
          ` : `
          <div class="pair">
            <span class="${
              r &&
              Number(r.winner) === Number(m.player_a)
                ? 'winner'
                : ''
            }">
              ${esc(byId(m.player_a))}
              <small>gospodyni</small>
            </span>

            <span class="vs">VS</span>

            <span class="${
              r &&
              Number(r.winner) === Number(m.player_b)
                ? 'winner'
                : ''
            }">
              ${esc(byId(m.player_b))}
            </span>
          </div>

          `}
          ${management ? `
            <div class="admin-match-dates">${esc(roundDates(Number(m.round)))}</div>
            ${!r && !proposal && deadlineInfo(m).days < 0
              ? `<span class="my-deadline late">${Math.abs(deadlineInfo(m).days)} ${deadlineInfo(m).days === -1 ? 'dzień' : 'dni'} po terminie</span>`
              : ''}
          ` : ''}
          ${(personal || management) && !r ? '' : `
          <div class="score">
            ${esc(personal && r ? personalScore(m) : scoreText(m))}
            ${personal && r ? `<small>Twój wynik · ${pointDelta > 0 ? '+' : ''}${pointDelta} pkt</small>` : ''}
          </div>`}

${
  !r && proposal
    ? `
      <div class="proposal-info">
        <small>${personal ? 'Wynik z Twojej perspektywy (nieoficjalny)' : 'Zgłoszony wynik (nieoficjalny)'}</small>
        <div>
          ${esc(personal ? personalScore({ ...m, ...proposal }) : [proposal.s1, proposal.s2, proposal.st]
            .filter(Boolean).join(', '))}
        </div>
        <small>
          Zgłosiła: ${esc(byId(proposal.submitted_by))}
        </small>
        ${personal ? `<p class="my-proposal-note">${proposal.status === 'rejected' ? 'Zgłoszenie czeka na decyzję administratora.' : incoming ? 'Sprawdź wynik i zatwierdź lub odrzuć.' : 'Czekasz na potwierdzenie przez rywalkę.'}</p>` : ''}
      </div>
    `
    : ''
}

         ${renderWhatsAppLink(m)}

         ${
  admin
    ? `
      <button
        class="edit"
        data-edit="${esc(m.id)}"
      >
        Wpisz / popraw wynik
      </button>
      ${management && !r && !proposal && deadlineInfo(m).days < 0
        ? `<button type="button" class="outline admin-walkover" data-quick-walkover="${esc(m.id)}">Wpisz walkower</button>` : ''}
    `
    : session && currentPlayerId !== null && !r && !proposal &&
      (
        currentPlayerId === Number(m.player_a) ||
        currentPlayerId === Number(m.player_b)
      )
      ? `
        <button
          class="edit"
          data-propose="${esc(m.id)}"
        >
          Zgłoś wynik
        </button>
      `
      : ''
}
      ${
  !r && proposal && canAct
    ? `
      <div class="proposal-actions">
        ${
          admin || (
            proposal.status === 'pending' &&
            currentPlayerId !== null &&
            currentPlayerId !== Number(proposal.submitted_by)
          )
            ? `
              <button class="edit"
                data-approve="${esc(proposal.id)}">
                Zatwierdź wynik
              </button>
            `
            : ''
        }

        ${
          proposal.status === 'pending' &&
          (admin || (
            currentPlayerId !== null &&
            currentPlayerId !== Number(proposal.submitted_by)
          ))
            ? `
              <button class="edit"
                data-reject="${esc(proposal.id)}">
                Odrzuć wynik
              </button>
            `
            : ''
        }

        ${
          admin || (
            proposal.status === 'pending' &&
            currentPlayerId !== null &&
            currentPlayerId === Number(proposal.submitted_by)
          )
            ? `
              <button class="edit"
                data-cancel="${esc(proposal.id)}">
                Wycofaj zgłoszenie
              </button>
            `
            : ''
        }
      </div>
    `
    : ''
}  </article>
      `;
}

// ========================================
// MOJE MECZE — panel zalogowanej zawodniczki
// ========================================

function deadlineInfo(m) {
  const { start, end } = roundBounds(Number(m.round));
  // Dni kalendarzowe w Polsce, niezależnie od strefy urządzenia.
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  const today = Date.UTC(+parts.year, +parts.month - 1, +parts.day);
  const days = Math.round((end.getTime() - today) / 86400000);
  if (today < start.getTime()) return { label: 'Kolejka jeszcze się nie rozpoczęła', tone: 'soon', days, started: false };
  if (days < 0) return { label: 'Termin minął', tone: 'late', days, started: true };
  if (days === 0) return { label: 'Ostatni dzień kolejki', tone: 'late', days, started: true };
  if (days === 1) return { label: 'Został 1 dzień', tone: 'late', days, started: true };
  return { label: 'Pozostało ' + days + ' dni', tone: days <= 7 ? 'late' : 'soon', days, started: true };
}

function personalScore(m) {
  if (m.walkover === true) {
    return Number(m.walkover_winner) === currentPlayerId
      ? 'Walkower 2:0' : 'Walkower 0:2';
  }
  const home = Number(m.player_a) === currentPlayerId;
  return [m.s1, m.s2, m.st].map(parseSet).filter(Boolean)
    .map(set => home ? set.join(':') : [set[1], set[0]].join(':')).join(' · ');
}

function getMyData() {
  const ranking = standings();
  const index = ranking.findIndex(p => Number(p.id) === currentPlayerId);
  const player = ranking[index];
  const games = matches.filter(ownMatch).sort((a, b) =>
    Number(a.round) - Number(b.round) ||
    String(a.id).localeCompare(String(b.id), undefined, { numeric: true })
  );
  const played = games.filter(result);
  const unresolved = games.filter(m => !result(m));
  const pending = unresolved.filter(m => activeProposal(m));
  const incoming = pending.filter(m => {
    const p = activeProposal(m);
    return p.status === 'pending' && Number(p.submitted_by) !== currentPlayerId;
  });
  const disputed = pending.filter(m => activeProposal(m).status === 'rejected');
  const waiting = pending.filter(m => {
    const p = activeProposal(m);
    return p.status === 'pending' && Number(p.submitted_by) === currentPlayerId;
  });
  const upcoming = unresolved.filter(m => !activeProposal(m));
  const wins = player?.wins ?? 0;
  const recent = played.slice(-5);
  return {
    name: player?.name ?? byId(currentPlayerId), rank: index >= 0 ? index + 1 : '—',
    points: player?.points ?? 0, wins, losses: player?.losses ?? 0,
    total: games.length, played, remaining: unresolved.length,
    progress: games.length ? Math.round(100 * played.length / games.length) : 0,
    winRate: played.length ? Math.round(100 * wins / played.length) + '%' : '—',
    setsWon: player?.setsWon ?? 0, setsLost: player?.setsLost ?? 0,
    incoming, waiting, disputed, upcoming, recent,
    overdue: upcoming.filter(m => deadlineInfo(m).days < 0),
    dueSoon: upcoming.filter(m => {
      const d = deadlineInfo(m);
      return d.started && d.days >= 0 && d.days <= 7;
    })
  };
}

function renderMyHero(d) {
  const firstName = d.name.trim().split(/\s+/)[0];
  const notifications = d.incoming.length + d.disputed.length + d.overdue.length + d.dueSoon.length;
  return `
    <section class="hero my-hero">
      <div class="my-hero-top">
        <div>
          <p class="my-name">${esc(d.name)}</p>
          <h1>Cześć, ${esc(firstName)}! 🎾</h1>
          <p>Twój sezon, wyniki i najbliższe spotkania w jednym miejscu.</p>
        </div>
        <button type="button" class="my-notification-button" id="my-notifications" aria-label="Sprawy wymagające uwagi: ${notifications}">
          🔔${notifications ? `<span>${notifications}</span>` : ''}
        </button>
      </div>
      <div class="my-hero-stats">
        <div><strong>${d.rank}${typeof d.rank === 'number' ? '.' : ''}</strong><span>Miejsce w lidze</span></div>
        <div><strong>${d.points}</strong><span>Punkty</span></div>
        <div><strong>${d.winRate}</strong><span>Skuteczność</span></div>
      </div>
    </section>
  `;
}

function renderMyDashboard(d) {
  const cards = list => list.map(m => renderMatchCard(m, true)).join('');
  const pending = [...d.incoming, ...d.disputed, ...d.waiting];
  const next = d.upcoming[0];
  const listSection = (title, items, empty) => `
    <section class="panel my-section">
      <h2>${title} <span class="my-count">${items.length}</span></h2>
      ${items.length ? `<div class="my-card-grid">${cards(items)}</div>` : `<p class="my-empty">${empty}</p>`}
    </section>`;
  return `
    <div class="my-dashboard">
      <div class="my-dashboard-bar">
        <h2>Twój panel</h2>
        <button type="button" class="outline my-refresh" id="my-refresh">↻ Odśwież</button>
      </div>
      ${dashboardRefreshError ? `<p class="error" role="status">${esc(dashboardRefreshError)}</p>` : ''}
      ${whatsappUnavailable ? '<p class="hint" role="status">Nie udało się pobrać kontaktów WhatsApp. Wybierz Odśwież, aby spróbować ponownie.</p>' : ''}
      <section class="panel my-section my-updates" id="my-updates">
        <h2>🔔 Powiadomienia</h2>
        <div class="league-push-controls" id="league-push-controls">${renderPushControls()}</div>
        ${d.incoming.length ? `<p class="my-alert my-alert-action">Wyniki do Twojego potwierdzenia: <strong>${d.incoming.length}</strong></p>` : ''}
        ${d.waiting.length ? `<p class="my-alert">Twoje zgłoszenia oczekujące na potwierdzenie: <strong>${d.waiting.length}</strong></p>` : ''}
        ${d.disputed.length ? `<p class="my-alert my-alert-warning">Wyniki zakwestionowane (decyzja administratora): <strong>${d.disputed.length}</strong></p>` : ''}
        ${d.overdue.length ? `<p class="my-alert my-alert-warning">Spotkania po terminie bez zgłoszenia wyniku: <strong>${d.overdue.length}</strong></p>` : ''}
        ${d.dueSoon.length ? `<p class="my-alert my-alert-warning">Spotkania z terminem w ciągu 7 dni: <strong>${d.dueSoon.length}</strong></p>` : ''}
        ${pending.length ? `<div class="my-card-grid">${cards(pending)}</div>` : ''}
        ${!pending.length && !d.overdue.length && !d.dueSoon.length ? '<p class="my-empty">Nie masz nowych powiadomień.</p>' : ''}
      </section>

      <div class="my-summary-grid">
        <section class="panel my-section">
          <h2>Postęp sezonu</h2>
          <div class="my-progress-label"><strong>${d.played.length} z ${d.total}</strong><span>${d.progress}%</span></div>
          <div class="my-progress" role="progressbar" aria-label="Zakończone spotkania" aria-valuenow="${d.progress}" aria-valuemin="0" aria-valuemax="100">
            <div style="width:${d.progress}%"></div>
          </div>
          <div class="my-stat-grid">
            <div><strong>${d.played.length}</strong><span>Zakończone</span></div>
            <div><strong>${d.remaining}</strong><span>Pozostałe</span></div>
            <div class="my-positive"><strong>${d.wins}</strong><span>Wygrane</span></div>
            <div class="my-negative"><strong>${d.losses}</strong><span>Przegrane</span></div>
          </div>
          <p class="my-set-balance">Bilans setów <strong>${d.setsWon} : ${d.setsLost}</strong></p>
          <h3>Ostatnie wyniki</h3>
          <div class="my-form">
            ${d.recent.length ? d.recent.map(m => {
              const won = Number(result(m).winner) === currentPlayerId;
              return `<span class="${won ? 'my-form-win' : 'my-form-loss'}" title="Kolejka ${esc(m.round)}: ${won ? 'wygrana' : 'przegrana'}" aria-label="Kolejka ${esc(m.round)}: ${won ? 'wygrana' : 'przegrana'}">${won ? 'W' : 'P'}</span>`;
            }).join('') : '<span class="my-empty">Brak oficjalnych wyników.</span>'}
          </div>
          ${d.recent.length ? '<p class="my-caption">Do 5 zakończonych spotkań według numeru kolejki · W – wygrana, P – przegrana</p>' : ''}
        </section>

        <section class="panel my-section my-next">
          <h2>${next && deadlineInfo(next).label === 'Termin minął' ? 'Najpilniejsze spotkanie' : 'Następne spotkanie'}</h2>
          ${next ? renderMatchCard(next, true) : `<p class="my-empty">${pending.length ? 'Wszystkie pozostałe spotkania mają zgłoszone wyniki.' : 'Nie masz kolejnych spotkań do rozegrania.'}</p>`}
          ${next ? '<p class="my-caption">Według kolejności kolejek, nie umówionej daty meczu.</p>' : ''}
        </section>
      </div>

      ${listSection('Pozostałe spotkania', d.upcoming.slice(1), 'Brak kolejnych spotkań bez zgłoszenia wyniku.')}
      ${listSection('Zakończone spotkania', [...d.played].reverse(), 'Nie masz jeszcze oficjalnych wyników.')}
    </div>
  `;
}

// ========================================
// PANEL ADMINISTRATORA
// ========================================

function getAdminData() {
  const games = [...matches].sort((a, b) =>
    Number(a.round) - Number(b.round) ||
    String(a.id).localeCompare(String(b.id), undefined, { numeric: true })
  );
  const played = games.filter(result);
  const remaining = games.filter(m => !result(m));
  const pending = remaining.filter(m => activeProposal(m)?.status === 'pending');
  const disputed = remaining.filter(m => activeProposal(m)?.status === 'rejected');
  // Zgłoszenie czekające na decyzję nie jest zaległym meczem bez wyniku.
  const overdue = remaining.filter(m => !activeProposal(m) && deadlineInfo(m).days < 0);
  const rounds = [...new Set(games.map(m => Number(m.round)))]
    .filter(n => Number.isInteger(n) && n > 0)
    .map(n => ({ number: n, ...deadlineInfo({ round: n }) }));
  return {
    total: games.length,
    completed: played.length,
    remaining: remaining.length,
    progress: games.length ? Math.round(100 * played.length / games.length) : 0,
    pending, disputed, overdue,
    currentRounds: rounds.filter(d => d.started && d.days >= 0),
    nextRound: rounds.find(d => !d.started)
  };
}

function renderAdminHero(d) {
  const count = n => adminDataComplete ? n : '—';
  return `
    <section class="hero admin-hero">
      <h1>Panel administratora</h1>
      <p>Sezon 2026/2027 · Świerczewo</p>
      <div class="my-hero-stats">
        <div><strong>${count(d.total)}</strong><span>Wszystkie mecze</span></div>
        <div><strong>${count(d.completed)}</strong><span>Zakończone</span></div>
        <div><strong>${count(d.remaining)}</strong><span>Pozostałe</span></div>
      </div>
      <div class="my-progress-label"><strong>Postęp sezonu</strong><span>${adminDataComplete ? d.progress + '%' : '—'}</span></div>
      ${adminDataComplete ? `<div class="my-progress" role="progressbar" aria-label="Zakończone spotkania w całej lidze" aria-valuenow="${d.progress}" aria-valuemin="0" aria-valuemax="100">
        <div style="width:${d.progress}%"></div>
      </div>` : ''}
    </section>
  `;
}

function renderAdminDashboard(d) {
  const categories = [
    { key: 'overdue', title: 'Zaległe mecze', games: d.overdue, empty: 'Brak zaległych meczów bez zgłoszenia wyniku.' },
    { key: 'pending', title: 'Wyniki do potwierdzenia', games: d.pending, empty: 'Brak wyników oczekujących na potwierdzenie.' },
    { key: 'disputed', title: 'Spory o wynik', games: d.disputed, empty: 'Brak wyników wymagających rozstrzygnięcia.' },
    { key: 'registration', title: 'Konta do akceptacji' }
  ];
  const selected = categories.find(c => c.key === adminCategory) || categories[0];
  const rounds = adminDataComplete
    ? d.currentRounds.map(item => `
      <div class="admin-round">
        <button type="button" class="admin-round-link" data-admin-round="${item.number}">Kolejka ${item.number} <span aria-hidden="true">→</span></button>
        <p>${esc(roundDates(item.number))}</p>
        <span class="my-deadline ${item.tone}">${esc(item.label)}</span>
      </div>`).join('')
    : '';
  return `
    <div class="admin-dashboard">
      <div class="my-dashboard-bar">
        <h2>Wymagają Twojej uwagi</h2>
        <button type="button" class="outline my-refresh" id="admin-refresh">↻ Odśwież</button>
      </div>
      ${dashboardRefreshError ? `<p class="error" role="status">${esc(dashboardRefreshError)}</p>` : ''}
      ${!adminDataComplete ? '<p class="error" role="status">Nie udało się pobrać pełnych danych ligi. Odśwież panel, aby wyświetlić wiarygodne liczby.</p>' : ''}
      <div class="admin-alerts" role="group" aria-label="Sprawy wymagające uwagi">
        ${categories.map(c => `
          <button type="button" class="admin-alert-card admin-cat-${c.key}" data-admin-category="${c.key}" aria-pressed="${selected.key === c.key}">
            <strong${c.key === 'registration' ? ' id="admin-registration-count" aria-live="polite"' : ''}>${c.key === 'registration' ? '…' : (adminDataComplete ? c.games.length : '—')}</strong>
            <span>${esc(c.title)}</span>
          </button>`).join('')}
      </div>
      <div class="admin-sections">
        <section class="panel admin-section" id="admin-selected-category">
          <h2>${esc(selected.title)}</h2>
          ${selected.key === 'registration'
            ? '<div id="registration-requests" aria-live="polite">Pobieranie zgłoszeń...</div>'
            : !adminDataComplete
              ? '<p class="my-empty">Dane niedostępne.</p>'
              : selected.games.length
                ? `<div class="admin-match-list">${selected.games.map(m => renderMatchCard(m, false, true)).join('')}</div>`
                : `<p class="my-empty">${esc(selected.empty)}</p>`}
        </section>
        <section class="panel admin-section">
          <h2>Trwające kolejki</h2>
          ${rounds || `<p class="my-empty">${adminDataComplete ? 'Obecnie żadna kolejka nie trwa.' : 'Dane niedostępne.'}</p>`}
          ${adminDataComplete && d.nextRound
            ? `<div class="admin-round admin-next-round">
                <h3>Następna kolejka</h3>
                <button type="button" class="admin-round-link" data-admin-round="${d.nextRound.number}">Kolejka ${d.nextRound.number} <span aria-hidden="true">→</span></button>
                <p>${esc(roundDates(d.nextRound.number))}</p>
              </div>`
            : ''}
        </section>
      </div>
    </div>
  `;
}

function render() {
   if (session && !admin && currentPlayerId === null) {
    renderPlayerLink();
    return;
  }
  if (!session && showAdminLogin) {
    app.innerHTML = `
      <main class="auth-wrap">
        <div class="auth-card">
          <div class="logo">🎾</div>
          <h1>Liga Tenisowa Kobiet</h1>

      <p>
  ${authMode === 'register'
    ? 'Załóż konto, aby dołączyć do ligi.'
    : authMode === 'reset'
      ? 'Wpisz adres e-mail, aby zresetować hasło.'
      : 'Zaloguj się do swojego konta.'}
</p>

          <form id="auth-form">
            <label>
              Adres e-mail
              <input
                type="email"
                name="email"
                required
                autocomplete="email"
                placeholder="twoj@email.pl"
              >
            </label>

${authMode !== 'reset' ? `
  <label>
    Hasło
    <input
      type="password"
      name="password"
      required
      autocomplete="${authMode === 'register' ? 'new-password' : 'current-password'}"
    >
  </label>
` : ''}

${authMode === 'register' ? `
  <label>
    Powtórz hasło
    <input
      type="password"
      name="confirmPassword"
      required
      minlength="8"
      autocomplete="new-password"
    >
  </label>
` : ''}

<button type="submit">
  ${
    authMode === 'register'
      ? 'Zarejestruj się'
      : authMode === 'login'
        ? 'Zaloguj się'
        : 'Wyślij link do ustawienia hasła'
  }
</button>
</form>

${authMode === 'login' ? `
  <button
    type="button"
    class="text-button"
    id="register"
  >
    Załóż konto
  </button>
` : ''}

  <button class="text-button" id="mode" style="${authMode !== 'login' ? 'display:block; margin:24px auto 0;' : ''}">
            ${
              authMode === 'login'
                ? 'Nie pamiętasz hasła?'
                : 'Wróć do logowania'
            }
          </button>

          <p class="message">${esc(notice)}</p>
        </div>
      </main>
    `;

    document.querySelector('#auth-form').onsubmit =
      authenticate;

    document.querySelector('#mode').onclick = () => {
      authMode =
        authMode === 'login' ? 'reset' : 'login';
      notice = '';
      render();
    };
const registerButton = document.querySelector('#register');

if (registerButton) {
  registerButton.onclick = () => {
    authMode = 'register';
    notice = '';
    render();
  };
}
    return;
  }

  if (tab === 'mine' && !isPlayer()) tab = 'table';
  if ((tab === 'registrations' || tab === 'admin') && !admin) tab = 'table';
  const myData = isPlayer() ? getMyData() : null;
  const adminData = admin && session ? getAdminData() : null;

  // Tabela
  const standingsHtml = standings().map((p, i) => {
    const parts = p.name.trim().split(/\s+/);

    const shortName = parts.length > 1
      ? `${parts[0]} ${parts[1][0]}.`
      : p.name;

    return `
      <tr>
        <td class="rank">${i + 1}</td>
        <td>
          <button
            type="button"
            class="player-link"
            data-player="${esc(p.id)}"
            aria-label="Profil: ${esc(p.name)}"
          >
            <span class="name-full">
              ${esc(p.name)}
            </span>
            <span class="name-short">
              ${esc(shortName)}
            </span>
          </button>
        </td>
        <td>${p.played}</td>
        <td>${p.wins}</td>
        <td>${p.losses}</td>
        <td><strong>${p.points}</strong></td>
        <td>${p.setsWon}:${p.setsLost}</td>
      </tr>
    `;
  }).join('');

  // Kolejki
  const rounds = [
    ...new Set(matches.map(m => Number(m.round)))
  ].sort((a, b) => a - b);

  // Rozegrane mecze jako pierwsze
  const matchesHtml = matches
    .filter(m => Number(m.round) === round)
    .sort((a, b) => {
      const finishedA = result(a) ? 1 : 0;
      const finishedB = result(b) ? 1 : 0;

      return (
        finishedB - finishedA ||
        String(a.id).localeCompare(
          String(b.id),
          undefined,
          { numeric: true }
        )
      );
    })
    .map(m => renderMatchCard(m))
    .join('') || '<p>Brak meczów w tej kolejce.</p>';

  app.innerHTML = `
    ${header()}

    <main class="shell">
      ${adminData ? renderAdminHero(adminData) : tab === 'mine' && myData ? renderMyHero(myData) : `
      <section class="hero">
        <span class="eyebrow">SEZON LIGOWY</span>
        <h1>Razem na korcie 💗</h1>

        <p>
          Terminarz, wyniki i klasyfikacja
          naszej ligi tenisowej.
        </p>

        <div class="stats">
          <span>
            <strong>${players.length}</strong>
            zawodniczek
          </span>
          <span>
            <strong>${matches.length}</strong>
            meczów
          </span>
          <span>
            <strong>${matches.filter(result).length}</strong>
            zakończonych
          </span>
        </div>
      </section>`}

      <div class="tabs${adminData ? ' admin-tabs' : ''}">
        ${adminData ? `<button class="${tab === 'admin' ? 'active' : ''}" data-tab="admin">Panel</button>` : ''}
        ${myData ? `
          <button class="${tab === 'mine' ? 'active' : ''}" data-tab="mine">
            🎾 Moje mecze
            ${myData.incoming.length ? `<span class="my-tab-count" aria-label="Wyniki do potwierdzenia: ${myData.incoming.length}">${myData.incoming.length}</span>` : ''}
          </button>
        ` : ''}
        <button
          class="${tab === 'table' ? 'active' : ''}"
          data-tab="table"
        >
          ${adminData ? 'Tabela ligowa' : '🏆 Tabela ligowa'}
        </button>

        <button
          class="${tab === 'matches' ? 'active' : ''}"
          data-tab="matches"
        >
          ${adminData ? 'Terminarz' : '📅 Terminarz i wyniki'}
        </button>
      ${admin ? `
    <button
      class="${tab === 'registrations' ? 'active' : ''}"
      data-tab="registrations"
    >
      Rejestracje
    </button>
  ` : ''}
</div>
      ${
        notice
          ? `<p class="message">${esc(notice)}</p>`
          : ''
      }

      ${
  adminData && tab === 'admin' ? renderAdminDashboard(adminData)
  : admin && tab === 'registrations'
  ? `
    <section class="panel">
      <h2>Zgłoszenia rejestracyjne</h2>

      <p>Zaakceptuj lub odrzuć zgłoszenia
      nowych zawodniczek.</p>

      <div id="registration-requests">
        Pobieranie zgłoszeń...
      </div>
    </section>
  `
  : tab === 'mine' && myData ? renderMyDashboard(myData)
  : tab === 'table'
          ? `
            <section class="panel">
              <h2>Klasyfikacja</h2>

              <div class="points-info">
                <strong>Zasady punktacji</strong>

                <div class="points-grid">
                  <div>
                    Wygrana 2:0
                    <br><strong>3 pkt</strong>
                  </div>
                  <div>
                    Wygrana 2:1
                    <br><strong>2 pkt</strong>
                  </div>
                  <div>
                    Przegrana 1:2
                    <br><strong>1 pkt</strong>
                  </div>
                  <div>
                    Przegrana 0:2
                    <br><strong>0 pkt</strong>
                  </div>
                  <div>
                    Wygrana walkowerem 2:0
                    <br><strong>3 pkt</strong>
                  </div>
                  <div>
                    Przegrana walkowerem 0:2
                    <br><strong>-1 pkt</strong>
                  </div>
                </div>
              </div>

              <div class="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Zawodniczka</th>
                      <th>M</th>
                      <th>W</th>
                      <th>P</th>
                      <th>PKT</th>
                      <th>Sety</th>
                    </tr>
                  </thead>

                  <tbody>
                    ${standingsHtml}
                  </tbody>
                </table>
              </div>
            </section>
          `
          : `
            <section class="panel">
              <div class="section-title">
                <h2>Terminarz</h2>

                <label>
                  Kolejka
                  <select id="round">
                    ${rounds.map(n => `
                      <option
                        value="${n}"
                        ${round === n ? 'selected' : ''}
                      >
                        ${n}
                      </option>
                    `).join('')}
                  </select>
                </label>
              </div>

              <p class="round-dates">
                📅 Termin kolejki:
                <strong>${roundDates(round)}</strong>
              </p>

              <div class="matches">
                ${matchesHtml}
              </div>
            </section>
          `
      }

      <footer>
        🎾 Liga Tenisowa Kobiet ·
        Dostęp tylko dla zaproszonych osób
      </footer>
    </main>

    <div id="modal"></div>
  `;

  // Przyciski i zdarzenia
  document.querySelector('#admin-login')
    ?.addEventListener('click', () => {
      showAdminLogin = true;
      render();
    });

  document.querySelector('#logout')
    ?.addEventListener('click', signOut);

  document.querySelector('#my-refresh, #admin-refresh')?.addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await load({ refresh: true });
    } finally {
      button.disabled = false;
    }
  });
  document.querySelector('#league-push-controls')?.addEventListener('click', event => {
    const button = event.target.closest('[data-push-action]');
    if (button) togglePush(button.dataset.pushAction);
  });
  document.querySelector('#my-notifications')?.addEventListener('click', () => {
    document.querySelector('#my-updates')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  document.querySelectorAll('[data-tab]')
    .forEach(b => {
      b.onclick = () => {
        tab = b.dataset.tab;
        notice = '';
        render();
      };
    });
  if (admin && (tab === 'registrations' || tab === 'admin')) {
    loadRegistrationRequests();
  }
  document.querySelectorAll('[data-admin-category]').forEach(button => {
    button.onclick = () => {
      if (!admin || tab !== 'admin') return;
      adminCategory = button.dataset.adminCategory;
      render();
      // Retain focus after the local filter redraw.
      document.querySelector(`[data-admin-category="${adminCategory}"]`)?.focus({ preventScroll: true });
    };
  });
  document.querySelectorAll('[data-admin-round]').forEach(button => {
    button.onclick = () => {
      if (!admin) return;
      const n = Number(button.dataset.adminRound);
      if (!matches.some(m => Number(m.round) === n)) return;
      round = n;
      tab = 'matches';
      render();
    };
  });
  document.querySelectorAll('[data-quick-walkover]').forEach(button => {
    button.onclick = () => editMatch(button.dataset.quickWalkover, true);
  });
  document.querySelector('#round')
    ?.addEventListener('change', e => {
      round = Number(e.target.value);
      render();
    });

  document.querySelectorAll('[data-edit]')
    .forEach(b => {
      b.onclick = () => editMatch(b.dataset.edit);
    });
  document.querySelectorAll('[data-propose]')
    .forEach(b => {
      b.onclick = () => proposeMatch(b.dataset.propose);
    });
   const proposalActions = [
    {
      attr: 'approve',
      rpc: 'approve_match_result',
      question: 'Czy na pewno zatwierdzasz ten wynik?',
      success: 'Wynik został zatwierdzony.'
    },
    {
      attr: 'reject',
      rpc: 'reject_match_result',
      question: 'Czy na pewno odrzucasz ten wynik?',
      success: 'Wynik został zakwestionowany.'
    },
    {
      attr: 'cancel',
      rpc: 'cancel_match_proposal',
      question: 'Czy na pewno wycofujesz zgłoszenie?',
      success: 'Zgłoszenie zostało wycofane.'
    }
  ];

  proposalActions.forEach(action => {
    document
      .querySelectorAll(`[data-${action.attr}]`)
      .forEach(b => {
        b.onclick = async () => {
          if (!window.confirm(action.question)) return;

          b.disabled = true;

          try {
            const { error } = await db.rpc(action.rpc, {
              p_proposal_id: b.dataset[action.attr]
            });

            if (error) {
              window.alert(error.message);
              return;
            }

            window.alert(action.success);
            await load();
          } catch (error) {
            window.alert(error.message);
          } finally {
            b.disabled = false;
          }
        };
      });
  }); document.querySelectorAll('[data-player]')
    .forEach(b => {
      b.onclick = () =>
        showPlayerProfile(b.dataset.player);
    });
}

// ========================================
// LOGOWANIE
// ========================================


async function authenticate(e) {
  e.preventDefault();

  const fd = new FormData(e.target);
  const email = String(fd.get('email') || '').trim();
  const password = String(fd.get('password') || '');

  if (authMode === 'register') {
    const confirmPassword = String(
      fd.get('confirmPassword') || ''
    );

    if (password.length < 8) {
      window.alert('Hasło musi mieć minimum 8 znaków.');
      return;
    }

    if (password !== confirmPassword) {
      window.alert('Podane hasła nie są identyczne.');
      return;
    }

    const res = await db.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: location.origin
      }
    });

    if (res.error) {
      window.alert(res.error.message);
      return;
    }

    authMode = 'login';
    notice = 'Sprawdź pocztę i potwierdź adres e-mail.';
    render();
    return;
  }

  const res = authMode === 'login'
    ? await db.auth.signInWithPassword({
        email,
        password
      })
    : await db.auth.resetPasswordForEmail(email, {
        redirectTo: location.origin
      });

  notice = res.error
    ? res.error.message
    : authMode === 'reset'
      ? 'Sprawdź pocztę i otwórz link do ustawienia hasła.'
      : 'Zalogowano.';

  if (!res.error && authMode === 'login') {
    showAdminLogin = false;
    await load();
  } else {
    render();
  }
}


// ========================================
// POBIERANIE DANYCH Z SUPABASE
// ========================================

async function load({ refresh = false, background = false } = {}) {
  if (recoveringPassword) return;
  const sequence = ++loadSequence;
  loadingData = true;
  try {
    const s = await db.auth.getSession();
    if (sequence !== loadSequence || recoveringPassword) return;
    if (s.error) throw s.error;
    const nextSession = s.data.session;
    const userId = nextSession?.user?.id ?? null;

    const [p, m, a, prop, account] = await Promise.all([
      db.from('players').select('id,name').order('id'),
      db.from('matches').select('id,round,player_a,player_b,s1,s2,st,walkover,walkover_winner'),
      userId ? db.rpc('is_league_admin') : Promise.resolve({ data: false }),
      userId ? db.from('match_proposals')
        .select('id,match_id,submitted_by,s1,s2,st,status')
        .in('status', ['pending', 'rejected']) : Promise.resolve({ data: [] }),
      userId ? db.from('player_accounts').select('player_id')
        .eq('user_id', userId).maybeSingle() : Promise.resolve({ data: null })
    ]);
    if (sequence !== loadSequence || recoveringPassword) return;

    // Don't erase successful results or close an open form on refresh failure.
    if (refresh && (p.error || m.error || a.error || prop.error || account.error)) {
      throw p.error || m.error || a.error || prop.error || account.error;
    }

    const nextAdmin = !a.error && a.data === true;
    const nextPlayer = !account.error && account.data?.player_id != null
      ? Number(account.data.player_id) : null;
    const nextPlayers = p.data || [];
    const nextMatches = m.data || [];
    const nextProposals = prop.error ? [] : prop.data || [];

    // Ask only for approved players' own contacts. If WhatsApp is unavailable,
    // the standings, forms and other league features remain usable.
    const nextContacts = new Map();
    let contactError = false;
    if (userId && !a.error && !nextAdmin && !account.error && nextPlayer !== null) {
      try {
        const { data: contacts, error } = await db.rpc('get_my_whatsapp_contacts');
        if (error) {
          contactError = true;
        } else {
          const ownIds = new Set(nextMatches.filter(game =>
            [Number(game.player_a), Number(game.player_b)].includes(nextPlayer)
            && game.walkover !== true
            && [game.s1, game.s2, game.st].every(value => value == null)
          ).map(game => String(game.id)));
          for (const contact of Array.isArray(contacts) ? contacts : []) {
            const id = String(contact.match_id);
            const number = contact.whatsapp_number;
            if (ownIds.has(id) && typeof number === 'string' && /^[1-9][0-9]{7,14}$/.test(number)) {
              nextContacts.set(id, number);
            }
          }
        }
      } catch {
        contactError = true;
      }
    }
    if (sequence !== loadSequence || recoveringPassword) return;

    // An automatic refresh should not interrupt navigation, forms or submissions.
    if (refresh && (
      !isActiveDashboard() || userId !== loadedUserId ||
      document.hidden || document.querySelector('#modal')?.children.length ||
      (background && document.querySelector('.my-dashboard button:disabled'))
    )) return;

    const changed = JSON.stringify([nextPlayers, nextMatches, nextProposals, nextAdmin, nextPlayer, [...nextContacts].sort(), contactError])
      !== JSON.stringify([players, matches, proposals, admin, currentPlayerId, [...whatsappContacts].sort(), whatsappUnavailable]);
    const newIdentity = userId !== loadedUserId ||
      nextPlayer !== currentPlayerId || nextAdmin !== admin;

    session = nextSession;
    loadedUserId = userId;
    players = nextPlayers;
    matches = nextMatches;
    proposals = nextProposals;
    whatsappContacts = nextContacts;
    whatsappUnavailable = contactError;
    admin = nextAdmin;
    currentPlayerId = nextPlayer;
    adminDataComplete = Boolean(admin && !p.error && !m.error && !prop.error);

    if (newIdentity) {
      resetPushState();
      tab = admin ? 'admin' : isPlayer() ? 'mine' : 'table';
      adminCategory = 'overdue';
      round = 1;
    }
    const error = p.error || m.error || a.error || prop.error || account.error;
    notice = error ? 'Nie udało się pobrać części danych: ' + error.message : (refresh ? notice : '');
    if (prop.error) console.error('Błąd pobierania zgłoszeń:', prop.error);
    const hadRefreshError = Boolean(dashboardRefreshError);
    dashboardRefreshError = '';

    const dashboardDay = new Intl.DateTimeFormat('pl-PL', {
      timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
    const dayChanged = dashboardDay !== lastDashboardDay;
    lastDashboardDay = dashboardDay;
    const pushMatch = !p.error && !m.error ? followPushLink() : false;
    if (!background || changed || newIdentity || hadRefreshError || dayChanged || pushMatch !== false) render();
    focusPushMatch(pushMatch);
    if (isPlayer() && (!background || newIdentity)) inspectPush();
  } catch (error) {
    if (sequence !== loadSequence || recoveringPassword) return;
    console.error('Błąd pobierania danych:', error);
    if (refresh) {
      dashboardRefreshError = 'Nie udało się odświeżyć danych. Spróbuj ponownie.';
      if (isActiveDashboard() && !document.hidden &&
          !document.querySelector('#modal')?.children.length &&
          (!background || !document.querySelector('.my-dashboard button:disabled'))) render();
    } else {
      notice = 'Nie udało się pobrać danych: ' + (error.message || 'Błąd połączenia');
      render();
    }
  } finally {
    if (sequence === loadSequence) loadingData = false;
  }
}

// ========================================
// PROFIL ZAWODNICZKI
// ========================================

function showPlayerProfile(id) {
  const player = standings().find(
    p => Number(p.id) === Number(id)
  );

  if (!player) return;

  const games = matches
    .filter(m =>
      Number(m.player_a) === Number(id) ||
      Number(m.player_b) === Number(id)
    )
    .sort((a, b) =>
      Number(a.round) - Number(b.round)
    );

  const played = games.filter(m => result(m));
  const upcoming = games.filter(m => !result(m));

  const gameHtml = m => {
    const isHome =
      Number(m.player_a) === Number(id);

    const opponent = byId(
      isHome ? m.player_b : m.player_a
    );

    const outcome = result(m);

    const won = outcome &&
      Number(outcome.winner) === Number(id);

    const status = outcome
      ? won ? 'Wygrana' : 'Przegrana'
      : 'Do rozegrania';

    const colorClass = outcome
      ? won ? 'profile-win' : 'profile-loss'
      : '';

    return `
      <div class="profile-match ${colorClass}">
        <div>
          <strong>Kolejka ${esc(m.round)}</strong>
          · ${esc(opponent)}
        </div>

        <div class="profile-match-meta">
          ${isHome ? 'Gospodyni' : 'Gościni'}
          · ${esc(roundDates(Number(m.round)))}
          · ${status}
        </div>

        <div class="profile-match-score">
          ${esc(scoreText(m))}
        </div>
      </div>
    `;
  };

  const modal = document.querySelector('#modal');

  modal.innerHTML = `
    <div class="overlay" id="profile-overlay">
      <section
        class="dialog profile-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-title"
      >
        <div class="profile-heading">
          <h2 id="profile-title">
            ${esc(player.name)}
          </h2>

          <button
            type="button"
            class="outline"
            id="close-profile"
          >
            Zamknij
          </button>
        </div>

        <div class="profile-stats">
          <div>
            <strong>${player.played}</strong>
            <span>Mecze</span>
          </div>

          <div>
            <strong>${player.wins}</strong>
            <span>Wygrane</span>
          </div>

          <div>
            <strong>${player.losses}</strong>
            <span>Przegrane</span>
          </div>

          <div>
            <strong>${player.points}</strong>
            <span>Punkty</span>
          </div>
        </div>

        <h3>Rozegrane (${played.length})</h3>

        ${
          played.length
            ? played.map(gameHtml).join('')
            : '<p class="hint">Brak rozegranych meczów.</p>'
        }

        <h3>Do rozegrania (${upcoming.length})</h3>

        ${
          upcoming.length
            ? upcoming.map(gameHtml).join('')
            : '<p class="hint">Brak oczekujących meczów.</p>'
        }
      </section>
    </div>
  `;

  document.querySelector('#close-profile').onclick =
    () => {
      modal.innerHTML = '';
    };

  document.querySelector('#profile-overlay').onclick =
    e => {
      if (e.target.id === 'profile-overlay') {
        modal.innerHTML = '';
      }
    };
}

// ========================================
// PANEL ADMINISTRATORA
// WYNIKI I WALKOWERY
// ========================================
function proposeMatch(id) {
  const m = matches.find(
    x => String(x.id) === String(id)
  );

  if (!m || !isPlayer() || result(m) || activeProposal(m)) return;

  if (
    currentPlayerId !== Number(m.player_a) &&
    currentPlayerId !== Number(m.player_b)
  ) return;

  const modal = document.querySelector('#modal');

  modal.innerHTML = `
    <div class="overlay">
      <form class="dialog" id="proposal-form">
        <h2>Zgłoś wynik meczu</h2>

        <p>
          ${esc(byId(m.player_a))} —
          ${esc(byId(m.player_b))}
        </p>

        <p class="hint">
          Wpisz wynik z perspektywy gospodyni.
          Zgłoszenie nie zmienia od razu oficjalnego wyniku.
        </p>

        <label>Set 1
          <input name="s1" placeholder="6:4" required />
        </label>

        <label>Set 2
          <input name="s2" placeholder="6:4" required />
        </label>

        <label>Super tie-break (przy 1:1)
          <input name="st" placeholder="10:8" disabled />
        </label>

        <p id="proposal-error" class="error"></p>

        <div class="actions">
          <button type="button" class="outline" id="proposal-cancel">
            Anuluj
          </button>
          <button type="submit">
            Zgłoś wynik
          </button>
        </div>
      </form>
    </div>
  `;

  const form = document.querySelector('#proposal-form');
  const s1 = form.elements.namedItem('s1');
  const s2 = form.elements.namedItem('s2');
  const st = form.elements.namedItem('st');

  const errorBox = document.querySelector('#proposal-error');

  const updateTieBreak = () => {
    const a = parseSet(s1.value);
    const b = parseSet(s2.value);

    const needed = Boolean(
      a && b &&
      a[0] !== a[1] &&
      b[0] !== b[1] &&
      (a[0] > a[1]) !== (b[0] > b[1])
    );

    st.disabled = !needed;
    st.required = needed;

    if (!needed) st.value = '';
  };

  s1.addEventListener('input', updateTieBreak);
  s2.addEventListener('input', updateTieBreak);

  document.querySelector('#proposal-cancel').onclick = () => {
    modal.innerHTML = '';
  };

  form.onsubmit = async e => {
    e.preventDefault();
    errorBox.textContent = '';

    const a = parseSet(s1.value);
    const b = parseSet(s2.value);
    const t = parseSet(st.value);

    const data = {
      s1: a ? a.join(':') : null,
      s2: b ? b.join(':') : null,
      st: t ? t.join(':') : null
    };

    if (!result({
      ...m,
      ...data,
      walkover: false,
      walkover_winner: null
    })) {
      errorBox.textContent = 'Sprawdź poprawność wyniku.';
      return;
    }

    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;

    const { error } = await db.rpc('submit_match_result', {
      p_match_id: String(m.id),
      p_s1: data.s1,
      p_s2: data.s2,
      p_st: data.st
    });

    if (error) {
      errorBox.textContent = error.message;
      submit.disabled = false;
      return;
    }

    modal.innerHTML = '';
    await load();
    notice = 'Wynik został zgłoszony.';
    render();
  };
}
function editMatch(id, preferWalkover = false) {
  if (!admin) return;

  const m = matches.find(
    x => String(x.id) === String(id)
  );

  if (!m) return;
  const startWalkover = Boolean(m.walkover || preferWalkover);

  const modal = document.querySelector('#modal');

  modal.innerHTML = `
    <div class="overlay">
      <form class="dialog" id="result-form">
        <h2>Wynik meczu</h2>

        <p>
          ${esc(byId(m.player_a))}
          —
          ${esc(byId(m.player_b))}
        </p>

        <label>
          Rodzaj wyniku
          <select name="result_type" id="result-type">
            <option
              value="normal"
              ${!startWalkover ? 'selected' : ''}
            >
              Zwykły wynik
            </option>

            <option
              value="walkover"
              ${startWalkover ? 'selected' : ''}
            >
              Walkower
            </option>
          </select>
        </label>

        <div
          id="walkover-fields"
          style="display:${startWalkover ? 'block' : 'none'}"
        >
          <label>
            Zwyciężczyni walkowera

            <select name="walkover_winner">
              <option value="">
                Wybierz zawodniczkę
              </option>

              <option
                value="${esc(m.player_a)}"
                ${
                  m.walkover_winner != null &&
                  Number(m.walkover_winner) === Number(m.player_a)
                    ? 'selected'
                    : ''
                }
              >
                ${esc(byId(m.player_a))}
              </option>

              <option
                value="${esc(m.player_b)}"
                ${
                  m.walkover_winner != null &&
                  Number(m.walkover_winner) === Number(m.player_b)
                    ? 'selected'
                    : ''
                }
              >
                ${esc(byId(m.player_b))}
              </option>
            </select>
          </label>

          <p class="hint">
            Zwyciężczyni otrzyma 3 punkty,
            przegrana -1 punkt.
            Walkower liczy się jako 2:0 w setach.
          </p>
        </div>

        <div id="normal-fields">
          <p class="hint">
            Zapisuj wynik z perspektywy gospodyni,
            np. 6:4. Przy remisie 1:1 podaj
            super tie-break, np. 10:8.
            Możesz również użyć myślnika.
          </p>

          ${
            [
              ['s1', 'Set 1'],
              ['s2', 'Set 2'],
              ['st', 'Super tie-break (przy 1:1)']
            ].map(([field, label]) => `
              <label>
                ${label}
                <input
                  name="${field}"
                  value="${esc(m[field] || '')}"
                  placeholder="${
                    field === 'st' ? '10:8' : '6:4'
                  }"
                >
              </label>
            `).join('')
          }
        </div>

        <p id="form-error" class="error"></p>

        <div class="actions">
          <button
            type="button"
            class="outline"
            id="cancel"
          >
            Anuluj
          </button>

          <button type="submit" id="save-result">
            Zapisz wynik
          </button>
        </div>
      </form>
    </div>
  `;

  const form = document.querySelector('#result-form');
  const s1 = form.elements.namedItem('s1');
  const s2 = form.elements.namedItem('s2');
  const st = form.elements.namedItem('st');

  const resultType =
    form.elements.namedItem('result_type');

  const walkoverWinner =
    form.elements.namedItem('walkover_winner');

  const walkoverFields =
    document.querySelector('#walkover-fields');

  const normalFields =
    document.querySelector('#normal-fields');

  const errorBox =
    document.querySelector('#form-error');

  const saveButton =
    document.querySelector('#save-result');

  // Obsługa super tie-breaka
  const updateSuperTieBreak = () => {
    if (resultType.value === 'walkover') {
      st.disabled = true;
      st.required = false;
      return;
    }

    const a = parseSet(s1.value);
    const b = parseSet(s2.value);

    const needed = Boolean(
      a && b &&
      a[0] !== a[1] &&
      b[0] !== b[1] &&
      (a[0] > a[1]) !== (b[0] > b[1])
    );

    st.disabled = !needed;
    st.required = needed;

    if (!needed) st.value = '';
  };

  // Przełączanie zwykły wynik / walkower
  const updateResultType = () => {
    const isWalkover =
      resultType.value === 'walkover';

    walkoverFields.style.display =
      isWalkover ? 'block' : 'none';

    normalFields.style.display =
      isWalkover ? 'none' : 'block';

    s1.disabled = isWalkover;
    s2.disabled = isWalkover;
    st.disabled = isWalkover;

    walkoverWinner.disabled = !isWalkover;
    walkoverWinner.required = isWalkover;

    if (!isWalkover) {
      updateSuperTieBreak();
    } else {
      st.required = false;
    }
  };

  s1.addEventListener(
    'input',
    updateSuperTieBreak
  );

  s2.addEventListener(
    'input',
    updateSuperTieBreak
  );

  resultType.addEventListener(
    'change',
    updateResultType
  );

  updateResultType();

  // Anulowanie
  document.querySelector('#cancel').onclick = () => {
    modal.innerHTML = '';
  };

  // Zapisywanie
  form.onsubmit = async e => {
    e.preventDefault();

    errorBox.textContent = '';

    const isWalkover =
      resultType.value === 'walkover';

    let data;

    if (isWalkover) {
      const selected = walkoverWinner.value;

      if (
        !selected ||
        ![String(m.player_a), String(m.player_b)]
          .includes(selected)
      ) {
        errorBox.textContent =
          'Wybierz zwyciężczynię walkowera.';
        return;
      }

      data = {
        s1: null,
        s2: null,
        st: null,
        walkover: true,
        walkover_winner: Number(selected)
      };
    } else {
      const sets = Object.fromEntries(
        ['s1', 's2', 'st'].map(k => {
          const raw = String(
            form.elements.namedItem(k).value || ''
          ).trim();

          const parsed = raw ? parseSet(raw) : null;

          return [
            k,
            parsed
              ? `${parsed[0]}:${parsed[1]}`
              : raw || null
          ];
        })
      );

      if (
        Object.values(sets).some(
          v => v && !parseSet(v)
        )
      ) {
        errorBox.textContent =
          'Wpisz wyniki w formacie 6:4 lub 6-4.';
        return;
      }

      data = {
        ...sets,
        walkover: false,
        walkover_winner: null
      };

      const hasAnySet = Object.values(sets)
        .some(Boolean);

      if (hasAnySet && !result({
        ...m,
        ...data
      })) {
        errorBox.textContent =
          'Podaj dwa rozstrzygnięte sety oraz ' +
          'super tie-break tylko przy wyniku 1:1. ' +
          'Aby usunąć wynik, wyczyść wszystkie pola.';
        return;
      }
    }

    // Ostateczna kontrola wyniku
    if (!result({ ...m, ...data })) {
      if (
        isWalkover ||
        data.s1 ||
        data.s2 ||
        data.st
      ) {
        errorBox.textContent =
          'Nieprawidłowy wynik meczu.';
        return;
      }
    }

    saveButton.disabled = true;
    saveButton.textContent = 'Zapisywanie...';

    try {
      const { error } = await db
        .from('matches')
        .update(data)
        .eq('id', m.id);

      if (error) {
        errorBox.textContent = error.message;
        return;
      }

      modal.innerHTML = '';

      await load();

      notice = isWalkover
        ? 'Walkower został zapisany.'
        : 'Wynik został zapisany.';

      render();
    } catch (err) {
      errorBox.textContent =
        err?.message || 'Nie udało się zapisać wyniku.';
    } finally {
      saveButton.disabled = false;
      saveButton.textContent = 'Zapisz wynik';
    }
  };
}

// ========================================
// URUCHOMIENIE APLIKACJI
// ========================================

async function setup() {
  db.auth.onAuthStateChange((event, newSession) => {
    if (event === 'PASSWORD_RECOVERY') {
      loadSequence++;
      loadingData = false;
      recoveringPassword = true;
      whatsappContacts = new Map();
      whatsappUnavailable = false;
      session = newSession;
      setTimeout(showPasswordForm, 0);
    } else if (event === 'SIGNED_IN' && newSession &&
               !recoveringPassword && newSession.user.id !== loadedUserId) {
      if (loadedUserId && newSession.user.id !== loadedUserId) {
        clearPrivateState();
        setTimeout(() => { render(); load(); }, 0);
      } else {
        setTimeout(() => {
          if (!recoveringPassword && newSession.user.id !== loadedUserId && !loadingData) load();
        }, 0);
      }
    } else if (event === 'SIGNED_OUT') {
      const wasPlayer = isPlayer();
      if (wasPlayer) setTimeout(async () => {
        if (session) return;
        try {
          const reg = await navigator.serviceWorker?.getRegistration('/');
          const sub = await reg?.pushManager?.getSubscription();
          if (!session && sub) await sub.unsubscribe();
          if (!session && reg) for (const n of await reg.getNotifications()) n.close();
        } catch {}
      }, 0);
      clearPrivateState();
      setTimeout(render, 0);
    }
  });

  // Manifest and touch icon are also linked in the document head.
  for (const [rel, href] of [['manifest', '/manifest.webmanifest'], ['apple-touch-icon', '/apple-touch-icon.png']]) {
    if (!document.querySelector(`link[rel="${rel}"]`)) {
      const link = document.createElement('link');
      link.rel = rel;
      link.href = href;
      document.head.append(link);
    }
  }
  await load();
  window.addEventListener('focus', () => { if (isPlayer()) inspectPush(); });
  // Refresh only the visible personal panel; do not overwrite an open result form.
  setInterval(() => {
    if (!recoveringPassword && !loadingData && isPlayer() && tab === 'mine' &&
        !document.hidden && !document.querySelector('#modal')?.children.length &&
        !document.querySelector('.my-dashboard button:disabled')) {
      load({ refresh: true, background: true });
    }
  }, 60000);
}


// ========================================
// ZMIANA HASŁA
// ========================================

function showPasswordForm() {
  app.innerHTML = `
    <main class="auth-wrap">
      <form class="auth-card" id="password-form">
        <h1>Ustaw hasło</h1>

        <p>
          Ustaw hasło do konta Ligi Tenisowej.
        </p>

        <label>
          Nowe hasło
          <input
            name="password"
            type="password"
            minlength="8"
            required
            autocomplete="new-password"
          >
        </label>

        <button type="submit">
          Zapisz hasło
        </button>

        <p
          class="message"
          id="password-message"
        ></p>
      </form>
    </main>
  `;

  document.querySelector('#password-form').onsubmit =
    async e => {
      e.preventDefault();

      const password = new FormData(e.target)
        .get('password');

      const { error } = await db.auth.updateUser({
        password
      });

      if (error) {
        document.querySelector(
          '#password-message'
        ).textContent = error.message;
        return;
      }

      history.replaceState(
        {},
        '',
        location.pathname
      );

      recoveringPassword = false;
      notice = 'Hasło ustawione.';
      await load();
    };
}

setup();
