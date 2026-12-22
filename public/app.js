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
let data, rows = [], values = {}, points = [], historyId = 0, timer;
let favs = new Set(), onlyFavs = false, period = 14;
try { favs = new Set(JSON.parse(localStorage.getItem('fx-stars') || '[]')); } catch {}
const routes = { kursy:'Kursy walut', alerty:'Alerty walutowe', serwer:'Status serwera' };

function route() {
  const tab = Object.hasOwn(routes,location.hash.slice(1)) ? location.hash.slice(1) : 'kursy';
  for(const key of Object.keys(routes)) {
    $(key).hidden = key !== tab;
    const link=document.querySelector('.tabs a[href="#'+key+'"]');
    if (key===tab) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  $('title').textContent = routes[tab];
  document.title = routes[tab] + ' · Exchange Rates';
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

function setPicker(id,code) {
  $(id).value = code;
  $(id+'Flag').src = '/flags/'+code+'.png';
  $(id+'Text').textContent = code+(id==='pair'?' / PLN':'');
}

function convert() {
  const from = $('from').value, to = $('to').value;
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
  const src=$('from').value;
  setPicker('from',$('to').value);
  setPicker('to',src);
  convert();
};
for (const id of ['from','to','pair']) {
  $(id).onchange = () => {
    setPicker(id,$(id).value);
    if(id==='pair') loadChart();
    else convert();
  };
}

function renderTable() {
  const q = $('query').value.toLocaleLowerCase('pl').trim();
  const matches = rows.filter(r=>r.code!=='PLN' && (!onlyFavs||favs.has(r.code)) &&
    (r.name+' '+r.code).toLocaleLowerCase('pl').includes(q));
  $('count').textContent=matches.length;
  $('rows').replaceChildren();
  $('empty').hidden=matches.length>0;
  $('empty').textContent = onlyFavs && !favs.size ? 'Zaznacz gwiazdkę obok waluty, aby dodać ją do ulubionych.' : 'Nie znaleziono walut.';
  for (const {code,name,mid,dailyDate,change24hPct:change} of matches) {
    const tr=node('tr'), cell=node('td'), line=node('div',undefined,'currency');
    const toggle=node('button'), select=node('button');
    toggle.setAttribute('aria-label','Ulubione · '+code);
    toggle.setAttribute('aria-pressed',String(favs.has(code)));
    toggle.classList.toggle('active',favs.has(code));
    const i=node('i');
    i.append(icon('star'));
    toggle.append(i);
    toggle.onclick=()=>{
      if(favs.has(code)) favs.delete(code); else favs.add(code);
      try { localStorage.setItem('fx-stars',JSON.stringify([...favs])); } catch {}
      renderTable();
    };
    select.append(flag(code), code);
    select.title='Wykres '+code+' / PLN';
    select.onclick=()=>{
      setPicker('pair',code);
      setPicker('from',code);
      setPicker('to','PLN');
      convert();
      loadChart();
      $('history').scrollIntoView({block:'center'});
    };
    line.append(toggle,select);
    cell.append(line);
    const delta=node('td');
    delta.append(node('span',pct(change),tone(change)));
    const price=node('td',quote(mid));
    if (dailyDate) price.append(node('small','Dzienny · '+dailyDate.split('-').reverse().join('.'),'daily'));
    tr.append(cell,node('td',name),price,delta);
    $('rows').append(tr);
  }
}
$('query').oninput=renderTable;
$('favorites').onclick=()=>{
  onlyFavs=!onlyFavs;
  $('favorites').setAttribute('aria-pressed',String(onlyFavs));
  renderTable();
};
document.querySelectorAll('[data-days]').forEach(button=>{
  button.title=button.dataset.days==='0' ? 'Ostatnie 24 godziny' : 'Ostatnie '+button.dataset.days+' notowań';
  button.setAttribute('aria-label',button.title);
  button.onclick=()=>{
    period=Number(button.dataset.days);
    document.querySelectorAll('[data-days]').forEach(el=>el.setAttribute('aria-pressed',String(el===button)));
    if(data)loadChart();
  };
});

async function loadChart() {
  const code=$('pair').value;
  const requestId=++historyId;
  $('price').textContent=quote(values[code])+' PLN';
  $('movement').textContent='';
  $('range').textContent=names.of(code);
  points=[];
  draw();
  $('chartMsg').hidden=false;
  $('chartMsg').textContent='Pobieranie historii…';
  try {
    const res=await get('/api/history/'+code+'?base=PLN&'+(period?'days='+period:'interval=hourly'));
    if(requestId!==historyId)return;
    points=res.points.map(p=>({...p, stamp:p.fetchedAt ? dateTime(p.fetchedAt).slice(-5) : p.effectiveDate.slice(5).split('-').reverse().join('.')}));
    if(points.length<2){
      $('chartMsg').textContent=period?'Wykres dzienny wymaga dwóch dni danych. Wybierz 24 h, aby sprawdzić notowania godzinowe.':'Wykres będzie dostępny po drugim pobraniu kursów.';
      return;
    }
    const change=100*(points.at(-1).mid/points[0].mid-1);
    $('movement').className=tone(change);
    $('movement').textContent=pct(change);
    $('range').textContent='Zmiana w okresie '+points[0].stamp+
      ' – '+points.at(-1).stamp+' · '+points.length+' notowań';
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
  if(points.length<2)return;
  const ctx=canvas.getContext('2d');
  ctx.scale(dpr,dpr);
  ctx.font='12px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const mids=points.map(p=>p.mid);
  const min=Math.min(...mids), max=Math.max(...mids), pad=(max-min)*.12||min*.001;
  const lo=min-pad, hi=max+pad, top=10, bottom=h-29;
  const end=w-ctx.measureText(quote(hi)).width-18;
  const x=i=>5+(end-5)*i/(points.length-1);
  const y=value=>bottom-(value-lo)/(hi-lo)*(bottom-top);
  ctx.strokeStyle='#333333'; ctx.fillStyle='#a6a6a6'; ctx.textAlign='right';
  ctx.setLineDash([3,5]);
  for(let i=0;i<4;i++){
    const v=lo+i*(hi-lo)/3;
    ctx.beginPath(); ctx.moveTo(5,y(v));ctx.lineTo(end,y(v));ctx.stroke();
    ctx.fillText(quote(v),w-1,y(v)+4);
  }
  ctx.setLineDash([]);
  const ticks=Math.min(w<390?4:6,points.length);
  for(let i=0;i<ticks;i++){
    const idx=Math.round(i*(points.length-1)/(ticks-1));
    ctx.textAlign=i===0?'left':'center';
    ctx.fillText(points[idx].stamp,x(idx),h-4);
  }
  const line=new Path2D();
  mids.forEach((value,i)=>line.lineTo(x(i),y(value)));
  const fill=new Path2D(line);
  fill.lineTo(end,bottom);fill.lineTo(5,bottom);fill.closePath();
  const gradient=ctx.createLinearGradient(0,top,0,bottom);
  gradient.addColorStop(0,'rgba(254,215,0,.27)');
  gradient.addColorStop(1,'rgba(254,215,0,.01)');
  ctx.fillStyle=gradient;ctx.fill(fill);
  ctx.strokeStyle='#fed700';ctx.lineWidth=2.6;ctx.lineJoin='round';ctx.stroke(line);
  const last=points.length-1;
  const idx=hoverX==null ? last : Math.max(0, Math.min(last, Math.round((hoverX-5)*last/(end-5))));
  const cx=x(idx),cy=y(mids[idx]);
  ctx.fillStyle='#fed70035';ctx.beginPath();ctx.arc(cx,cy,9,0,Math.PI*2);ctx.fill();
  ctx.fillStyle='#fed700';ctx.beginPath();ctx.arc(cx,cy,4,0,Math.PI*2);ctx.fill();
  if(hoverX!=null){
    const label=(period?points[idx].effectiveDate:dateTime(points[idx].fetchedAt))+'   '+quote(mids[idx])+' PLN';
    const width=ctx.measureText(label).width+18, left=Math.max(0,Math.min(w-width,cx-width/2));
    const t=cy<48 ? cy+12 : cy-40;
    ctx.fillStyle='#2a2a2a';ctx.beginPath();ctx.roundRect(left,t,width,28,7);ctx.fill();
    ctx.fillStyle='#fff';ctx.textAlign='left';ctx.fillText(label,left+9,t+18);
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
      li.append(flag(a.code),node('b',a.code),node('span',pct(a.changePct),tone(a.changePct)),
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
  for(const id of ['pair','from','to']){
    const selected=$(id).value || (id==='to'?'PLN':'EUR');
    $(id).replaceChildren();
    for(const r of rows){
      if(id==='pair' && r.code==='PLN') continue;
      $(id).add(new Option(r.code+' · '+r.name,r.code));
    }
    setPicker(id,selected);
  }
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
