import { createClient } from '@supabase/supabase-js';
import './platform.css';
import { mountCompetition } from './competition.js';

/**
 * Punkt wejścia platformy. Stary moduł main.js pozostaje nietknięty.
 * Każdy ekran ma tylko jednego klienta Supabase; przejście jest zwykłą nawigacją.
 * Identyfikator, scope i start_url PWA oraz service worker pozostają bez zmian.
 */
const app = document.querySelector('#app');
const params = new URLSearchParams(location.search);
const section = params.get('section');
const detailId = params.get('tournament');
const editing = params.get('edit');
const filter = params.get('filter') || 'upcoming';
const validId = val => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]);
const statusNames = { draft:'Szkic', open:'Zapisy otwarte', closed:'Zapisy zamknięte', running:'W trakcie', finished:'Zakończony', cancelled:'Odwołany' };
const categoryNames = { women:'Kobiety', men:'Mężczyźni', mixed:'Mikst', open:'Open' };
const formatNames = { singles:'Singiel', doubles:'Debel' };
const entryNames = { pending:'Do zatwierdzenia', confirmed:'Zatwierdzone', rejected:'Odrzucone' };
const transitions = {
  draft:['draft','open'],
  open:['open','closed','cancelled'],
  closed:['closed','open','running','cancelled'],
  running:['running','finished','cancelled'],
  finished:['finished'], cancelled:['cancelled']
};
let db, session = null, isAdmin = false, tournaments = [], counts = new Map(), entries = [];
let entriesError = false, countError = false, authError = false;

