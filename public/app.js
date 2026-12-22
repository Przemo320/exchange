'use strict';

const $ = id => document.getElementById(id);
const icons = {
  star: 'm12 3 2.85 5.85 6.45.95-4.65 4.55 1.1 6.35L12 17.65 6.25 20.7l1.1-6.35L2.7 9.8l6.45-.95Z',
  chart: 'M3 4v16h18M6 14l5-5 4 3 6-7m-5 0h5v5',
  bell: 'M5 10a7 7 0 1 1 14 0c0 3 1 5 2 7H3c1-2 2-4 2-7m5 10q2 2.5 4 0',
  server: 'M3 4h18v6H3zM3 14h18v6H3zM6 7h1m-1 10h1',
  refresh: 'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
  exchange: 'M3 8h18l-5-5M21 16H3l5 5',
  arrow: 'm6 9 6 6 6-6',
  swap: 'M8 20V4L3 9m13-5v16l5-5',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  list: 'M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01',
  check: 'm5 12.5 4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6 6 18',
};

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',icons[name]);
  svg.append(path);
  return svg;
}
document.querySelectorAll('[data-icon]').forEach(node => node.append(icon(node.dataset.icon)));
const names = new Intl.DisplayNames('pl', { type:'currency' });
const priority = ['EUR','USD','GBP','CHF','CZK','UAH','JPY','NOK','SEK','PLN'];
const zone = 'Europe/Warsaw';
const dateTime = ms => ms ? new Date(ms).toLocaleString('pl-PL',
  {day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit', timeZone:zone}) : '—';
const quote = n => !Number.isFinite(n) ? '—' :
  n.toLocaleString('pl-PL',{minimumFractionDigits:4, maximumFractionDigits:n < .01 ? 8 : n < .1 ? 6 : 4});
const pct = n => !Number.isFinite(n) ? '—' :
  n.toLocaleString('pl-PL',{signDisplay:'exceptZero', minimumFractionDigits:2,maximumFractionDigits:2})+'%';
const tone = n => n>0 ? 'up' : n<0 ? 'down' : 'muted';
const node = (tag,text,cls) => {
  const el=document.createElement(tag);
  if(text!==undefined) el.textContent=text;
  if(cls) el.className=cls;
  return el;
};
const flag = code => {
  const img = node('img');
  img.alt = '';
  img.src = '/flags/'+code+'.png';
  return img;
};
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
const periodLabels = { 0:'24 h', 7:'7 dni', 14:'14 dni', 30:'1 miesiąc', 90:'3 miesiące', 365:'1 rok' };
let data, rows = [], values = {}, changesMap = {}, points = [], historyId = 0, timer;
let windowStart = 0, windowEnd = 0;
let favs = new Set(), onlyFavs = false, period = 14, base = 'PLN';
const pickerValues = { base: 'PLN', pair: 'EUR', from: 'EUR', to: 'PLN' };
const pickerTitles = {
  base: 'Waluta bazowa',
  pair: 'Waluta na wykresie',
  from: 'Waluta początkowa',
  to: 'Waluta docelowa',
};
let activePicker = null;
let activeOptionIdx = -1;
try {
  const savedFavs = JSON.parse(localStorage.getItem('fx-stars') || '[]');
  if (Array.isArray(savedFavs)) favs = new Set(savedFavs.filter(code => typeof code === 'string'));
} catch {}
try { const savedBase = localStorage.getItem('fx-base'); if (savedBase) base = savedBase; } catch {}
const routes = {
  kursy: { title: 'Kursy walut', eyebrow: 'Tabela kursów' },
  alerty: { title: 'Alerty walutowe', eyebrow: 'Powiadomienia' },
  serwer: { title: 'Status serwera', eyebrow: 'Diagnostyka' },
};

function route() {
  closePickerMenu(false);
  const tab = Object.hasOwn(routes,location.hash.slice(1)) ? location.hash.slice(1) : 'kursy';
  for(const key of Object.keys(routes)) {
    $(key).hidden = key !== tab;
    const link=document.querySelector('.tabs a[href="#'+key+'"]');
    if (key===tab) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  $('eyebrow').textContent = routes[tab].eyebrow;
  $('title').textContent = routes[tab].title;
  document.title = 'Exchange Rates';
  window.scrollTo(0,0);
  if (tab==='alerty') loadAlerts();
  if (tab==='serwer') loadStatus();
  if (tab==='kursy' && data) loadChart();
}
document.querySelectorAll('a[href^="#"]').forEach(link => link.onclick = event => {
  event.preventDefault();
  history.pushState(null,'',link.hash);
  route();
});
window.addEventListener('popstate',route);

async function get(path) {
  const res = await fetch(path,{cache:'no-store',signal:AbortSignal.timeout(85000)});
  if(!res.ok) throw new Error('HTTP '+res.status);
  return res.json();
}

function setPicker(id, code) {
  pickerValues[id] = code;
  $(id + 'Flag').src = '/flags/' + code + '.png';
  $(id + 'Text').textContent = code + (id === 'pair' ? ' / ' + base : '');
}

function handlePickerChange(id, picked) {
  if (id === 'base') {
    base = picked;
    try { localStorage.setItem('fx-base', base); } catch {}
    setPicker('base', base);
    $('rateCol').textContent = 'Kurs w ' + base;
    if (pickerValues.pair === base) setPicker('pair', base === 'EUR' ? 'USD' : 'EUR');
    else setPicker('pair', pickerValues.pair);
    renderTable();
    if (data) loadChart();
    return;
  }
  setPicker(id, picked);
  if (id === 'pair') loadChart();
  else convert();
}

function positionMenu() {
  if (!activePicker) return;
  if (window.matchMedia('(max-width:480px)').matches) return;
  const trigger = $(activePicker + 'Btn');
  const menu = $('currencyMenu');
  const rect = trigger.getBoundingClientRect();
  const margin = 12;
  const menuWidth = menu.offsetWidth || 320;
  let left = rect.left;
  if (activePicker === 'base' || activePicker === 'from' || activePicker === 'to') {
    left = rect.right - menuWidth;
  }
  left = Math.max(margin, Math.min(window.innerWidth - menuWidth - margin, left));
  const spaceBelow = window.innerHeight - rect.bottom - margin;
  const spaceAbove = rect.top - margin;
  const menuHeight = Math.min(menu.offsetHeight || 380, window.innerHeight - margin * 2);
  let top = rect.bottom + 8;
  if (spaceBelow < Math.min(menuHeight, 260) && spaceAbove > spaceBelow) {
    top = Math.max(margin, rect.top - menuHeight - 8);
    menu.style.transformOrigin = 'bottom center';
  } else {
    top = Math.max(margin, Math.min(window.innerHeight - menuHeight - margin, top));
    menu.style.transformOrigin = 'top center';
  }
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
}

function getOptionButtons() {
  return [...$('currencyOptions').querySelectorAll('.menu-option')];
}

function setFocusedOption(idx, shouldScroll = true) {
  const buttons = getOptionButtons();
  buttons.forEach((btn, i) => btn.classList.toggle('is-focused', i === idx));
  activeOptionIdx = idx;
  if (shouldScroll && idx >= 0 && buttons[idx]) {
    buttons[idx].scrollIntoView({ block: 'nearest' });
  }
}

function renderMenuOptions() {
  if (!activePicker) return;
  const q = $('currencySearch').value.toLocaleLowerCase('pl').trim();
  const list = $('currencyOptions');
  list.replaceChildren();
  const excluded = activePicker === 'pair' ? base : null;
  const selected = pickerValues[activePicker];
  const filtered = rows
    .filter(r => r.code !== excluded && (r.name + ' ' + r.code).toLocaleLowerCase('pl').includes(q))
    .sort((a, b) => Number(favs.has(b.code)) - Number(favs.has(a.code)));

  $('currencyNoMatch').hidden = filtered.length > 0;
  if (!filtered.length) {
    activeOptionIdx = -1;
    return;
  }

  const favItems = filtered.filter(r => favs.has(r.code));
  const otherItems = filtered.filter(r => !favs.has(r.code));
  const appendOption = (r) => {
    const btn = node('button', undefined, 'menu-option');
    btn.type = 'button';
    btn.setAttribute('role', 'option');
    btn.dataset.code = r.code;
    const isSel = r.code === selected;
    btn.setAttribute('aria-selected', String(isSel));
    const copy = node('span', undefined, 'opt-copy');
    copy.append(node('span', r.code, 'opt-code'), node('span', r.name, 'opt-name'));
    const iconsWrap = node('span', undefined, 'opt-icons');
    if (favs.has(r.code)) {
      const star = node('i', undefined, 'opt-star');
      star.append(icon('star'));
      iconsWrap.append(star);
    }
    if (isSel) {
      const check = node('i', undefined, 'opt-check');
      check.append(icon('check'));
      iconsWrap.append(check);
    }
    btn.append(flag(r.code), copy, iconsWrap);
    btn.onclick = () => {
      const targetId = activePicker;
      closePickerMenu();
      handlePickerChange(targetId, r.code);
    };
    list.append(btn);
  };

  if (favItems.length) {
    list.append(node('div', 'Ulubione', 'menu-group-label fav-label'));
    favItems.forEach(appendOption);
    if (otherItems.length) list.append(node('div', 'Pozostałe waluty', 'menu-group-label'));
  }
  otherItems.forEach(appendOption);

  const buttons = getOptionButtons();
  const selIdx = buttons.findIndex(b => b.getAttribute('aria-selected') === 'true');
  setFocusedOption(selIdx >= 0 ? selIdx : 0, Boolean(q));
  if (!q) list.scrollTop = 0;
  positionMenu();
}

function openPickerMenu(id) {
  if (!rows.length) return;
  if (activePicker === id) {
    closePickerMenu();
    return;
  }
  closePickerMenu(false);
  activePicker = id;
  $(id + 'Btn').setAttribute('aria-expanded', 'true');
  $('currencyMenuTitle').textContent = pickerTitles[id] || 'Wybierz walutę';
  $('currencySearch').value = '';
  $('currencyBackdrop').hidden = false;
  $('currencyMenu').hidden = false;
  renderMenuOptions();
  if (!window.matchMedia('(max-width:480px)').matches) {
    $('currencySearch').focus({ preventScroll: true });
  }
}

function closePickerMenu(restoreFocus = true) {
  if (!activePicker) return;
  const prev = activePicker;
  activePicker = null;
  activeOptionIdx = -1;
  $(prev + 'Btn').setAttribute('aria-expanded', 'false');
  $('currencyBackdrop').hidden = true;
  $('currencyMenu').hidden = true;
  if (restoreFocus) $(prev + 'Btn').focus({ preventScroll: true });
}

for (const id of ['base', 'pair', 'from', 'to']) {
  $(id + 'Btn').onclick = () => openPickerMenu(id);
}
$('currencyBackdrop').onclick = () => closePickerMenu();
$('currencyMenuClose').onclick = () => closePickerMenu();
$('currencySearch').oninput = renderMenuOptions;
$('currencyMenu').addEventListener('keydown', e => {
  const buttons = getOptionButtons();
  if (e.key === 'Escape') {
    e.preventDefault();
    closePickerMenu();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (buttons.length) setFocusedOption((activeOptionIdx + 1) % buttons.length);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (buttons.length) setFocusedOption((activeOptionIdx - 1 + buttons.length) % buttons.length);
  } else if (e.key === 'Enter' && activeOptionIdx >= 0 && buttons[activeOptionIdx]) {
    e.preventDefault();
    buttons[activeOptionIdx].click();
  }
});
window.addEventListener('resize', () => { if (activePicker) positionMenu(); });
window.addEventListener('scroll', e => {
  if (activePicker && !$('currencyMenu').contains(e.target) && !window.matchMedia('(max-width:480px)').matches) {
    closePickerMenu(false);
  }
}, true);

function crossChange(code) {
  if (code === base) return 0;
  const c = changesMap[code];
  if (base === 'PLN') return Number.isFinite(c) ? c : null;
  const b = changesMap[base];
  if (!Number.isFinite(c) || !Number.isFinite(b) || 1 + b/100 <= 0) return null;
  return Number((((1 + c/100) / (1 + b/100) - 1) * 100).toFixed(2));
}

function convert() {
  const from = pickerValues.from, to = pickerValues.to;
  const rate = values[from] / values[to];
  const raw = $('amount').value.replace(/\s/g,'').replace(',','.');
  const amount = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) ? Number(raw) : NaN;
  const value = amount*rate;
  $('ratio').textContent=Number.isFinite(rate)? '1 '+from+' = '+quote(rate)+' '+to : '—';
  $('result').textContent=Number.isFinite(value) ? value.toLocaleString('pl-PL',
    {minimumFractionDigits:2,maximumFractionDigits:value > 0 && value<1 ? 8 : 2}) : '—';
}
$('amount').oninput=convert;
$('swap').onclick = () => {
  if(!data) return;
  const src=pickerValues.from;
  setPicker('from',pickerValues.to);
  setPicker('to',src);
  convert();
};

function renderTable(restoreFavCode = null) {
  const q = $('query').value.toLocaleLowerCase('pl').trim();
  const baseMid = values[base] || 1;
  $('rateCol').textContent = 'Kurs w ' + base;
  const matches = rows
    .filter(r => r.code !== base && (!onlyFavs || favs.has(r.code)) &&
      (r.name + ' ' + r.code).toLocaleLowerCase('pl').includes(q))
    .sort((a, b) => Number(favs.has(b.code)) - Number(favs.has(a.code)));
  $('count').textContent=matches.length;
  $('rows').replaceChildren();
  $('empty').hidden=matches.length>0;
  $('empty').textContent = onlyFavs && !favs.size ? 'Zaznacz gwiazdkę obok waluty, aby dodać ją do ulubionych.' : 'Nie znaleziono walut.';
  let focusTarget = null;
  for (let idx = 0; idx < matches.length; idx++) {
    const {code,name,mid,dailyDate} = matches[idx];
    const isFav = favs.has(code);
    const nextIsFav = idx + 1 < matches.length && favs.has(matches[idx + 1].code);
    const tr=node('tr'), cell=node('td'), line=node('div',undefined,'currency');
    if (isFav) {
      tr.classList.add('is-fav');
      if (!onlyFavs && idx + 1 < matches.length && !nextIsFav) tr.classList.add('is-fav-last');
    }
    const toggle=node('button'), select=node('button');
    toggle.type = 'button';
    toggle.setAttribute('aria-label','Ulubione · '+code);
    toggle.setAttribute('aria-pressed',String(isFav));
    toggle.title = isFav ? 'Usuń z ulubionych' : 'Dodaj do ulubionych';
    toggle.classList.toggle('active',isFav);
    const i=node('i');
    i.append(icon('star'));
    toggle.append(i);
    toggle.onclick=()=>{
      if(favs.has(code)) favs.delete(code); else favs.add(code);
      try { localStorage.setItem('fx-stars',JSON.stringify([...favs])); } catch {}
      renderTable(code);
    };
    if (restoreFavCode === code) focusTarget = toggle;
    select.type = 'button';
    select.append(flag(code), code);
    select.title='Wykres '+code+' / '+base;
    select.onclick=()=>{
      setPicker('pair',code);
      setPicker('from',code);
      setPicker('to',base);
      convert();
      loadChart();
      $('history').scrollIntoView({block:'center'});
    };
    line.append(toggle,select);
    cell.append(line);
    const change = crossChange(code);
    const delta=node('td');
    delta.append(node('span',pct(change),tone(change)));
    const price=node('td',quote(mid / baseMid));
    if (dailyDate) price.append(node('small','Dzienny · '+dailyDate.split('-').reverse().join('.'),'daily'));
    tr.append(cell,node('td',name),price,delta);
    $('rows').append(tr);
  }
  focusTarget?.focus({ preventScroll: true });
}
$('query').oninput = () => renderTable();
$('favorites').onclick=()=>{
  onlyFavs=!onlyFavs;
  $('favorites').setAttribute('aria-pressed',String(onlyFavs));
  renderTable();
};
document.querySelectorAll('[data-days]').forEach(button=>{
  const days = Number(button.dataset.days);
  button.title='Zakres: '+(periodLabels[days] || (days+' dni'));
  button.setAttribute('aria-label',button.title);
  button.onclick=()=>{
    period=days;
    document.querySelectorAll('[data-days]').forEach(el=>el.setAttribute('aria-pressed',String(el===button)));
    if(data)loadChart();
  };
});

function formatTick(ms, hourly, longDate) {
  if (hourly) return dateTime(ms).slice(-5);
  const iso = new Date(ms).toISOString().slice(0,10);
  const [y,m,d] = iso.split('-');
  return longDate ? d+'.'+m+'.'+y.slice(2) : d+'.'+m;
}

async function loadChart() {
  const code=pickerValues.pair;
  if (!code || code === base) return;
  const requestId=++historyId;
  const cross = values[code] / (values[base] || 1);
  $('price').textContent=quote(cross)+' '+base;
  $('movement').textContent='';
  $('range').textContent=names.of(code);
  points=[];
  draw();
  $('chartMsg').hidden=false;
  $('chartMsg').textContent='Pobieranie historii…';
  try {
    const res=await get('/api/history/'+code+'?base='+base+'&'+(period?'days='+period:'interval=hourly'));
    if(requestId!==historyId)return;
    const hourly = period === 0;
    const parsed = (res.points || []).map(p => ({
      ...p,
      tMs: hourly ? p.fetchedAt : Date.parse(p.effectiveDate + 'T00:00:00Z'),
      stamp: hourly ? dateTime(p.fetchedAt).slice(-5) : formatTick(Date.parse(p.effectiveDate + 'T00:00:00Z'), false, period >= 365),
    })).filter(p => Number.isFinite(p.tMs) && Number.isFinite(p.mid) && p.mid > 0);
    points = parsed;
    if(!points.length){
      $('chartMsg').textContent='Brak danych do wykresu.';
      return;
    }
    if (hourly) {
      windowEnd = points.at(-1).tMs;
      windowStart = windowEnd - 24 * HOUR_MS;
    } else {
      const refDay = data?.effectiveDate || points.at(-1).effectiveDate;
      windowEnd = Math.max(points.at(-1).tMs, Date.parse(refDay + 'T00:00:00Z'));
      windowStart = windowEnd - Math.max(1, period - 1) * DAY_MS;
    }
    const expected = hourly ? 24 : period;
    const countLabel = points.length < expected
      ? ' · dostępne '+points.length+' z '+expected+(hourly?' h':' dni')
      : ' · '+points.length+(hourly?' notowań':' dni');
    if (points.length >= 2) {
      const change=100*(points.at(-1).mid/points[0].mid-1);
      $('movement').className=tone(change);
      $('movement').textContent=pct(change);
      $('range').textContent='Zmiana '+points[0].stamp+' – '+points.at(-1).stamp+countLabel;
    } else {
      $('movement').textContent='';
      $('range').textContent=(periodLabels[period] || '')+countLabel+' (historia uzupełnia się automatycznie)';
    }
    $('chartMsg').hidden=true;
    draw();
  } catch {
    if(requestId===historyId)$('chartMsg').textContent='Nie udało się odczytać historii.';
  }
}

function draw(hoverX) {
  const canvas=$('chart'), w=canvas.clientWidth, h=canvas.clientHeight;
  if(!w||!h)return;
  const dpr=window.devicePixelRatio || 1;
  canvas.width=w*dpr; canvas.height=h*dpr;
  if(!points.length)return;
  const ctx=canvas.getContext('2d');
  ctx.scale(dpr,dpr);
  ctx.font='12px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const mids=points.map(p=>p.mid);
  const min=Math.min(...mids), max=Math.max(...mids), pad=(max-min)*.14||min*.002;
  const lo=min-pad, hi=max+pad, top=10, bottom=h-29;
  const end=w-ctx.measureText(quote(hi)).width-18;
  const span=Math.max(1, windowEnd - windowStart);
  const xForMs=ms=>5+(end-5)*Math.max(0, Math.min(1, (ms - windowStart)/span));
  const y=value=>bottom-(value-lo)/(hi-lo)*(bottom-top);
  const coords=points.map(p=>({x:xForMs(p.tMs), y:y(p.mid), p}));
  ctx.strokeStyle='#2b2b2b'; ctx.fillStyle='#a6a6a6'; ctx.textAlign='right';
  ctx.setLineDash([3,5]);
  for(let i=0;i<4;i++){
    const v=lo+i*(hi-lo)/3;
    ctx.beginPath(); ctx.moveTo(5,y(v));ctx.lineTo(end,y(v));ctx.stroke();
    ctx.fillText(quote(v),w-1,y(v)+4);
  }
  ctx.setLineDash([]);
  const hourly = period === 0;
  const longDate = period >= 365;
  const ticks = w < 390 ? 4 : 5;
  for(let i=0;i<ticks;i++){
    const frac = i / (ticks - 1);
    const tx = 5 + (end - 5) * frac;
    const ms = windowStart + span * frac;
    ctx.textAlign = i === 0 ? 'left' : i === ticks - 1 ? 'right' : 'center';
    ctx.fillText(formatTick(ms, hourly, longDate), tx, h - 4);
  }
  if (coords.length >= 2) {
    const line=new Path2D();
    coords.forEach((c,i)=> i===0 ? line.moveTo(c.x,c.y) : line.lineTo(c.x,c.y));
    const fill=new Path2D(line);
    fill.lineTo(coords.at(-1).x,bottom);fill.lineTo(coords[0].x,bottom);fill.closePath();
    const gradient=ctx.createLinearGradient(0,top,0,bottom);
    gradient.addColorStop(0,'rgba(254,215,0,.27)');
    gradient.addColorStop(1,'rgba(254,215,0,.01)');
    ctx.fillStyle=gradient;ctx.fill(fill);
    ctx.strokeStyle='#fed700';ctx.lineWidth=2.6;ctx.lineJoin='round';ctx.stroke(line);
  }
  let idx = coords.length - 1;
  if (hoverX != null) {
    let best = Infinity;
    for (let i = 0; i < coords.length; i++) {
      const dist = Math.abs(coords[i].x - hoverX);
      if (dist < best) { best = dist; idx = i; }
    }
  }
  const {x:cx, y:cy, p:pt} = coords[idx];
  ctx.fillStyle='#fed70035';ctx.beginPath();ctx.arc(cx,cy,9,0,Math.PI*2);ctx.fill();
  ctx.fillStyle='#fed700';ctx.beginPath();ctx.arc(cx,cy,4,0,Math.PI*2);ctx.fill();
  if(hoverX!=null){
    const label=(hourly?dateTime(pt.fetchedAt):pt.effectiveDate)+'   '+quote(pt.mid)+' '+base;
    const width=ctx.measureText(label).width+18, left=Math.max(0,Math.min(w-width,cx-width/2));
    const t=cy<48 ? cy+12 : cy-40;
    ctx.fillStyle='#242424'; ctx.strokeStyle='#3f3f3f'; ctx.lineWidth=1;
    ctx.beginPath(); ctx.roundRect(left,t,width,28,8); ctx.fill(); ctx.stroke();
    ctx.fillStyle='#fafafa'; ctx.textAlign='left'; ctx.fillText(label,left+9,t+18);
  }
}
$('chart').onpointermove=event=>draw(event.offsetX);
$('chart').onpointerleave=()=>draw();
new ResizeObserver(()=>draw()).observe($('plot'));
document.fonts.ready.then(()=>draw());

async function loadAlerts() {
  const list=$('alerts');
  list.replaceChildren();
  try{
    const res=await get('/api/alerts?limit=50');
    $('threshold').textContent='Próg zmiany w ciągu 24 godzin wynosi ±'+res.thresholdPct+'% względem PLN.';
    for(const a of res.alerts){
      const li=node('li');
      li.append(flag(a.code),node('b',a.code),node('span',pct(a.changePct),'delta '+tone(a.changePct)),
        node('span',quote(a.currentMid)+' PLN'),node('small',dateTime(a.detectedAt)));
      list.append(li);
    }
    if(!list.children.length)list.append(node('li','Brak alertów. Porównanie wymaga notowania sprzed doby.','muted'));
  } catch {list.append(node('li','Nie udało się odczytać alertów.','muted'));}
}

async function loadStatus(){
  const dl=$('details');
  dl.replaceChildren();
  try{
    const status=await get('/health');
    const facts=[
      ['Źródło zapisanej tabeli',status.source], ['Dostawca w konfiguracji',status.provider],
      ['Notowanie',status.sourceAt ? dateTime(status.sourceAt):status.effectiveDate],['Waluty z PLN',status.currencyCount],
      ['Kursy dzienne',Object.keys(status.dailyDates || {}).join(', ') || 'Brak'],
      ['Ostatnie udane pobranie',dateTime(status.lastFetchedAt)],['Następna próba',dateTime(status.nextFetchAt)],
      ['Częstotliwość','Co 60 minut'],['Baza danych',status.database==='postgresql'?'PostgreSQL':'SQLite'],
      ['Próg alertu','±'+status.alertThresholdPct+'%'],['Firebase',status.fcmEnabled?'Skonfigurowano':'Wyłączony'],
    ];
    for(const [key,value] of facts){
      const div=node('div');
      div.append(node('dt',key),node('dd',value||'—'));
      dl.append(div);
    }
  } catch {dl.append(node('dt','Brak danych o stanie serwera.'));}
}

function configureSelectors(){
  if (!Object.hasOwn(values, base)) base = 'PLN';
  setPicker('base', base);
  if (!Object.hasOwn(values, pickerValues.from)) pickerValues.from = base === 'EUR' ? 'USD' : 'EUR';
  setPicker('from', pickerValues.from);
  if (!Object.hasOwn(values, pickerValues.to)) pickerValues.to = base;
  setPicker('to', pickerValues.to);
  if (!Object.hasOwn(values, pickerValues.pair) || pickerValues.pair === base) {
    pickerValues.pair = base === 'EUR' ? 'USD' : 'EUR';
  }
  setPicker('pair', pickerValues.pair);
  if (activePicker) renderMenuOptions();
}
async function refresh(){
  if($('refresh').disabled)return;
  $('refresh').disabled=true;
  clearTimeout(timer);
  let wait=60000;
  try{
    const res=await get('/api/rates');
    if(!res.rates?.length) throw new Error('Pusta tabela');
    data=res;
    const rank=code=>priority.includes(code)?priority.indexOf(code):100;
    rows=res.rates.map(r=>({...r,name:names.of(r.code)}))
      .sort((a,b)=>rank(a.code)-rank(b.code) || a.code.localeCompare(b.code));
    values=Object.fromEntries(rows.map(r=>[r.code,r.mid]));
    changesMap=Object.fromEntries(rows.map(r=>[r.code,r.change24hPct]));
    $('status').textContent=res.stale?'Archiwum':'Online';
    $('status').className=res.stale?'stale':'ok';
    const quoted = res.sourceAt ? dateTime(res.sourceAt) : res.effectiveDate.split('-').reverse().join('.');
    $('subtitle').textContent=(res.attribution?.label || res.source)+' · '+quoted+' · Sprawdzono\u00a0'+dateTime(res.fetchedAt).slice(-5);
    $('warning').hidden=!res.stale;
    $('warning').textContent='Wyświetlamy ostatnie zapisane kursy. Kolejna próba pobrania o '+dateTime(res.nextFetchAt)+'.';
    if(res.attribution){
      $('attribution').textContent=res.attribution.label;
      $('attribution').href=res.attribution.url;
    }
    configureSelectors();
    renderTable();
    convert();
    if(!$('kursy').hidden)await loadChart();
    else if(!$('serwer').hidden)await loadStatus();
    else await loadAlerts();
    wait=res.updating ? 10000 : Math.max(30000,Math.min(3600000,res.nextFetchAt-Date.now()+5000));
  }catch{
    $('status').textContent='Offline'; $('status').className='stale';
    $('warning').hidden=false;
    $('warning').textContent=data?'Brak połączenia. Wyświetlamy poprzednią tabelę.':'Kursy są chwilowo niedostępne. Ponowimy odczyt za minutę.';
    if(!data){
      $('subtitle').textContent='Oczekiwanie na dane z serwera';
      $('chartMsg').textContent='Brak danych do wykresu.';
      $('empty').textContent='Brak notowań.';
    }
  }finally{
    $('refresh').disabled=false;
    timer=setTimeout(()=>{if(!document.hidden)refresh();},wait);
  }
}
$('refresh').onclick=refresh;
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&(!data || data.nextFetchAt<=Date.now()))refresh();
});
route();
refresh();
