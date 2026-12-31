import './competition.css';

// Moduł singla 10 osób: 2 grupy, 2 korty. Serwer wyznacza wyniki tabel i waliduje awans.
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const scores=['6:2','6:3','6:4','7:5','7:6','2:6','3:6','4:6','5:7','6:7'];
const scoreString=m=>m.score_a==null?'':m.score_a+':'+m.score_b;
const done=m=>m.score_a!=null && m.score_b!=null;
const supported=t=>t.format==='singles' && Number(t.capacity)===10;
const editable=t=>!['finished','cancelled'].includes(t.status);
const canManageEntries=t=>['draft','open','closed'].includes(t.status);
const canDraw=t=>['draft','closed'].includes(t.status);
const selectOptions=(choices,current='')=>choices.map(x=>'<option value="'+escapeHTML(x)+'"'+(x===current?' selected':'')+'>'+escapeHTML(x)+'</option>').join('');
function safeError(err,fallback) {
  const msg=String(err?.message||'');
  return /^(Brak uprawnień|Lista |Nie znaleziono|Sprawdź |Ta zawodniczka|Limit |Nie można|Najpierw|Losowanie:|Grupy |Do losowania|Wybierz |Dane się|Turniej jest|Nieprawidłowy|Mecz |Półfinały|Zapisz |Wybór półfinalistek|Nieznana)/.test(msg)?msg:fallback;
}
function actionButton(action,label,extra=''){
  return '<button type="button" class="ts-outline-button" data-competition-action="'+action+'" '+extra+'>'+escapeHTML(label)+'</button>';
}
function rules() {
  return '<div class="tc-rules"><span>10 zawodniczek</span><span>2 grupy × 5</span><span>2 korty</span><span>23 mecze</span><span>Set od 2:2</span><span>TB do 7 przy 6:6</span><span>12. punkt – złota piłka</span><span>Bez meczu o 3. miejsce</span></div>';
}
function manualEntry(t,entries) {
  if(!canManageEntries(t))return '';
  const count=entries.filter(e=>e.status==='confirmed').length;
  return `<section class="tc-subsection">
    <h3>Dodaj zawodniczkę ręcznie</h3>
    <p class="ts-muted">Nie musi zakładać konta ani korzystać z formularza zapisów. Telefon jest opcjonalny i nie jest publiczny.</p>
    ${count>=10?'<p class="ts-warning">Komplet zatwierdzonych zawodniczek.</p>':`
    <form id="tc-entry-form" class="ts-form">
      <label>Imię i nazwisko<input name="name" required minlength="3" maxlength="100" placeholder="Imię i nazwisko"></label>
      <label>Telefon (opcjonalnie)<input name="phone" type="tel" maxlength="30" placeholder="Numer do kontaktu"></label>
      <label class="ts-check"><input name="notice" type="checkbox" required><span>Uczestniczka została poinformowana o udostępnieniu imienia i nazwiska w terminarzu i wynikach po publikacji rozgrywek.</span></label>
      <button class="ts-button" type="submit">Dodaj do zatwierdzonych</button>
    </form>`}
    ${t.status==='draft'&&entries.length?`<details class="tc-remove"><summary>Usuń błędnie dodaną zawodniczkę w szkicu</summary>
      ${entries.map(e=>`<div class="tc-remove-row"><span>${escapeHTML(e.full_name)}</span><button type="button" class="ts-small-button ts-small-outline" data-remove-entry="${escapeHTML(e.id)}">Usuń</button></div>`).join('')}
    </details>`:''}
    </section>`;
}
// Rozstawienie 1–2: osobne grupy. Para 3–4: losowanie po jednej do każdej.
function randomBelow(n){
  const limit=2**32-(2**32%n), word=new Uint32Array(1);
  do { crypto.getRandomValues(word); } while(word[0]>=limit);
  return word[0]%n;
}
function shufflePlayers(ids,randomIndex=randomBelow){
  const shuffled=ids.slice();
  for(let i=shuffled.length-1;i>0;i--){
    const j=randomIndex(i+1);
    [shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]];
  }
  return shuffled;
}
function seededOrder(confirmed,seeds,randomIndex=randomBelow){
  const all=confirmed.map(e=>e.id);
  if(all.length!==10||new Set(all).size!==10||seeds.length!==4||
    new Set(seeds).size!==4||seeds.some(id=>!all.includes(id)))return null;
  const pair=shufflePlayers(seeds.slice(2),randomIndex);
  const rest=shufflePlayers(all.filter(id=>!seeds.includes(id)),randomIndex);
  return [seeds[0],pair[0],...rest.slice(0,3),seeds[1],pair[1],...rest.slice(3)];
}
function seededForm(approved){
  const options=approved.map(e=>`<option value="${escapeHTML(e.id)}">${escapeHTML(e.full_name)}</option>`).join('');
  return `<div id="tc-seeded-draw" hidden><form id="tc-seeded-form" class="ts-form">
    <h3>Losowanie z rozstawieniem</h3>
    <p class="ts-muted">Nr 1 i nr 2 rozdzielamy do różnych grup. Następnie losujemy po jednej z pary nr 3–4 do każdej grupy, a na końcu po trzy z pozostałych sześciu.</p>
    <div class="tc-groups">
      <div><h4>Rozstawienie stałe</h4>
        ${[['seed1','Nr 1 – grupa A'],['seed2','Nr 2 – grupa B']].map(([key,label])=>`<label class="tc-order-label">${label}<select name="${key}" required><option value="">Wybierz zawodniczkę</option>${options}</select></label>`).join('')}
      </div>
      <div><h4>Druga para – losowanie grup</h4>
        ${[['seed3','Nr 3'],['seed4','Nr 4']].map(([key,label])=>`<label class="tc-order-label">${label}<select name="${key}" required><option value="">Wybierz zawodniczkę</option>${options}</select></label>`).join('')}
      </div>
    </div>
    <p id="tc-seed-message" class="ts-form-message" role="status" aria-live="polite"></p>
    <button class="ts-button" type="submit">Losuj z rozstawieniem i zapisz terminarz</button>
  </form></div>`;
}
function initialPanel(t,entries,loadFailed) {
  const approved=entries.filter(e=>e.status==='confirmed');
  const ready=approved.length===10 && !loadFailed && canDraw(t);
  return `<div class="tc-title-row"><div><h2>Grupy i faza pucharowa</h2><p class="ts-muted">System 2 × 5, dwa korty, awans po 2 najlepsze osoby z grupy.</p></div></div>
    ${rules()}
    <section class="tc-subsection">
      <div class="tc-title-row"><h3>Losowanie grup</h3><span class="ts-pill">${approved.length} / 10 zatwierdzonych</span></div>
      <p class="ts-muted">${loadFailed?'Nie udało się pobrać zgłoszeń. Odśwież stronę.':!canDraw(t)?'Najpierw zamknij zapisy.':'Losowanie pozostanie prywatne do chwili publikacji rozgrywek.'}</p>
      ${ready?`<div class="tc-actions">
        <button type="button" class="ts-button" data-competition-action="draw">Losuj automatycznie (bez rozstawienia)</button>
        ${actionButton('seeded_draw','Losuj z rozstawieniem')}
        ${actionButton('manual_draw','Ustaw grupy ręcznie')}</div>
        ${seededForm(approved)}
        <div id="tc-manual-draw" hidden><form id="tc-draw-form" class="ts-form">
        <p>Wybierz kolejność w grupach; każda zawodniczka musi wystąpić dokładnie raz.</p>
        <div class="tc-groups">${['A','B'].map((g,gi)=>`<div><h3>Grupa ${g}</h3>
        ${Array.from({length:5},(_,i)=>`<label class="tc-order-label">${i+1}.<select name="p${gi*5+i}" required><option value="">Wybierz zawodniczkę</option>${approved.map(e=>`<option value="${escapeHTML(e.id)}">${escapeHTML(e.full_name)}</option>`).join('')}</select></label>`).join('')}</div>`).join('')}</div>
        <button class="ts-button" type="submit">Zapisz grupy i terminarz</button>
        </form></div>`:''}
    </section>
    ${loadFailed?'':manualEntry(t,entries)}`;
}
function standingTable(state,g,complete){
  const list=state.standings.filter(r=>r.group_code===g).sort((a,b)=>a.place-b.place||a.display_name.localeCompare(b.display_name,'pl'));
  return `<div class="tc-table-card"><h3>Grupa ${g}</h3><div class="tc-table-scroll">
    <table class="tc-table"><thead><tr><th scope="col">#</th><th scope="col">Zawodniczka</th><th scope="col" title="Mecze rozegrane">M</th><th scope="col" title="Zwycięstwa">W</th><th scope="col" title="Porażki">P</th><th scope="col" title="Gemy wygrane i przegrane">Gemy</th></tr></thead>
    <tbody>${list.map(r=>`<tr class="${complete&&r.place<=2&&Number(r.tied)===1?'tc-qualifier':''}"><td>${r.place}${Number(r.tied)>1?'*':''}</td><th scope="row">${escapeHTML(r.display_name)}</th><td>${r.played}</td><td><strong>${r.wins}</strong></td><td>${r.played-r.wins}</td><td>${r.games_for}:${r.games_against}</td></tr>`).join('')}</tbody></table>
  </div></div>`;
}
function renderMatch(state,m,admin,locked){
  const names=new Map(state.players.map(p=>[p.entry_id,p.display_name]));
  const a=names.get(m.player_a)||'Do ustalenia', b=names.get(m.player_b)||'Do ustalenia';
  const played=done(m);
  const aWins=played&&m.score_a>m.score_b;
  return `<article class="tc-match ${played?'tc-played':''}">
  <div class="tc-match-meta"><span>Kort ${m.court}</span><span>${played?'Zakończony':'Do rozegrania'}</span></div>
  <div class="tc-player ${aWins?'tc-winner':''}"><span>${escapeHTML(a)}</span><b>${played?m.score_a:'–'}</b></div>
  <div class="tc-player ${played&&!aWins?'tc-winner':''}"><span>${escapeHTML(b)}</span><b>${played?m.score_b:'–'}</b></div>
  ${admin&&!locked?`<form class="tc-score-form" data-score-key="${escapeHTML(m.match_key)}">
    <label class="tc-sr" for="tc-score-${escapeHTML(m.match_key)}">Wynik meczu ${escapeHTML(a)} – ${escapeHTML(b)}</label>
    <select id="tc-score-${escapeHTML(m.match_key)}" name="score" required><option value="">Wybierz wynik</option>${selectOptions(scores,scoreString(m))}</select>
    <button class="ts-small-button" type="submit">${played?'Zmień':'Zapisz'}</button>
    ${played?`<button type="button" class="ts-small-button ts-small-outline" data-clear-score="${escapeHTML(m.match_key)}" aria-label="Usuń wynik meczu">Wyczyść</button>`:''}
    </form>`:''}
  </article>`;
}
function schedule(state,admin,locked){
  const matches=state.matches.filter(m=>m.phase==='group');
  return `<section class="tc-subsection"><div class="tc-title-row"><h3>Terminarz grupowy</h3><span class="ts-pill">${matches.filter(done).length} / 20</span></div>
    <p class="ts-muted">Kolejność spotkań. Kort 1 – grupa A, kort 2 – grupa B. Na każdym korcie można przejść do następnego meczu po zakończeniu poprzedniego.</p>
    <div class="tc-schedule">${Array.from({length:10},(_,i)=>`<div class="tc-slot"><h4>Seria ${i+1}</h4>
    <div class="tc-pair">${matches.filter(m=>m.slot===i+1).sort((a,b)=>a.court-b.court).map(m=>renderMatch(state,m,admin,locked)).join('')}</div></div>`).join('')}</div></section>`;
}
function qualifierPicker(state) {
  const fields=[['A',1,'a1'],['A',2,'a2'],['B',1,'b1'],['B',2,'b2']];
  const choices=fields.map(([g,pos,key])=>{
    const candidates=state.standings.filter(s=>s.group_code===g&&Number(s.place)<=pos&&Number(s.place)+Number(s.tied)>pos);
    return {g,pos,key,candidates};
  });
  const ties=choices.some(v=>v.candidates.length!==1);
  return `<form id="tc-qualify-form" class="ts-form">
    <p>${ties?'Pozostał nierozstrzygnięty remis na miejscach premiowanych awansem. Wskaż kolejność według ustalonego dodatkowego rozstrzygnięcia.':'Awans zgodny z tabelami grupowymi: A1 – B2 oraz B1 – A2.'}</p>
    <div class="tc-qualifier-fields">${choices.map(v=>`<label>${v.g}${v.pos}
      <select name="${v.key}" required>${v.candidates.length!==1?'<option value="">Wybierz po rozstrzygnięciu remisu</option>':''}${v.candidates.map(c=>`<option value="${escapeHTML(c.entry_id)}">${escapeHTML(c.display_name)}</option>`).join('')}</select></label>`).join('')}</div>
    <button class="ts-button" type="submit">Utwórz półfinały</button>
  </form>`;
}
function knockout(state,t,admin,complete){
  const semi=state.matches.filter(m=>m.phase==='semi').sort((a,b)=>a.court-b.court);
  const final=state.matches.find(m=>m.phase==='final');
  const finalDone=!!final&&done(final);
  const names=new Map(state.players.map(p=>[p.entry_id,p.display_name]));
  const champion=finalDone?names.get(final.score_a>final.score_b?final.player_a:final.player_b):null;
  const runnerUp=finalDone?names.get(final.score_a>final.score_b?final.player_b:final.player_a):null;
  const third=finalDone?semi.filter(done).map(m=>names.get(m.score_a>m.score_b?m.player_b:m.player_a)):[];
  return `<section class="tc-subsection"><div class="tc-title-row"><h3>Faza pucharowa</h3><span class="ts-pill">3 mecze</span></div>
    ${semi.length===0?
      `<div class="tc-bracket"><div><span class="tc-round">Półfinały</span><div class="tc-placeholder">A1 – B2 · Kort 1</div><div class="tc-placeholder">B1 – A2 · Kort 2</div></div><div><span class="tc-round">Finał</span><div class="tc-placeholder">Zwyciężczynie półfinałów · Kort 1</div></div></div>
      ${!complete?'<p class="ts-muted">Półfinalistki zostaną ustalone po zakończeniu wszystkich spotkań grupowych.</p>':admin?qualifierPicker(state):'<p class="ts-muted">Organizator zatwierdza awans.</p>'}`
      :`<div class="tc-bracket">
        <div><span class="tc-round">Półfinały · seria 11</span>${semi.map(m=>renderMatch(state,m,admin,finalDone)).join('')}</div>
        <div><span class="tc-round">Finał · seria 12</span>${final?renderMatch(state,final,admin,false):'<div class="tc-placeholder">Oczekiwanie na zwyciężczynie półfinałów</div>'}</div>
      </div>
      ${admin && semi.every(m=>!done(m))?actionButton('reset_ko','Cofnij półfinały do korekty tabeli'):''}`}
    ${champion?`<div class="tc-champion"><span aria-hidden="true">🏆</span><div><span>Zwyciężczyni</span><strong>${escapeHTML(champion)}</strong><small>2. miejsce: ${escapeHTML(runnerUp)}</small><small>3. miejsce ex aequo: ${escapeHTML(third.join(" i "))}</small></div></div>`:''}
    ${finalDone&&admin&&state.published?'<button type="button" class="ts-button" data-competition-action="finish">Zakończ turniej</button>':''}
    <p class="ts-muted">Nie rozgrywamy meczu o 3. miejsce.</p></section>`;
}
function activePanel(state,t,admin){
  const gm=state.matches.filter(m=>m.phase==='group');
  const complete=gm.length===20&&gm.every(done);
  const hasSemi=state.matches.some(m=>m.phase==='semi');
  const playedAny=state.matches.some(done);
  return `<div class="tc-title-row"><div><h2>Rozgrywki turniejowe</h2><p class="ts-muted">${state.published?'Opublikowany terminarz i wyniki.':'Prywatne losowanie – uczestniczki nie widzą jeszcze nazwisk ani meczów.'}</p></div>
  ${admin?`<span class="ts-pill">${state.published?'Publiczne':'Prywatne'}</span>`:''}</div>
  ${rules()}
  ${admin?`<div class="tc-actions">
    ${!state.published?'<button type="button" class="ts-button" data-competition-action="publish">Opublikuj rozgrywki</button>':''}
    ${!state.published&&!playedAny?actionButton('reset','Cofnij losowanie'):''}
    ${actionButton('reload','Odśwież wyniki')}</div>`:''}
  <section class="tc-subsection">
    <h3>Tabele grupowe</h3>
    <div class="tc-groups">${['A','B'].map(g=>standingTable(state,g,complete)).join('')}</div>
    <p class="ts-muted">M – mecze, W – wygrane, P – przegrane. Gemy bez początkowego 2:2. * oznacza aktualny nierozstrzygnięty remis.${!complete?' Klasyfikacja wstępna.':''}</p>
  </section>
  ${schedule(state,admin,hasSemi)}
  ${knockout(state,t,admin,complete)}`;
}

