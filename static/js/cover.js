// static/js/cover.js
// inDrive GeoTracks — Гарантия покрытия
// • /api/cover?k=...&R=...&hour=... — backend считает покрытие (%), ожидание и центры
// • Рисуем:
//    — опорные ячейки (точки + контуры);
//    — зону покрытия (объединение H3 в R-k-rings) полупрозрачной заливкой.
// • Час — ползунок/селект 0..23 + автоплей суток.
// • k-слидер динамически ограничивается реальным числом ячеек со спросом.

(() => {
  if (window.__cover_init_done) return;
  window.__cover_init_done = true;

  const $  = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const isActive = () => document.querySelector('.tab.tab-active')?.dataset.tab === 'cover';

  // ---------- state
  const state = {
    anim: { playing:false, timer:null, stepMs:900 },
  };

  // ---------- layers
  let layerPoly  = null;   // контуры опорных H3
  let layerPts   = null;   // точки опорных
  let layerCover = null;   // заливка зоны покрытия

  function ensureLayers() {
    if (!layerPoly)  layerPoly  = L.layerGroup();
    if (!layerPts)   layerPts   = L.layerGroup();
    if (!layerCover) layerCover = L.layerGroup();
    if (window.map) {
      for (const Lyr of [layerCover, layerPoly, layerPts]) {
        if (!window.map.hasLayer(Lyr)) Lyr.addTo(window.map);
      }
    }
  }
  function clearLayers() {
    try { layerPoly?.clearLayers(); layerPts?.clearLayers(); layerCover?.clearLayers(); } catch(_) {}
  }
  window.__cover_off  = clearLayers;

  // ---------- UI helpers
  function hourEl() { return $('#coverHour'); } // input[type=range] ИЛИ select
  function playBtn() { return $('#coverPlay'); }

  function getHourValue() {
    const el = hourEl();
    if (!el) return 18;
    return Math.max(0, Math.min(23, Number(el.value || el.selectedIndex || 0)));
  }

  function setHourValue(v) {
    const el = hourEl(); if (!el) return;
    const val = String(Math.max(0, Math.min(23, Number(v)||0)));
    el.value = val;
    if (el.tagName === 'SELECT') el.selectedIndex = Number(val);
    const lbl = $('#coverHourLabel');
    if (lbl) lbl.textContent = `${val.padStart(2,'0')}:00`;
  }

  function syncLabels(maxKHint) {
    const kEl = $('#coverK');
    const rEl = $('#coverR');
    if (kEl) {
      $('#coverKVal') && ($('#coverKVal').textContent = String(kEl.value));
      $('#coverKMax') && ($('#coverKMax').textContent = String(maxKHint ?? kEl.max ?? '—'));
    }
    if (rEl) $('#coverRVal') && ($('#coverRVal').textContent = String(rEl.value));
    setHourValue(getHourValue());
  }

  const readParams = () => {
    const k  = Number($('#coverK')?.value ?? 20);
    const R  = Number($('#coverR')?.value ?? 1);
    const hr = getHourValue();
    return { k: Math.max(1, k|0), R: Math.max(0, R|0), hour: hr };
  };

  function setLegend(coverPct, waitMin) {
    $('#legendTitle') && ($('#legendTitle').textContent = 'Гарантия покрытия');
    const scale = $('#legendScale'); if (scale) scale.innerHTML = '';
    const ticks = $('#legend')?.querySelector('.ticks'); if (ticks) ticks.innerHTML = '<span></span><span></span><span></span>';
    const notes = $('#legendNotes');
    if (notes) {
      notes.innerHTML = `
        Покрытие: <b>${Number(coverPct ?? 0).toFixed(2)}%</b><br/>
        Оценка ожидания: ~ <b>${Number(waitMin ?? 0).toFixed(1)} мин</b><br/>
        <span class="opacity-70">Заливка — объединение всех H3 на расстоянии R (k-rings) от опорных точек.</span>
      `;
    }
  }

  // ---------- drawing
function hexPolygon(h3index, opts = {}) {
  try {
    const raw = h3.cellToBoundary(h3index, true);
    const coords = raw.map(([lng, lat]) => [lat, lng]);
    return L.polygon(
      coords,
      Object.assign(
        {
          color: '#7c3aed',   // БЫЛО '#8b5cf6'
          weight: 2,          // БЫЛО 1.2
          fill: false,
          opacity: 1          // БЫЛО 0.9
        },
        opts
      )
    );
  } catch { return null; }
}


  function drawCenters(centers) {
    for (const c of centers) {
      const poly = hexPolygon(c.h3);
      poly && poly.addTo(layerPoly);
      const m = L.circleMarker([c.lat, c.lon], {
        radius: 3.5, weight:1, opacity:1, fillOpacity:0.9, color:'#6366f1'
      }).addTo(layerPts);
      m.bindPopup(`
        <div style="font:12px/1.35 Inter,system-ui,Segoe UI,Roboto,Arial">
          <div style="margin-bottom:4px"><b>Опорная ячейка (H3)</b></div>
          <div><b>h3:</b> ${c.h3}</div>
          <div><b>lat/lon:</b> ${c.lat.toFixed(6)}, ${c.lon.toFixed(6)}</div>
        </div>
      `, { maxWidth: 280, closeButton: true });
    }
  }

  function drawCoverage(centers, R) {
    if (!centers?.length || R<=0) return;
    const covered = new Set();
    for (const c of centers) {
      const ring = h3.gridDisk(c.h3, R);
      for (const h of ring) covered.add(h);
    }
    let drawn = 0, MAX = 12000;
    covered.forEach(h3i => {
      if (drawn >= MAX) return;
      const poly = hexPolygon(h3i, { color:'#a78bfa', weight:0.8, fill:true, fillOpacity:0.12, opacity:0.6 });
      poly && poly.addTo(layerCover);
      drawn++;
    });
  }

  function drawAll(data, R) {
    clearLayers();
    if (!data?.centers?.length) return;
    drawCoverage(data.centers, R);
    drawCenters(data.centers);
  }

  // ---------- fetch cover
  let inFlight = null, lastFetchId = 0;
  async function fetchCover() {
    const {k, R, hour} = readParams();
    const p = new URLSearchParams({ k:String(k), R:String(R), hour:String(hour) });

    try { inFlight?.abort(); } catch {}
    const ac = new AbortController(); inFlight = ac;
    const fid = ++lastFetchId;

    const r = await fetch(`/api/cover?${p.toString()}&_=${Date.now()}`, { cache:'no-store', signal: ac.signal }).catch(()=>null);
    if (!r || !r.ok) return null;
    const j = await r.json().catch(()=>null);
    if (fid !== lastFetchId) return null;
    return j;
  }

  // ---------- динамический предел для k (по реальному числу ячеек со спросом)
  async function refreshKBounds() {
    const hour = getHourValue();
    const p = new URLSearchParams({ hour:String(hour), use_end:'0', res:'8', top:'4000' });
    const r = await fetch(`/api/demand?${p.toString()}&_=${Date.now()}`, { cache:'no-store' }).catch(()=>null);
    const j = r && r.ok ? await r.json().catch(()=>null) : null;
    const nCells = Math.max(1, Number(j?.items?.length ?? 50));
    const maxK = Math.min(300, nCells); // держим вменяемый максимум

    const kEl = $('#coverK');
    if (kEl) {
      kEl.max = String(maxK);
      if (!Number(kEl.value)) kEl.value = String(Math.max(1, Math.min(100, Math.round(maxK * 0.2))));
      if (Number(kEl.value) > maxK) kEl.value = String(maxK);
    }
    syncLabels(maxK);
  }

  // ---------- main update
  async function update() {
    if (!window.map || !isActive()) { clearLayers(); return; }
    ensureLayers();
    syncLabels();

    const d = await fetchCover();
    if (!d) { clearLayers(); setLegend(0,0); return; }
    setLegend(Number(d.cover||0), Number(d.wait_min||0));
    const params = readParams();
    drawAll(d, params.R);
  }

  // экспорт для core.js
  window.__cover_draw = update;

  // ---------- animation (автоплей суток)
  function toggleAnimation() {
    if (state.anim.playing) {
      state.anim.playing = false;
      clearInterval(state.anim.timer); state.anim.timer = null;
      const btn = playBtn(); if (btn) btn.textContent = '▶︎';
      return;
    }
    state.anim.playing = true;
    const btn = playBtn(); if (btn) btn.textContent = '⏸';

    state.anim.timer = setInterval(async () => {
      const next = (getHourValue() + 1) % 24;
      setHourValue(next);
      await refreshKBounds();
      await update();
    }, state.anim.stepMs);
  }

  // ---------- wiring
  function wire() {
    $('#coverK')?.addEventListener('input', () => { syncLabels(); update(); });
    $('#coverR')?.addEventListener('input', () => { syncLabels(); update(); });
    // поддержим И range, И select
    hourEl()?.addEventListener('input', async () => { syncLabels(); await refreshKBounds(); update(); });
    hourEl()?.addEventListener('change', async () => { syncLabels(); await refreshKBounds(); update(); });
    playBtn()?.addEventListener('click', toggleAnimation);
  }

  // ---------- init
  function init() {
    const t = setInterval(async () => {
      if (window.map && (document.getElementById('panel-cover') || document.querySelector('.tab[data-tab="cover"]'))) {
        clearInterval(t);
        ensureLayers();
        wire();
        await refreshKBounds();
        syncLabels();
        if (isActive()) update();
      }
    }, 120);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
