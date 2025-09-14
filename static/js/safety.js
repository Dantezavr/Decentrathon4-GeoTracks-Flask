// static/js/safety.js — Индексы риска ("маяки") + дорожные инциденты + аналитика/анимация/маршрут
// v7: рабочие фильтры по часу и дню недели, чекбокс инцидентов, "чёрные точки",
//     легенда, слайдер порога, проценты в попапе, безопасный маршрут A→B.
//     Полностью убрана логика "Аномальные поездки (топ)".
//
// + PATCH: изоляция вкладки "Маяки безопасности":
//   • ничего не рисуем вне активной вкладки;
//   • очищаем слои/легенду при уходе со вкладки;
//   • обработчики zoom/таймер анимации не мешают другим вкладкам.

(() => {
  const $  = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  // ------------ utils ------------
  const clamp01 = (x) => (Number.isFinite(+x) ? Math.min(1, Math.max(0, +x)) : 0);
  const fx = (v, n = 3) => (v == null || isNaN(v) ? '—' : Number(v).toFixed(n));
  const riskBadge = (r) => {
    const v = +r;
    let label = 'Средний', bg = '#f59e0b', color = '#111827';
    if (v >= 0.66) { label = 'Высокий'; bg = '#ef4444'; color = '#ffffff'; }
    else if (v <= 0.33) { label = 'Низкий'; bg = '#22c55e'; color = '#052e12'; }
    return `<span style="display:inline-block;padding:2px 6px;border-radius:6px;background:${bg};color:${color};font-weight:700">${label}</span>`;
  };
  const quantile = (arr, q) => {
    const a = arr.filter(Number.isFinite).slice().sort((x,y)=>x-y);
    if (!a.length) return null;
    const pos = (a.length - 1) * q;
    const base = Math.floor(pos);
    const rest = pos - base;
    return a[base + 1] !== undefined ? a[base] + rest*(a[base+1]-a[base]) : a[base];
  };
  const toast = (text, ms=2200) => {
    const t = document.createElement('div');
    t.textContent = text;
    t.style.cssText = 'position:absolute;left:22px;bottom:24px;background:#111827;color:#fff;padding:8px 10px;border-radius:8px;opacity:.92;z-index:9999;font-size:12px';
    document.body.appendChild(t);
    setTimeout(()=>t.remove(), ms);
  };

  // ------------ panes & layers ------------
  let riskLayer = null;     // индексы риска (круги)
  let incLayer  = null;     // дорожные инциденты
  let blackLayer = null;    // "чёрные точки"
  let routeLayer = null;    // безопасный маршрут
  function resetRouteMode(){
    if (routeLayer) routeLayer.clearLayers();
    if (window.map) window.map.getContainer().style.cursor = '';
  }
  window.__safety_reset_route = resetRouteMode;

  let panesReady = false;

  function ensurePanes(map) {
    if (panesReady || !map) return;
    if (!map.getPane('pane-risk'))  { map.createPane('pane-risk');  map.getPane('pane-risk').style.zIndex  = 510; }
    if (!map.getPane('pane-inc'))   { map.createPane('pane-inc');   map.getPane('pane-inc').style.zIndex   = 650; }
    if (!map.getPane('pane-black')) { map.createPane('pane-black'); map.getPane('pane-black').style.zIndex = 660; }
    if (!map.getPane('pane-route')) { map.createPane('pane-route'); map.getPane('pane-route').style.zIndex = 670; }
    panesReady = true;
  }
  function ensureLayers(map) {
    if (!riskLayer)  riskLayer  = L.layerGroup().addTo(map);
    if (!incLayer)   incLayer   = L.layerGroup().addTo(map);
    if (!blackLayer) blackLayer = L.layerGroup().addTo(map);
    if (!routeLayer) routeLayer = L.layerGroup().addTo(map);
  }

  // --- NEW: helpers to isolate Safety tab ---
  function isSafetyActive() {
    return document.querySelector('.tab.tab-active')?.dataset.tab === 'safety';
  }
  function removeLegend() {
    const el = document.getElementById('safety-legend');
    if (el) el.remove();
  }
  window.__safety_legend_off = removeLegend;

  function turnOffSafety() {
    try { riskLayer?.clearLayers(); } catch {}
    try { incLayer?.clearLayers(); } catch {}
    try { blackLayer?.clearLayers(); } catch {}
    try { routeLayer?.clearLayers(); } catch {}
    removeLegend();
    if (window.map) window.map.getContainer().style.cursor = '';
  }
  window.__safety_off = turnOffSafety;

  // ------------ state/cache ------------
  const cache = {
    beacons: [], vmin: 0, vmax: 1,
    incidentsRaw: [],      // нормализованные инциденты
    incidentKinds: [],     // типы инцидентов
    blackspots: [],
    night: null
  };
  const user = {
    showRisk: true,
    showInc: true,
    incUserThr: null,            // ручной порог серьёзности
    kindSelected: new Set(),     // выбранные типы (пусто => все)
    hourFilter: null,            // 0..23 или null
    dowSelected: new Set(),      // выбранные дни недели (пусто => все)
    animate: { playing:false, timer:null, stepMs:800 },
    route: { A:null, B:null, markers:[] }
  };

  // ------------ fetch ------------
  async function fetchFirstOk(urls, q) {
    for (const u of urls) {
      try {
        const r = await fetch(`${u}${q}`, { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json().catch(()=>null);
          if (j) return j;
        }
      } catch {}
    }
    return null;
  }
  async function fetchBeacons(night) {
    const q = `?night=${night?1:0}&_=${Date.now()}`;
    const urls = [
      '/api/safety_beacons','/api/safety/beacons','/api/beacons',
      '/api/safety_risk','/api/risk_beacons','/geo/safety','/api/safety'
    ];
    return (await fetchFirstOk(urls, q)) || { items:[], min:0, max:1, incidents:[] };
  }
  async function fetchIncidents(night) {
    const q = `?night=${night?1:0}&_=${Date.now()}`;
    const urls = [
      '/api/incidents','/api/road_incidents','/api/safety_incidents','/geo/incidents',
      '/api/roads/incidents','/api/speed_anoms'
    ];
    return (await fetchFirstOk(urls, q)) || { items:[] };
  }
  async function fetchBlackspots(night) {
    const q = `?night=${night?1:0}&top=100&_=${Date.now()}`;
    const urls = ['/api/blackspots','/geo/blackspots'];
    return (await fetchFirstOk(urls, q)) || { items:[] };
  }
  async function fetchSafeRoute(A, B, night) {
    const p = new URLSearchParams();
    p.set('from', `${A.lat},${A.lon}`);
    p.set('to',   `${B.lat},${B.lon}`);
    p.set('night', night ? '1' : '0');
    p.set('strict', '0');            // всегда даём связность
    p.set('alpha',  '1.1');          // умеренно учитывать риск

    // час (если установлен ползунком анимации)
    if (user.hourFilter != null) p.set('hour', String(user.hourFilter));

    // дни недели (если выбраны конкретные)
    if (user.dowSelected && user.dowSelected.size) {
      // user.dowSelected содержит и 0..6 и 1..7 — оставим 0..6
      const dows = Array.from(user.dowSelected).filter(x => x >= 0 && x <= 6);
      if (dows.length) p.set('dow', dows.join(','));
    }

    // избегаем «красных» ячеек ≥ threshold
    const thrEl = document.getElementById('incThr');
    if (thrEl) {
      const avoid = Math.max(0, Math.min(1, Number(thrEl.value)/100));
      p.set('avoid', avoid.toFixed(2));
    }

    const q = `?${p.toString()}&_=${Date.now()}`;
    const urls = ['/api/route_safe','/geo/route_safe'];
    return (await fetchFirstOk(urls, q)) || null;
  }


  // ------------ normalize ------------
  function normalizeBeacons(raw) {
    const arr = Array.isArray(raw?.items) ? raw.items
              : Array.isArray(raw?.beacons) ? raw.beacons
              : Array.isArray(raw?.data) ? raw.data : [];
    const items = arr.map(it => {
      const lat = Number(it.lat ?? it.latitude ?? it.y ?? (Array.isArray(it.center) ? it.center[1] : undefined));
      const lon = Number(it.lon ?? it.lng ?? it.longitude ?? it.x ?? (Array.isArray(it.center) ? it.center[0] : undefined));
      const risk_score = Number(it.risk_score ?? it.risk ?? it.score ?? it.value ?? 0);
      const factors = it.factors || {
        speed: it.f_speed, brakes: it.f_brakes, night: it.f_night, maneuvers: it.f_maneuvers
      };
      return {
        lat, lon, risk_score, factors,
        hard_brakes: it.hard_brakes ?? it.hardStops ?? null,
        samples: it.samples ?? it.n ?? null,
        mean_speed: it.mean_speed ?? it.kmh ?? null,
        h3: it.h3 ?? it.h3index ?? it.hex ?? null
      };
    }).filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon));
    const min = Number(raw?.min ?? Math.min(...items.map(x=>x.risk_score), 0));
    const max = Number(raw?.max ?? Math.max(...items.map(x=>x.risk_score), 1));
    return { items, min, max };
  }

  function normalizeIncidents(raw) {
    let base = Array.isArray(raw?.items) ? raw.items : [];
    base = base.map(x => {
      const lat = Number(x.lat ?? x.latitude);
      const lon = Number(x.lon ?? x.lng ?? x.longitude);
      let severity = x.severity ?? x.level ?? x.risk ?? x.score;
      let kind = x.kind ?? x.type ?? x.category;
      let desc = x.desc ?? x.description;
      let hour = (x.hour != null) ? Number(x.hour) : (x.hod != null ? Number(x.hod) : null);
      let dow = (x.dow != null) ? Number(x.dow) : null;

      // поддержка формата speed_anoms
      let curK = x.kmh_hour, baseK = x.kmh_base;
      if (curK != null) curK = Number(curK);
      if (baseK != null) baseK = Number(baseK);

      if (severity == null && (curK != null || baseK != null)) {
        const sev = (baseK > 0 && curK != null) ? (baseK - curK) / Math.max(10, baseK) : 0; // 0..1
        severity = clamp01(sev);
        kind = kind || (curK!=null && baseK!=null && curK > baseK ? 'Превышение скорости' : 'Замедление трафика');
        desc = desc || `час ${hour!=null?hour:'—'}, скорость ${fx(curK,1)} км/ч (обычно ${fx(baseK,1)})`;
      }
      const pct = (baseK>0 && curK!=null) ? (curK - baseK)/baseK : null; // -1..+∞
      return {
        lat, lon,
        severity: Number.isFinite(+severity) ? +severity : 0.5,
        kind: (kind||'').trim() || 'Инцидент',
        desc,
        hour: Number.isFinite(hour)?hour:null,
        dow: Number.isFinite(dow)?dow:null,
        cur_speed: Number.isFinite(+curK)?+curK:null,
        base_speed: Number.isFinite(+baseK)?+baseK:null,
        pct_delta: (pct!=null && isFinite(pct))?pct:null
      };
    });
    const kinds = Array.from(new Set(base.map(x=>x.kind).filter(Boolean)));
    return { items: base.filter(x => Number.isFinite(x.lat) && Number.isFinite(x.lon)), kinds };
  }

  function normalizeBlackspots(raw){
    const arr = Array.isArray(raw?.items) ? raw.items : [];
    return arr.map(x=>{
      const lat = Number(x.lat ?? (Array.isArray(x.center)?x.center[1]:null));
      const lon = Number(x.lon ?? (Array.isArray(x.center)?x.center[0]:null));
      return {
        lat, lon,
        risk: Number(x.risk ?? x.avg_risk ?? x.score ?? 0),
        count: Number(x.count ?? x.n ?? 0),
        h3: x.h3 ?? null
      };
    }).filter(x=>Number.isFinite(x.lat)&&Number.isFinite(x.lon));
  }

  // ------------ styles ------------
  function riskColor(val, minV, maxV) {
    const t = (maxV>minV) ? (val-minV)/(maxV-minV) : 0.5;
    const pal = ['#ffe4e6','#fecdd3','#fda4af','#fb7185','#f43f5e','#e11d48','#be123c','#9f1239','#881337'];
    const idx = Math.max(0, Math.min(pal.length - 1, Math.floor(t * (pal.length - 1))));
    return pal[idx];
  }
  const incidentColor = (sev) => (sev>=0.66 ? '#ef4444' : sev>=0.33 ? '#f97316' : '#f59e0b');

  // ------------ legend ------------
  function addLegend() {
    if (document.getElementById('safety-legend')) return;
    const box = document.createElement('div');
    box.id = 'safety-legend';
    box.style.cssText = 'position:absolute;right:18px;bottom:24px;background:#0b1220cc;color:#fff;padding:10px 12px;border-radius:10px;font:12px/1.3 Inter,Arial;z-index:9998;max-width:280px';
    box.innerHTML = `
      <div style="font-weight:700;margin-bottom:6px">Легенда</div>
      <div style="margin-bottom:6px">
        <div>Индекс риска (круги):</div>
        <div style="height:10px;background:linear-gradient(90deg,#ffe4e6,#fecdd3,#fda4af,#fb7185,#f43f5e,#e11d48,#be123c,#9f1239,#881337);border-radius:6px;margin-top:4px"></div>
        <div id="legMinMax" style="opacity:.85;margin-top:2px"></div>
      </div>
      <div>Инциденты: <span style="color:#f59e0b">●</span> низк · <span style="color:#f97316">●</span> средн · <span style="color:#ef4444">●</span> высок</div>
    `;
    document.body.appendChild(box);
  }
  function updateLegendMinMax(min, max) {
    const el = document.getElementById('legMinMax');
    if (el) el.textContent = `min ${fx(min,2)} — max ${fx(max,2)}`;
  }

  // ------------ UI wiring ------------
  function ensureControls(){
    const panel = $('#panel-safety');
    if(!panel) return;

    // чекбокс "Показать дорожные инциденты"
    if($('#sInc') && !$('#sInc').dataset.bound){
      $('#sInc').dataset.bound='1';
      $('#sInc').addEventListener('change', ()=>{ drawIncidents(); });
    }

    // чекбокс "Показывать индексы риска" (если нет в разметке — добавим)
    if($('#sRisk') && !$('#sRisk').dataset.bound){
      $('#sRisk').dataset.bound='1';
      $('#sRisk').addEventListener('change', ()=>{ drawRisk(); });
    } else if(!$('#sRisk')){
      const row = document.createElement('div');
      row.style.margin = '10px 0 4px';
      row.innerHTML = `
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input id="sRisk" type="checkbox" checked>
          <span>Показывать индексы риска</span>
        </label>`;
      panel.appendChild(row);
      $('#sRisk').addEventListener('change', ()=>{ drawRisk(); });
    }

    // Слайдер порога
    if(!$('#incThr')){
      const row = document.createElement('div');
      row.id = 'sIncRow2';
      row.style.marginBottom = '10px';
      row.innerHTML = `
        <label for="incThr" style="display:block;margin-bottom:4px">Порог серьёзности</label>
        <input id="incThr" type="range" min="0" max="100" value="70" step="1" style="width:220px">
        <div id="incThrVal" style="opacity:.8;margin-top:2px">≥ 0.70</div>`;
      panel.appendChild(row);
      $('#incThr')?.addEventListener('input', e=>{
        const thr = Number(e.target.value)/100;
        user.incUserThr = Math.max(0, Math.min(1, thr));
        $('#incThrVal').textContent = `≥ ${user.incUserThr.toFixed(2)}`;
        drawIncidents();
      });
    }

    // Типы инцидентов (контейнер)
    if(!$('#incTypes')){
      const wrap = document.createElement('div');
      wrap.id = 'incTypes';
      wrap.style.cssText = 'margin:10px 0';
      wrap.innerHTML = `<div style="margin-bottom:4px">Тип инцидента</div><div id="incTypesBox" style="display:flex;flex-wrap:wrap;gap:6px"></div>`;
      panel.appendChild(wrap);
    }

    // Время: час + Дни недели + анимация
    if(!$('#incTimeWrap')){
      const wrap = document.createElement('div');
      wrap.id = 'incTimeWrap';
      wrap.style.cssText = 'margin:10px 0';
      wrap.innerHTML = `
        <div style="margin-bottom:6px;display:flex;align-items:center;gap:8px">
          <span>Час суток</span>
          <button id="incPlay" type="button" style="padding:2px 8px;border-radius:6px;border:1px solid #3a475f;background:#25304a;color:#fff">▶︎</button>
          <span id="incHourVal" style="opacity:.8">любой</span>
        </div>
        <input id="incHour" type="range" min="0" max="23" step="1" value="0" style="width:220px">
        <div style="margin-top:8px">Дни недели</div>
        <div id="incDOW" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px"></div>`;
      panel.appendChild(wrap);

      const names = ['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
      const box = $('#incDOW');
      names.forEach((n,i)=>{
        const id = `dow${i+1}`;
        const lab = document.createElement('label');
        lab.style.cssText='display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer';
        lab.innerHTML = `<input type="checkbox" id="${id}" checked><span>${n}</span>`;
        box.appendChild(lab);
        $('#'+id).addEventListener('change', ()=>{ rebuildDowFilter(); drawIncidents(); });
      });

      $('#incHour').addEventListener('input', e=>{
        user.hourFilter = Number(e.target.value);
        $('#incHourVal').textContent = `${String(user.hourFilter).padStart(2,'0')}:00`;
        drawIncidents();
      });
      $('#incPlay').addEventListener('click', toggleAnimation);
    }

    // Чёрные точки
    if($('#sBlack') && !$('#sBlack').dataset.bound){
      $('#sBlack').dataset.bound='1';
      $('#sBlack').addEventListener('change', async ()=>{
        if($('#sBlack').checked){
          await ensureBlackspotsLoaded();
          drawBlackspots();
        }else{
          blackLayer.clearLayers();
        }
      });
    }

    // Режим безопасного маршрута
    if($('#sRoute') && !$('#sRoute').dataset.bound){
      $('#sRoute').dataset.bound='1';
      $('#sRoute').addEventListener('change', ()=>{
        routeLayer.clearLayers();
        user.route.A = user.route.B = null;
        user.route.markers.forEach(m=>window.map.removeLayer(m));
        user.route.markers = [];
        window.map.getContainer().style.cursor = $('#sRoute').checked ? 'crosshair' : '';
      });
    }
    // Кнопка «Сбросить маршрут»
    if ($('#sRouteClear') && !$('#sRouteClear').dataset.bound) {
      $('#sRouteClear').dataset.bound = '1';
      $('#sRouteClear').addEventListener('click', ()=>{
        routeLayer.clearLayers();
        user.route.A = user.route.B = null;
        user.route.markers.forEach(m=>window.map.removeLayer(m));
        user.route.markers = [];
        window.map.getContainer().style.cursor = $('#sRoute')?.checked ? 'crosshair' : '';
      });
    }
  }

  function rebuildDowFilter(){
    const set = new Set();
    $$('#incDOW input[type="checkbox"]').forEach((el,idx)=>{
      if(el.checked){ set.add(idx+1); set.add(idx); } // и 1..7 и 0..6
    });
    user.dowSelected = set; // пусто => все
  }

  // ------------ incidents filtering ------------
  function filterIncidentsForZoom(raw) {
    const z = window.map?.getZoom?.() ?? 12;
    const sevList = raw.map(i=>i.severity).filter(Number.isFinite);
    const baseThr = (z <= 11) ? 0.70 : (z <= 13) ? 0.55 : 0.40;
    const qCut = quantile(sevList, (z <= 11) ? 0.85 : (z <= 13) ? 0.80 : 0.70) ?? baseThr;
    const thrAuto = Math.max(baseThr, qCut);
    const thr = (user.incUserThr!=null) ? user.incUserThr : thrAuto;

    let list = raw.filter(i=>{
      if(i.severity < thr) return false;
      if($('#sInc') && !$('#sInc').checked) return false;
      if(user.kindSelected.size && !user.kindSelected.has((i.kind||'').trim())) return false;
      if(user.hourFilter!=null && i.hour!=null && i.hour!==user.hourFilter) return false;
      if(user.dowSelected.size && i.dow!=null && !user.dowSelected.has(i.dow)) return false;
      return true;
    });

    // дедупликация по «ячейке»
    const cellPrec = (z <= 11) ? 3 : (z <= 13) ? 3 : 4;
    const byCell = new Map();
    for (const i of list) {
      const key = `${i.lat.toFixed(cellPrec)}|${i.lon.toFixed(cellPrec)}|${i.kind||''}`;
      const prev = byCell.get(key);
      if (!prev || i.severity > prev.severity) byCell.set(key, i);
    }
    list = Array.from(byCell.values());

    const cap = (z <= 11) ? 250 : (z <= 13) ? 500 : 800;
    list.sort((a,b)=>b.severity - a.severity);
    return list.slice(0, cap);
  }

  // ------------ draw blocks ------------
  function drawRisk() {
    if (!isSafetyActive()) { riskLayer?.clearLayers(); return; } // NEW
    riskLayer.clearLayers();
    if($('#sRisk') && !$('#sRisk').checked) return;

    const { beacons, vmin, vmax } = { beacons: cache.beacons, vmin: cache.vmin, vmax: cache.vmax };
    beacons.forEach(it=>{
      const color  = riskColor(it.risk_score, vmin, vmax);
      const t = (vmax>vmin) ? (it.risk_score - vmin) / Math.max(1e-6, (vmax - vmin)) : 0.5;
      const radius = 60 + 160 * clamp01(t);

      const kv = (k, v) => v==null ? '' : `<div>${k}: ${fx(v*100,0)}%</div>`;
      const factors = it.factors && (it.factors.speed!=null || it.factors.brakes!=null || it.factors.night!=null || it.factors.maneuvers!=null)
        ? `<div style="margin-top:6px"><b>Вклад факторов:</b>${kv('скорость',it.factors.speed)}${kv('торможения',it.factors.brakes)}${kv('ночь',it.factors.night)}${kv('манёвры',it.factors.maneуvers)}</div>` : '';

      const html = `
        <div style="font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;min-width:220px">
          <div style="margin-bottom:6px"><b>Индекс риска:</b> ${fx(it.risk_score,6)} ${riskBadge(it.risk_score)}</div>
          ${it.mean_speed!=null ? `<div><b>Ср. скорость:</b> ${fx(it.mean_speed,1)} км/ч</div>` : ``}
          ${it.hard_brakes!=null && it.samples!=null ? `<div><b>Резкие торможения:</b> ${it.hard_brakes}/${it.samples}</div>` : ``}
          ${it.samples!=null && it.hard_brakes==null ? `<div><b>Наблюдений:</b> ${it.samples}</div>` : ``}
          ${it.h3 ? `<div><b>H3:</b> ${it.h3}</div>` : ``}
          ${factors}
        </div>`;
      L.circle([it.lat, it.lon], {
        pane: 'pane-risk',
        radius,
        color,
        fillColor: color,
        fillOpacity: 0.32,
        weight: 1.2
      }).bindPopup(html, { maxWidth: 340, closeButton: true }).addTo(riskLayer);
    });
  }

  function drawIncidents() {
    if (!isSafetyActive()) { incLayer?.clearLayers(); return; } // NEW
    incLayer.clearLayers();
    if($('#sInc') && !$('#sInc').checked) return;

    const filtered = filterIncidentsForZoom(cache.incidentsRaw);
    const z = window.map?.getZoom?.() ?? 12;

    filtered.forEach(x=>{
      const col = incidentColor(x.severity);
      const r = 3 + 3*clamp01(x.severity) + (z >= 14 ? 1 : 0);
      const pctTxt = (x.pct_delta!=null) ? ` (${(Math.abs(x.pct_delta)*100).toFixed(0)}% ${x.pct_delta<0?'ниже':'выше'} нормы)` : '';
      const html = `
        <div style="font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;min-width:200px">
          <div style="margin-bottom:6px"><b>Инцидент</b></div>
          ${x.kind ? `<div><b>Тип:</b> ${x.kind}</div>` : ``}
          ${x.severity!=null ? `<div><b>Серьёзность:</b> ${fx(x.severity,2)}</div>` : ``}
          ${x.cur_speed!=null && x.base_speed!=null ? `<div><b>Скорость:</b> ${fx(x.cur_speed,1)} км/ч (обычно ${fx(x.base_speed,1)})${pctTxt}</div>` : ``}
          ${x.hour!=null ? `<div><b>Час:</b> ${x.hour}</div>` : ``}
          ${x.desc ? `<div><b>Описание:</b> ${x.desc}</div>` : ``}
        </div>`;
      L.circleMarker([x.lat, x.lon], {
        pane: 'pane-inc',
        radius: r,
        color: '#ffffff',
        weight: 1.6,
        fillColor: col,
        fillOpacity: 0.95
      }).bindPopup(html, { maxWidth: 320, closeButton: true }).addTo(incLayer);
    });
  }

  async function ensureBlackspotsLoaded(){
    if(cache.blackspots.length) return;
    const night = !!$('#sNight')?.checked;
    const raw = await fetchBlackspots(night);
    cache.blackspots = normalizeBlackspots(raw);
    if(!cache.blackspots.length) toast('Нет данных для "чёрных точек" (/api/blackspots).');
  }
  function drawBlackspots(){
    if (!isSafetyActive()) { blackLayer?.clearLayers(); return; } // NEW
    blackLayer.clearLayers();
    if(!$('#sBlack')?.checked) return;
    cache.blackspots.forEach(b=>{
      const col = '#ffea00';
      const html = `
        <div style="font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;min-width:200px">
          <div style="margin-bottom:6px"><b>Чёрная точка</b></div>
          <div><b>Средний риск:</b> ${fx(b.risk,3)}</div>
          <div><b>Событий:</b> ${b.count}</div>
          ${b.h3 ? `<div><b>H3:</b> ${b.h3}</div>`:''}
        </div>`;
      L.circleMarker([b.lat,b.lon],{
        pane:'pane-black',
        radius: 7, color:'#000', weight:2, fillColor: col, fillOpacity: 0.95
      }).bindPopup(html).addTo(blackLayer);
      L.circleMarker([b.lat,b.lon],{pane:'pane-black',radius:2,color:'#000',weight:2,fillColor:'#000',fillOpacity:1}).addTo(blackLayer);
    });
  }

  // ------------ safe route ------------
  async function onMapClick(e){
    if(!$('#sRoute')?.checked) return;
    const p = { lat: e.latlng.lat, lon: e.latlng.lng };
    if(!user.route.A){
      user.route.A = p;
      const m = L.marker([p.lat,p.lon],{pane:'pane-route'}).addTo(routeLayer);
      user.route.markers.push(m);
    }else if(!user.route.B){
      user.route.B = p;
      const m = L.marker([p.lat,p.lon],{pane:'pane-route'}).addTo(routeLayer);
      user.route.markers.push(m);
      await buildSafeRoute();
    }else{
      // начать заново
      routeLayer.clearLayers();
      user.route.A = p; user.route.B = null;
      user.route.markers.forEach(m=>window.map.removeLayer(m));
      user.route.markers = [L.marker([p.lat,p.lon],{pane:'pane-route'}).addTo(routeLayer)];
    }
  }
  async function buildSafeRoute(){
    const A = user.route.A, B = user.route.B;
    if(!A || !B) return;
    const night = !!$('#sNight')?.checked;
    const data = await fetchSafeRoute(A,B,night);
    if(!data || !Array.isArray(data.points)){
      toast('Нет сервера безопасного маршрута (/api/route_safe).');
      return;
    }
    const line = L.polyline(data.points.map(p=>[p[0],p[1]]),{
      pane:'pane-route', color:'#10b981', weight:5, opacity:0.9
    }).addTo(routeLayer);
    const info = `
      <b>Безопасный маршрут</b><br>
      Длина: ${fx(data.length_km ?? data.length ?? 0,1)} км<br>
      Оценка риска: ${fx(data.risk_cost ?? data.risk ?? 0,2)}<br>
      ETA: ${fx(data.eta_min ?? 0,0)} мин`;
    line.bindPopup(info).openPopup();
    window.map.fitBounds(line.getBounds(), { padding:[20,20] });
  }

  // ------------ animation (hour-of-day) ------------
  function toggleAnimation(){
    if(user.animate.playing){
      user.animate.playing = false;
      $('#incPlay').textContent = '▶︎';
      clearInterval(user.animate.timer); user.animate.timer=null;
      return;
    }
    user.animate.playing = true;
    $('#incPlay').textContent = '⏸';
    if(user.hourFilter==null) user.hourFilter = 0;
    $('#incHour').value = String(user.hourFilter);
    $('#incHourVal').textContent = `${String(user.hourFilter).padStart(2,'0')}:00`;
    user.animate.timer = setInterval(()=>{
      user.hourFilter = (user.hourFilter + 1) % 24;
      $('#incHour').value = String(user.hourFilter);
      $('#incHourVal').textContent = `${String(user.hourFilter).padStart(2,'0')}:00`;
      drawIncidents();
    }, user.animate.stepMs);
  }

  // ------------ main draw ------------
  async function draw() {
    if (!window.map) return;

    // NEW: не рисуем ничего, если вкладка не активна
    if (!isSafetyActive()) { turnOffSafety(); return; }

    ensurePanes(window.map);
    ensureLayers(window.map);
    ensureControls();
    addLegend();

    const night = !!$('#sNight')?.checked;
    const needReload = (cache.night !== night);

    if (needReload) {
      // индексы риска
      const rawB = await fetchBeacons(night);
      const nb = normalizeBeacons(rawB);
      cache.beacons = nb.items;
      cache.vmin = nb.min; cache.vmax = nb.max;
      cache.night = night;
      updateLegendMinMax(cache.vmin, cache.vmax);

      // инциденты
      const rawI = await fetchIncidents(night);
      const nI = normalizeIncidents(rawI);
      cache.incidentsRaw = nI.items;
      cache.incidentKinds = nI.kinds;
      buildKindFilter();
    }

    drawRisk();
    drawIncidents();
    if($('#sBlack')?.checked){
      if(!cache.blackspots.length) await ensureBlackspotsLoaded();
      drawBlackspots();
    }
  }

  // ------------ kind filter UI ------------
  function buildKindFilter(){
    const box = $('#incTypesBox');
    if(!box) return;
    box.innerHTML = '';
    if(!cache.incidentKinds.length){
      box.textContent = 'Типов пока нет';
      user.kindSelected.clear();
      return;
    }
    user.kindSelected = new Set(cache.incidentKinds); // по умолчанию — все включены
    cache.incidentKinds.forEach(name=>{
      const id = 'kind_'+name.replace(/\s+/g,'_');
      const lab = document.createElement('label');
      lab.style.cssText='display:flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;background:#1b2538;border:1px solid #344055;border-radius:999px;padding:3px 8px';
      lab.innerHTML = `<input type="checkbox" id="${id}" checked> <span>${name}</span>`;
      box.appendChild(lab);
      $('#'+id).addEventListener('change', ()=>{
        const checked = $('#'+id).checked;
        if(checked) user.kindSelected.add(name); else user.kindSelected.delete(name);
        drawIncidents();
      });
    });
  }

  // ------------ init ------------
  function init() {
    const wait = setInterval(() => {
      if (window.map && (document.getElementById('panel-safety') || document.querySelector('.tab[data-tab="safety"]'))) {
        clearInterval(wait);
        ensurePanes(window.map);
        ensureLayers(window.map);
        ensureControls();
        addLegend();
        rebuildDowFilter();

        $('#sNight')?.addEventListener('change', async ()=>{ cache.night = null; await draw(); });
        window.map.on('zoomend', drawIncidents);
        window.map.on('click', onMapClick);

        if (document.querySelector('.tab.tab-active')?.dataset.tab === 'safety') draw();

        // NEW: реакция на переключение вкладок — отрисовать/очистить
        document.querySelectorAll('.tab').forEach(t=>{
          t.addEventListener('click', ()=>{
            if (t.dataset.tab === 'safety') {
              draw();                         // вошли во вкладку — перерисовали
            } else {
              // уходим — подчистили всё своё и остановили анимацию
              turnOffSafety();
              if (user.animate?.playing) {
                toggleAnimation();
              }
            }
          });
        });
      }
    }, 120);
  }

  window.__safety_draw = draw;
  document.addEventListener('DOMContentLoaded', init);
})();