export async function mountCompetition({root,db,t,isAdmin,entries,entriesError}){
  if(!root || !supported(t))return;
  root.hidden=false;
  root.innerHTML='<p class="ts-muted" role="status">Wczytuję rozgrywki…</p>';
  let state;
  try {
    const {data,error}=await db.rpc('tennis_draw_state',{p_tournament_id:t.id});
    if(error)throw error;
    if(!root.isConnected)return;
    state=data;
  }catch(error){
    if(!root.isConnected)return;
    if(!isAdmin){root.hidden=true;return;}
    root.innerHTML='<p class="ts-warning">Nie udało się wczytać modułu rozgrywek. Odśwież stronę.</p>';
    return;
  }
  if(!state&&!isAdmin){root.hidden=true;return;}
  const admin=isAdmin&&editable(t);
  root.innerHTML=(state?activePanel(state,t,admin):admin?initialPanel(t,entries,entriesError):'<p class="ts-muted">Brak zapisanej drabinki.</p>')
    +'<div id="tc-message" class="ts-form-message" role="status" aria-live="polite"></div>';
  if(state&&isAdmin){
    document.querySelectorAll('[data-ts-review]').forEach(b=>b.disabled=true);
  }
  let busy=false;
  const msg=root.querySelector('#tc-message');
  const say=(s,bad=false)=>{msg.textContent=s;msg.classList.toggle('ts-message-error',bad);};
  async function mutate(rpc,args,success){
    if(!admin||busy)return;
    busy=true;const controls=[...root.querySelectorAll('button,input,select')];
    const prev=controls.map(c=>c.disabled);controls.forEach(c=>c.disabled=true);
    say('Zapisuję…');
    try{
      const {error}=await db.rpc(rpc,args);
      if(error)throw error;
      if(!root.isConnected)return;
      say(success);
      // Odświeża status turnieju, prywatną listę oraz wszystkie wyniki z serwera.
      try{sessionStorage.setItem('tennis-draw-scroll:'+t.id,String(window.scrollY));}catch{}
      location.reload();
    }catch(error){if(root.isConnected){say(safeError(error,'Nie udało się zapisać. Odśwież stronę i spróbuj ponownie.'),true);controls.forEach((c,i)=>c.disabled=prev[i]);busy=false;}}
  }
  try{
    const key='tennis-draw-scroll:'+t.id;
    const saved=sessionStorage.getItem(key);
    if(saved!==null){sessionStorage.removeItem(key);requestAnimationFrame(()=>window.scrollTo(0,Number(saved)||0));}
  }catch{}
  const command=(action,payload={})=>mutate('tennis_draw_command',{p_tournament_id:t.id,p_revision:state.revision,p_action:action,p_payload:payload},'Zapisano.');
  const manual=(p_name,p_phone,p_remove)=>mutate('tennis_draw_manual_entry',{p_tournament_id:t.id,p_name,p_phone,p_remove},'Lista została zaktualizowana.');
  const prepare=order=>mutate('tennis_draw_prepare',{p_tournament_id:t.id,p_order:order},'Grupy i terminarz gotowe.');
  if(!admin)return;
  root.querySelector('#tc-entry-form')?.addEventListener('submit',e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget);
    if(!fd.has('notice'))return say('Potwierdź poinformowanie uczestniczki.',true);
    manual(String(fd.get('name')).trim(),String(fd.get('phone')||'').trim(),null);
  });
  root.querySelectorAll('[data-remove-entry]').forEach(b=>b.onclick=()=>{
    if(confirm('Usunąć tę uczestniczkę z prywatnego szkicu?'))manual(null,null,b.dataset.removeEntry);
  });
  root.querySelector('#tc-draw-form')?.addEventListener('submit',e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget),order=Array.from({length:10},(_,i)=>fd.get('p'+i));
    if(order.some(v=>!v)||new Set(order).size!==10)return say('Wybierz każdą zawodniczkę dokładnie raz.',true);
    if(confirm('Zapisać te grupy oraz kolejność 20 meczów?'))prepare(order);
  });
  const seeded=root.querySelector('#tc-seeded-form');
  if(seeded){
    const fields=[...seeded.querySelectorAll('select')];
    const feedback=seeded.querySelector('#tc-seed-message');
    const sync=()=>{
      for(const field of fields){
        const used=fields.filter(other=>other!==field).map(other=>other.value);
        for(const option of field.options)option.disabled=!!option.value&&option.value!==field.value&&used.includes(option.value);
      }
      feedback.textContent='';
    };
    fields.forEach(field=>field.addEventListener('change',sync));
    sync();
    seeded.addEventListener('submit',e=>{
      e.preventDefault();
      if(busy)return;
      const fd=new FormData(seeded);
      const seeds=['seed1','seed2','seed3','seed4'].map(k=>fd.get(k));
      let order;
      try{order=seededOrder(entries.filter(e=>e.status==='confirmed'),seeds);}
      catch{feedback.textContent='Nie udało się wykonać losowania. Odśwież stronę i spróbuj ponownie.';feedback.classList.add('ts-message-error');return;}
      if(!order){
        feedback.textContent='Wybierz cztery różne zatwierdzone zawodniczki.';
        feedback.classList.add('ts-message-error');return;
      }
      if(confirm('Rozdzielić nr 1 i 2, rozlosować nr 3 i 4 oraz pozostałe sześć zawodniczek i zapisać terminarz?'))prepare(order);
    });
  }
  root.querySelector('#tc-qualify-form')?.addEventListener('submit',e=>{
    e.preventDefault();const fd=new FormData(e.currentTarget),payload=Object.fromEntries(['a1','a2','b1','b2'].map(k=>[k,fd.get(k)]));
    if(Object.values(payload).some(v=>!v)||new Set(Object.values(payload)).size!==4)return say('Wybierz cztery różne zawodniczki.',true);
    if(confirm('Utworzyć półfinały? Wyniki grupowe zostaną zablokowane.'))command('qualify',payload);
  });
  root.querySelectorAll('form[data-score-key]').forEach(f=>f.onsubmit=e=>{
    e.preventDefault();const value=String(new FormData(f).get('score'));
    if(!scores.includes(value))return say('Wybierz prawidłowy wynik.',true);
    const [score_a,score_b]=value.split(':').map(Number);
    const old=state.matches.find(m=>m.match_key===f.dataset.scoreKey);
    if(done(old)&&!confirm('Zmienić wcześniej zapisany wynik?'))return;
    command('score',{match_key:f.dataset.scoreKey,score_a,score_b});
  });
  root.querySelectorAll('[data-clear-score]').forEach(b=>b.onclick=()=>{
    if(confirm('Wyczyścić zapisany wynik?'))command('score',{match_key:b.dataset.clearScore,score_a:null,score_b:null});
  });
  root.querySelectorAll('[data-competition-action]').forEach(b=>b.onclick=()=>{
    switch(b.dataset.competitionAction){
      case 'draw':if(confirm('Wylosować grupy i zapisać 20 meczów?'))prepare(null);break;
      case 'seeded_draw':
        root.querySelector('#tc-manual-draw').hidden=true;
        root.querySelector('#tc-seeded-draw').hidden=false;
        root.querySelector('#tc-seeded-form select')?.focus();break;
      case 'manual_draw':
        root.querySelector('#tc-seeded-draw').hidden=true;
        root.querySelector('#tc-manual-draw').hidden=false;break;
      case 'reload':location.reload();break;
      case 'publish':if(confirm('Opublikować imiona i nazwiska zawodniczek, terminarz oraz wyniki dla wszystkich odwiedzających? Turniej przejdzie w status „W trakcie”.'))command('publish');break;
      case 'reset':if(confirm('Usunąć prywatne losowanie i terminarz? Lista zgłoszeń pozostanie bez zmian.'))command('reset');break;
      case 'reset_ko':if(confirm('Cofnąć nierozpoczęte półfinały, aby skorygować wyniki grup?'))command('reset_ko');break;
      case 'finish':if(confirm('Zakończyć turniej i zablokować edycję wyników?'))command('finish');break;
    }
  });
}