function link(part, extra = {}) {
  const q = new URLSearchParams({section:part, ...extra});
  return '/?' + q.toString();
}
function tournamentLink(id, extra = {}) {
  return link('turnieje', {tournament:id, ...extra});
}
function isAuthCallback() {
  const hash = new URLSearchParams(location.hash.slice(1));
  return ['code','token_hash','access_token','refresh_token','error','error_code','type']
    .some(k => params.has(k) || hash.has(k));
}
function directLeague() {
  return section === 'liga' || params.has('match') || isAuthCallback();
}
function navigation(active) {
  return `<nav class="ts-nav" aria-label="Nawigacja Tenis Świerczewo">
    <div class="ts-nav-inner">
      <a class="ts-brand" href="${link('home')}"><span class="ts-brand-dot" aria-hidden="true">🎾</span> Tenis <strong>Świerczewo</strong></a>
      <div class="ts-nav-links">
        ${[['home','Start'],['liga','Liga'],['turnieje','Turnieje']].map(([key,label]) =>
          `<a href="${link(key)}" ${active === key ? 'aria-current="page"' : ''}>${label}</a>`
        ).join('')}
      </div>
    </div>
  </nav>`;
}
async function league() {
  // Auth callback obsługuje dokładnie stary main.js. Nie wyświetlamy na nim
  // dodatkowej nawigacji, żeby nie kusić użytkownika do wyjścia przy ustawianiu hasła.
  if (!isAuthCallback()) app.insertAdjacentHTML('beforebegin', navigation('liga'));
  await import('./main.js');
}
function shell(content, active = 'turnieje') {
  document.body.classList.add('ts-portal');
  app.innerHTML = navigation(active) + `<main class="ts-main">${content}</main>
    <footer class="ts-footer">Tenis Świerczewo <span>·</span> Liga i turnieje</footer>`;
}
function home() {
  document.title = 'Tenis Świerczewo';
  shell(`<section class="ts-hero">
    <div class="ts-hero-copy">
      <span class="ts-overline">TENIS ŚWIERCZEWO</span>
      <h1>Spotkajmy się<br>na korcie.</h1>
      <p>Liga, turnieje i wspólna sportowa rywalizacja.</p>
      <div class="ts-hero-actions"><a class="ts-button ts-button-light" href="${link('turnieje')}">Zobacz turnieje <span aria-hidden="true">↗</span></a>
      <a class="ts-button ts-button-ghost" href="${link('liga')}">Przejdź do ligi</a></div>
    </div>
    <div class="ts-court" aria-hidden="true"><div class="ts-court-lines"><i></i><b></b><em></em></div><div class="ts-court-ball"></div></div>
  </section>
  <section class="ts-home-modules" aria-label="Rozgrywki">
    <a class="ts-module ts-module-league" href="${link('liga')}">
      <span class="ts-module-icon" aria-hidden="true">🎾</span>
      <div><h2>Liga tenisowa kobiet</h2><p>Moje mecze, tabela, terminarz i wyniki.</p></div>
      <span class="ts-module-arrow" aria-hidden="true">→</span>
    </a>
    <a class="ts-module ts-module-tour" href="${link('turnieje')}">
      <span class="ts-module-icon" aria-hidden="true">🏆</span>
      <div><h2>Turnieje</h2><p>Zobacz rozgrywki i zapisz się na turniej.</p></div>
      <span class="ts-module-arrow" aria-hidden="true">→</span>
    </a>
  </section>
  <div class="ts-home-note">${session ? 'Masz już konto ligowe? Twój dotychczasowy panel jest dostępny w zakładce Liga.' : 'Na turnieje możesz zapisać się bez zakładania konta.'}</div>`, 'home');
}
function errorScreen(message) {
  shell(`<section class="ts-panel ts-empty"><h1>Nie udało się wczytać turniejów</h1>
    <p>${esc(message)}</p><a class="ts-button" href="${link('turnieje')}">Spróbuj ponownie</a>
    <a class="ts-text-link" href="${link('liga')}">Wróć do ligi</a></section>`);
}
function dateLabel(date, time) {
  if (!date) return 'Termin do ustalenia';
  const d = new Date(date + 'T12:00:00Z');
  const label = Number.isFinite(d.getTime())
    ? new Intl.DateTimeFormat('pl-PL', {day:'numeric', month:'long', year:'numeric', timeZone:'UTC'}).format(d) : date;
  return label + (time ? ' · ' + String(time).slice(0,5) : '');
}
function pill(status) {
  return `<span class="ts-pill ts-pill-${esc(status)}">${esc(statusNames[status] || status)}</span>`;
}
function capacityLabel(t) {
  return t.format === 'doubles' ? 'par' : 'miejsc';
}
function countFor(t) {
  return counts.has(t.id) ? counts.get(t.id) : null;
}
function capacityView(t) {
  const n = countFor(t);
  if (n === null) return `<div class="ts-capacity"><span>Limit: ${esc(t.capacity)} ${capacityLabel(t)}</span></div>`;
  return `<div class="ts-capacity"><div class="ts-capacity-label"><span>${esc(n)} / ${esc(t.capacity)} ${t.format === 'doubles' ? 'par' : 'miejsc'}</span><span>${esc(Math.max(0, t.capacity - n))} wolnych</span></div>
    <div class="ts-progress" role="progressbar" aria-label="Zatwierdzone zgłoszenia" aria-valuenow="${Math.min(n,t.capacity)}" aria-valuemin="0" aria-valuemax="${esc(t.capacity)}"><span style="width:${Math.min(100, n/t.capacity*100)}%"></span></div></div>`;
}
function tournamentCard(t) {
  return `<article class="ts-tournament-card">
    <div class="ts-card-top"><span class="ts-card-sport" aria-hidden="true">${t.format === 'doubles' ? '🎾🎾' : '🎾'}</span>${pill(t.status)}</div>
    <div class="ts-card-meta">${esc(categoryNames[t.category])} · ${esc(formatNames[t.format])}</div>
    <h2><a href="${tournamentLink(t.id)}">${esc(t.title)}</a></h2>
    <p class="ts-event-meta">📅 ${esc(dateLabel(t.event_date,t.event_time))}<br>📍 ${esc(t.venue)}</p>
    ${capacityView(t)}
    <a class="ts-button ts-button-block" href="${tournamentLink(t.id)}">${t.status==='open' ? 'Szczegóły i zapisy' : 'Zobacz turniej'} <span aria-hidden="true">→</span></a>
  </article>`;
}
function listPage() {
  document.title = 'Turnieje · Tenis Świerczewo';
  const filters = [['upcoming','Nadchodzące'],['running','W trakcie'],['archive','Archiwum']];
  if (isAdmin) filters.push(['draft','Szkice']);
  const selected = filters.some(f => f[0]===filter) ? filter : 'upcoming';
  const groups = {upcoming:['open','closed'],running:['running'],archive:['finished','cancelled'],draft:['draft']};
  let visible = tournaments.filter(t => groups[selected].includes(t.status));
  if (selected === 'archive') visible = visible.slice().reverse();
  const empty = {upcoming:'Nie ma jeszcze nadchodzących turniejów.',running:'Obecnie żaden turniej nie trwa.',archive:'Nie ma jeszcze zakończonych turniejów.',draft:'Nie masz jeszcze szkiców.'};
  shell(`<div class="ts-page-head">
    <div><div class="ts-overline">TURNIEJE</div><h1>Rozgrywki turniejowe</h1><p>Zapisy i informacje o turniejach tenisowych.</p></div>
    ${isAdmin ? `<a class="ts-button" href="${link('turnieje',{edit:'new'})}">+ Nowy turniej</a>` : ''}
  </div>
  ${authError ? '<p class="ts-warning" role="status">Nie udało się sprawdzić uprawnień administratora. Odśwież stronę, jeśli zarządzasz turniejami.</p>' : ''}
  <nav class="ts-filters" aria-label="Status turniejów">${filters.map(([k,label]) => `<a href="${link('turnieje',{filter:k})}" ${k===selected?'aria-current="page"':''}>${label}</a>`).join('')}</nav>
  ${countError ? '<p class="ts-warning">Liczba zatwierdzonych miejsc jest chwilowo niedostępna.</p>' : ''}
  ${visible.length ? `<div class="ts-tournament-grid">${visible.map(tournamentCard).join('')}</div>` :
    `<div class="ts-panel ts-empty"><div class="ts-empty-icon" aria-hidden="true">🏆</div><h2>${empty[selected]}</h2>${isAdmin ? `<a class="ts-button" href="${link('turnieje',{edit:'new'})}">Utwórz turniej</a>` : '<p>Nowe rozgrywki będą widoczne tutaj po ogłoszeniu.</p>'}</div>`}`);
}
function registration(t) {
  return `<section class="ts-panel" id="ts-signup">
    <h2>Zapisz się na turniej</h2>
    <p class="ts-muted">Nie musisz mieć konta. Organizator potwierdzi Twoje zgłoszenie.</p>
    ${countFor(t)!==null && countFor(t)>=t.capacity ? '<p class="ts-warning">Wszystkie miejsca są zajęte. Nadal możesz wysłać zgłoszenie na listę rezerwową.</p>' : ''}
    <form id="ts-register" class="ts-form">
      <label>${t.format === 'doubles' ? 'Imię i nazwisko pierwszej osoby' : 'Imię i nazwisko'}<input name="name" autocomplete="name" required minlength="3" maxlength="100" placeholder="Imię i nazwisko"></label>
      ${t.format === 'doubles' ? '<label>Imię i nazwisko drugiej osoby<input name="partner" required minlength="3" maxlength="100" placeholder="Imię i nazwisko partnera / partnerki"></label>' : ''}
      <label>Numer telefonu do kontaktu<input name="phone" type="tel" inputmode="tel" autocomplete="tel" required maxlength="30" placeholder="+48 000 000 000"></label>
      <label class="ts-check"><input type="checkbox" name="contact" required><span>Potwierdzam, że organizator może skontaktować się w sprawie tego turnieju. Numer nie jest publiczny. Imię i nazwisko mogą pojawić się w opublikowanych terminarzach oraz wynikach. W przypadku debla mam zgodę drugiej osoby na podanie jej imienia i nazwiska.</span></label>
      <button class="ts-button ts-button-block" type="submit">Wyślij zgłoszenie</button>
      <p class="ts-form-message" id="ts-registration-message" role="status" aria-live="polite"></p>
    </form>
  </section>`;
}
function entryTable(t) {
  if (entriesError) return '<section class="ts-panel"><h2>Zgłoszenia</h2><p class="ts-warning">Nie udało się pobrać zgłoszeń. Odśwież stronę.</p></section>';
  const total = key => entries.filter(e => e.status===key).length;
  const canReview = ['open','closed'].includes(t.status);
  const items = entries.map(e => `<article class="ts-entry">
    <div><strong>${esc(e.full_name)}${e.partner_name?' / '+esc(e.partner_name):''}</strong>
      ${e.phone?`<a class="ts-text-link ts-phone" href="tel:${esc(e.phone)}">${esc(e.phone)}</a>`:'<span class="ts-muted">Brak telefonu</span>'}
      <span class="ts-entry-status ts-entry-${esc(e.status)}">${esc(entryNames[e.status])}</span>
    </div>
    ${canReview ? `<div class="ts-entry-actions">
      ${e.status!=='confirmed' ? `<button class="ts-small-button" type="button" data-ts-review="${esc(e.id)}" data-status="confirmed">Zatwierdź</button>` : ''}
      ${e.status!=='rejected' ? `<button class="ts-small-button ts-small-outline" type="button" data-ts-review="${esc(e.id)}" data-status="rejected">Odrzuć</button>` : ''}
      ${e.status==='rejected' ? `<button class="ts-small-button ts-small-outline" type="button" data-ts-review="${esc(e.id)}" data-status="pending">Przywróć</button>` : ''}
    </div>` : ''}
  </article>`).join('');
  return `<section class="ts-panel ts-admin-panel">
    <div class="ts-section-head"><h2>Zgłoszenia uczestników</h2><a class="ts-text-link" href="${tournamentLink(t.id)}">Odśwież</a></div>
    <div class="ts-admin-stats">
      <span><b>${total('pending')}</b>Oczekujące</span><span><b>${total('confirmed')}</b>Zatwierdzone</span><span><b>${total('rejected')}</b>Odrzucone</span>
    </div>
    <p class="ts-muted">Dane kontaktowe widoczne tylko dla administratora.${canReview?'':' Edycja listy jest zamknięta.'}</p>
    <p class="ts-form-message" id="ts-review-message" role="status"></p>
    ${items || '<p class="ts-muted">Brak zgłoszeń do tego turnieju.</p>'}
  </section>`;
}
function detailPage(t) {
  document.title = t.title + ' · Tenis Świerczewo';
  const closedMessage = {closed:'Zapisy na ten turniej zostały zamknięte.',running:'Turniej jest w trakcie rozgrywek.',finished:'Turniej zakończony.',cancelled:'Turniej został odwołany.',draft:'To szkic. Nie jest widoczny publicznie.'};
  const publicLink = location.origin + tournamentLink(t.id);
  shell(`<a class="ts-back" href="${link('turnieje')}">← Wszystkie turnieje</a>
    <section class="ts-detail-hero">
      <div class="ts-card-top"><span class="ts-overline">TURNIEJ TENISOWY</span>${pill(t.status)}</div>
      <h1>${esc(t.title)}</h1>
      <p>${esc(categoryNames[t.category])} · ${esc(formatNames[t.format])}</p>
      <div class="ts-event-facts"><span>📅 ${esc(dateLabel(t.event_date,t.event_time))}</span><span>📍 ${esc(t.venue)}</span></div>
      ${capacityView(t)}
    </section>
    <div class="ts-detail-grid">
      <section class="ts-panel"><h2>Informacje</h2>
        ${t.description ? `<p class="ts-description">${esc(t.description)}</p>` : '<p class="ts-muted">Organizator nie dodał jeszcze szczegółowych informacji.</p>'}
        <div class="ts-detail-actions">${t.status!=='draft' ? `<button class="ts-outline-button" type="button" id="ts-copy-link">Skopiuj link</button>` : ''}
        ${isAdmin ? `<a class="ts-outline-button" href="${tournamentLink(t.id,{edit:'1'})}">Edytuj turniej</a>` : ''}</div>
        <p id="ts-copy-message" class="ts-form-message" role="status"></p>
      </section>
      ${t.status==='open' ? registration(t) : `<section class="ts-panel"><h2>${esc(statusNames[t.status])}</h2><p>${esc(closedMessage[t.status])}</p></section>`}
    </div>
    ${isAdmin ? entryTable(t) : ''}
    <section class="ts-panel tc-panel" id="ts-competition" hidden></section>`);
  const copy = document.querySelector('#ts-copy-link');
  if (copy) copy.onclick = async () => {
    const message = document.querySelector('#ts-copy-message');
    try { await navigator.clipboard.writeText(publicLink); message.textContent='Link skopiowany.'; }
    catch { message.textContent=publicLink; }
  };
  document.querySelector('#ts-register')?.addEventListener('submit', event => register(event,t));
  document.querySelectorAll('[data-ts-review]').forEach(button => button.onclick = () => reviewEntry(button,t));
  void mountCompetition({root:document.querySelector('#ts-competition'),db,t,isAdmin,entries,entriesError});
}
function optionList(names, current, allowed = Object.keys(names)) {
  return allowed.map(key => `<option value="${esc(key)}" ${key===current?'selected':''}>${esc(names[key])}</option>`).join('');
}
function editPage(t) {
  const v = t || {title:'',event_date:'',event_time:'',venue:'Świerczewo',category:'women',format:'singles',capacity:12,description:'',status:'draft'};
  document.title = (t ? 'Edytuj turniej' : 'Nowy turniej') + ' · Tenis Świerczewo';
  shell(`<a class="ts-back" href="${t?tournamentLink(t.id):link('turnieje')}">← Wróć</a>
    <div class="ts-page-head"><div><h1>${t?'Edytuj turniej':'Nowy turniej'}</h1><p>Przygotuj informacje i otwórz zapisy wtedy, kiedy będziesz gotowy.</p></div></div>
    <section class="ts-panel ts-editor">
    <form class="ts-form" id="ts-editor">
      <label>Nazwa turnieju<input name="title" minlength="3" maxlength="100" value="${esc(v.title)}" required placeholder="Np. Turniej singlowy kobiet"></label>
      <div class="ts-fields"><label>Data<input name="date" type="date" value="${esc(v.event_date)}" required></label>
      <label>Godzina (opcjonalnie)<input name="time" type="time" value="${esc(String(v.event_time||'').slice(0,5))}"></label></div>
      <label>Miejsce<input name="venue" minlength="2" maxlength="100" value="${esc(v.venue)}" required></label>
      <div class="ts-fields"><label>Kategoria<select name="category">${optionList(categoryNames,v.category)}</select></label>
      <label>Format<select name="format" id="ts-format">${optionList(formatNames,v.format)}</select></label></div>
      <label><span id="ts-limit-label">${v.format==='doubles'?'Maksymalna liczba par':'Maksymalna liczba zawodników'}</span><input name="capacity" type="number" min="2" max="128" value="${esc(v.capacity)}" required></label>
      <label>Informacje dla uczestników<textarea name="description" rows="5" maxlength="2000" placeholder="Zasady, wpisowe, organizacja spotkań…">${esc(v.description)}</textarea></label>
      <label>Status<select name="status">${optionList(statusNames,v.status,t?transitions[v.status]:['draft','open'])}</select></label>
      <p class="ts-muted">Szkic jest widoczny tylko dla Ciebie. Otwarcie zapisów udostępnia turniej publicznie.</p>
      <button type="submit" class="ts-button ts-button-block">Zapisz turniej</button>
      <p class="ts-form-message" id="ts-edit-message" role="status" aria-live="polite"></p>
    </form></section>`);
  document.querySelector('#ts-format').onchange = e => {
    document.querySelector('#ts-limit-label').textContent = e.target.value==='doubles'?'Maksymalna liczba par':'Maksymalna liczba zawodników';
  };
  document.querySelector('#ts-editor').onsubmit = event => saveTournament(event,t);
}
function displayError(element, error, fallback) {
  element.classList.add('ts-message-error');
  // Znane błędy walidacji są po polsku; błędów technicznych nie ujawniamy gościom.
  const message = typeof error?.message==='string' ? error.message : '';
  element.textContent = /^(Sprawdź|Zapisy|Podaj|W singlu|Lista|Brak uprawnień|Nie można|Limit|Niedozwolona|Turniej|Nieprawidłowy|Nowy turniej|Zgłoszenie)/.test(message)
    ? message : fallback;
}
async function register(event,t) {
  event.preventDefault();
  const form = event.currentTarget, fd = new FormData(form);
  const message = document.querySelector('#ts-registration-message'), button = form.querySelector('button[type="submit"]');
  button.disabled = true; message.textContent=''; message.classList.remove('ts-message-error');
  try {
    const {error} = await db.rpc('tennis_register_entry',{
      p_tournament_id:t.id, p_full_name:String(fd.get('name')||'').trim(),
      p_partner_name:fd.get('partner') ? String(fd.get('partner')).trim() : null,
      p_phone:String(fd.get('phone')||'').trim(), p_accept_contact:fd.has('contact')
    });
    if (error) throw error;
    message.textContent='Dziękujemy! Zgłoszenie trafiło do organizatora. Jeżeli wysłałeś je już wcześniej, nie ma duplikatu.';
    form.reset();
  } catch (error) { displayError(message,error,'Nie udało się wysłać zgłoszenia. Spróbuj ponownie.'); }
  finally {button.disabled=false;}
}
async function saveTournament(event,t) {
  event.preventDefault();
  if (!isAdmin) return;
  const form=event.currentTarget, fd=new FormData(form), button=form.querySelector('button[type="submit"]');
  const message=document.querySelector('#ts-edit-message');
  const status=String(fd.get('status'));
  if (status==='open' && (!t || t.status!=='open') && !confirm('Otworzyć zapisy i opublikować turniej?')) return;
  if (['running','finished','cancelled'].includes(status) && t?.status!==status && !confirm('Zmienić status turnieju na „'+statusNames[status]+'”?')) return;
  button.disabled=true; message.textContent=''; message.classList.remove('ts-message-error');
  try {
    const {data,error}=await db.rpc('tennis_save_tournament', {
      p_id:t?.id||null, p_title:String(fd.get('title')).trim(),
      p_event_date:fd.get('date'), p_event_time:fd.get('time')||null,
      p_venue:String(fd.get('venue')).trim(), p_category:fd.get('category'), p_format:fd.get('format'),
      p_capacity:Number(fd.get('capacity')), p_description:String(fd.get('description')).trim(), p_status:status
    });
    if(error) throw error;
    if(!validId(data)) throw new Error('Invalid tournament ID');
    location.href=tournamentLink(data);
  } catch(error) {
    displayError(message,error,'Nie udało się zapisać turnieju. Sprawdź dane i spróbuj ponownie.');
    button.disabled=false;
  }
}
async function reviewEntry(button,t) {
  if(!isAdmin) return;
  const status=button.dataset.status;
  if(status==='rejected' && !confirm('Odrzucić zgłoszenie?')) return;
  const message=document.querySelector('#ts-review-message');
  const all=[...document.querySelectorAll('[data-ts-review]')];
  all.forEach(b=>b.disabled=true);
  try {
    const {error}=await db.rpc('tennis_review_entry',{p_entry_id:button.dataset.tsReview,p_status:status});
    if(error) throw error;
    await loadTournaments();
    const updated=tournaments.find(row=>row.id===t.id);
    if(!updated) throw new Error('Tournament no longer available');
    await loadEntries(updated);
    detailPage(updated);
    document.querySelector('#ts-review-message').textContent='Zapisano status zgłoszenia.';
  } catch(error) {
    displayError(message,error,'Nie udało się zapisać statusu. Odśwież stronę przed ponowną próbą.');
    all.forEach(b=>b.disabled=false);
  }
}
async function loadTournaments() {
  const [list, countResult] = await Promise.all([
    db.from('tennis_tournaments').select('id,title,event_date,event_time,venue,category,format,capacity,description,status').order('event_date'),
    db.rpc('tennis_tournament_counts')
  ]);
  if (list.error) throw list.error;
  tournaments = Array.isArray(list.data) ? list.data : [];
  countError = Boolean(countResult.error);
  counts = new Map((countResult.data||[]).map(row => [row.tournament_id,Number(row.confirmed_count)]));
}
async function loadEntries(t) {
  entries=[]; entriesError=false;
  if (!isAdmin) return;
  const response = await db.from('tennis_tournament_entries')
    .select('id,full_name,partner_name,phone,status,created_at')
    .eq('tournament_id', t.id).order('created_at');
  if(response.error) entriesError=true;
  else entries=response.data||[];
}
async function main() {
  // W tym wariancie nigdy nie inicjalizujemy dodatkowej sesji Supabase.
  if (directLeague()) return league();
  const url=import.meta.env.VITE_SUPABASE_URL, key=import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) {
    if(section==='turnieje') return errorScreen('Brak konfiguracji Supabase.');
    return location.replace(link('liga'));
  }
  db=createClient(url,key,{auth:{detectSessionInUrl:true,persistSession:true,autoRefreshToken:true}});
  const auth=await db.auth.getSession();
  session=auth.data?.session||null;
  authError=Boolean(auth.error);
  // Start z ikonki PWA lub ze starego adresu: istniejący użytkownik od razu
  // trafia do starej ligi. Jawne /?section=home pozwala otworzyć stronę główną.
  if (section !== 'home' && section !== 'turnieje' && (session || authError))
    return location.replace(link('liga'));
  if (section !== 'turnieje') return home();

  shell('<div class="ts-panel ts-empty" role="status">Wczytuję turnieje…</div>');
  if (session) {
    const role=await db.rpc('is_league_admin');
    isAdmin=role.data===true && !role.error;
    authError=authError||Boolean(role.error);
  }
  // Utrata lub zmiana sesji wyczyści prywatny widok admina. Backend także
  // ponownie sprawdza auth.uid() przy każdym odczycie i zapisie.
  const initialId=session?.user?.id||null;
  db.auth.onAuthStateChange((event,nextSession)=>{
    if (event!=='INITIAL_SESSION' && (nextSession?.user?.id||null)!==initialId) {
      entries=[]; tournaments=[]; isAdmin=false;
      app.textContent='Odświeżanie uprawnień…';
      location.reload();
    }
  });
  await loadTournaments();
  if (editing==='new' && isAdmin) return editPage(null);
  if (detailId) {
    if(!validId(detailId)) return errorScreen('Nieprawidłowy link do turnieju.');
    const t=tournaments.find(item=>item.id===detailId);
    if(!t) return errorScreen('Turniej nie istnieje lub nie został jeszcze udostępniony.');
    if(editing==='1' && isAdmin) return editPage(t);
    await loadEntries(t);
    return detailPage(t);
  }
  return listPage();
}
main().catch(error => {
  console.error('Platforma: błąd ładowania',error?.code||error?.name||'unknown');
  if (directLeague()) {
    // Nie ukrywamy istniejącego komunikatu starej ligi w przypadku jego błędu.
    if (!app.textContent.trim()) app.textContent='Nie udało się uruchomić ligi. Odśwież stronę.';
  } else errorScreen('Moduł turniejowy jest chwilowo niedostępny. Liga działa niezależnie.');
});
