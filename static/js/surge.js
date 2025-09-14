// static/js/surge.js — Surge-кандидаты (MVP) + автопрокрутка + ограничение областью карты
(() => {
  const $  = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  const isActive = () => document.querySelector('.tab.tab-active')?.dataset.tab === 'surge';

  let layer = null, labels = null;
  let inFlight = null, lastReq = 0;
  let anim = { playing:false, timer:null, stepMs:900 };
  let firstFit = true;

  // ---------- helpers ----------
  function ensureLayers() {
    if (!layer)  layer  = L.layerGroup();
    if (!labels) labels = L.layerGroup();
    if (window.map) {
      if (!window.map.hasLayer(layer))  layer.addTo(window.map);
      if (!window.map.hasLayer(labels)) labels.addTo(window.map);
    }
  }
  function clearLayers() { try { layer?.clearLayers(); labels?.clearLayers(); } catch(_){} }

  // H3 -> polygon in [lat, lon]
  function h3Boundary(h) {
    try {
      const fn = (h3.cellToBoundary || h3.h3ToGeoBoundary);
      // ВАЖНО: НЕ просим GeoJSON-формат (он вернёт [lng, lat])
      const arr = (fn.length >= 2) ? fn(String(h), false) : fn(String(h));
      return (arr || []).map(([lat, lon]) => [lat, lon]);
    } catch (_) { return []; }
  }
  function h3Center(h) {
    try {
      const [lat, lon] = (h3.cellToLatLng || h3.h3ToGeo)(String(h));
      return [lat, lon];
    } catch (_) { return [NaN, NaN]; }
  }
  const surgeColor = (idx) => {
    const pal = ['#fff7cc','#ffe080','#ffc247','#ff9a2b','#ff6d1f','#ef4423','#d72628'];
    const t = Math.max(0, Math.min(1, (Number(idx||1)-1.0)/1.0)); // 1..2
    const i = Math.max(0, Math.min(pal.length-1, Math.floor(t*(pal.length-1))));
    return pal[i];
  };
  const pointInBounds = (lat, lon) => window.map?.getBounds().contains([lat, lon]);

  // ---------- UI bootstrap ----------
  function ensureUi() {
    const panel = $('#panel-surge');
    if (!panel) return;

    // ▶︎/⏸ рядом с «Час»
    if (!$('#surgePlay')) {
      const lab = panel.querySelector('label.text-sm') || panel.querySelector('label');
      if (lab) {
        const btn = document.createElement('button');
        btn.id = 'surgePlay';
        btn.type = 'button';
        btn.textContent = '▶︎';
        btn.title = 'Автопрокрутка 0→23';
        btn.style.cssText = 'margin-left:6px;padding:0 6px;border-radius:6px;border:1px solid #3a475f;background:#25304a;color:#fff;height:20px;';
        btn.addEventListener('click', toggleAnim);
        lab.appendChild(btn);

        const help = document.createElement('button');
        help.type = 'button';
        help.textContent = '？';
        help.title = 'Показываем ячейки, где прогноз на выбранный час заметно выше обычного уровня (медианы). В попапе — индекс всплеска и рекомендуемый множитель.';
        help.style.cssText = 'margin-left:6px;width:20px;height:20px;border-radius:50%;border:1px solid #3a475f;background:#25304a;color:#fff;font-weight:700;';
        lab.appendChild(help);
      }
    }

    // чекбокс «ограничить областью»
    if (!$('#surgeLimitWrap')) {
      const wrap = document.createElement('div');
      wrap.id = 'surgeLimitWrap';
      wrap.className = 'mt-2 text-sm';
      wrap.innerHTML = `
        <label class="inline-flex items-center gap-2">
          <input id="surgeLimit" type="checkbox">
          Ограничить расчёт областью карты <span id="surgeCov" class="opacity-70"></span>
        </label>
        <button id="surgeLimitHelp" type="button"
                title="Считаем и показываем surge только для ячеек внутри текущего окна карты. В скобках — доля спроса этого часа, попадающая в окно."
                style="margin-left:6px;width:20px;height:20px;border-radius:50%;border:1px solid #3a475f;background:#25304a;color:#fff;font-weight:700;">？</button>
      `;
      panel.appendChild(wrap);
      $('#surgeLimit')?.addEventListener('change', () => { update(); wireMoveend(); });
      $('#surgeLimitHelp')?.addEventListener('click', () =>
        alert('Если включено — берём в расчёт только ячейки внутри видимого окна. В скобках показываем «охват» — какую долю спроса выбранного часа покрывает текущее окно.')
      );
    }
  }

  function wireMoveend() {
    const fn = async () => { if ($('#surgeLimit')?.checked) await updateCoverage(); };
    window.map?.off('moveend', fn);
    if ($('#surgeLimit')?.checked) window.map?.on('moveend', fn);
  }

  // ---------- fetch ----------
  async function fetchSurge(hour) {
    try { inFlight?.abort(); } catch {}
    const ac = new AbortController();
    inFlight = ac; lastReq += 1; const rid = lastReq;

    const r = await fetch(`/api/surge_candidates?hour=${hour}&_=${Date.now()}`, { cache: 'no-store', signal: ac.signal }).catch(() => null);
    if (!r || !r.ok) return null;
    const j = await r.json().catch(() => null);
    if (rid !== lastReq) return null;
    return j;
  }

  // охват: % спроса внутри текущего окна
  async function updateCoverage() {
    const hour = Number($('#surgeHour')?.value || 0);
    const r = await fetch(`/api/demand?hour=${hour}&_=${Date.now()}`, { cache:'no-store' }).catch(()=>null);
    if (!r || !r.ok) { $('#surgeCov') && ($('#surgeCov').textContent = ''); return; }
    const d = await r.json().catch(()=>null);
    const total = Number(d?.meta?.total || 0);
    if (!total) { $('#surgeCov') && ($('#surgeCov').textContent = ''); return; }

    const b = window.map.getBounds();
    let inside = 0;
    (d.items || []).forEach(it => {
      const [lat, lon] = h3Center(it.h3);
      if (b.contains([lat, lon])) inside += Number(it.count || 0);
    });
    const pct = Math.max(0, Math.min(100, (inside / total) * 100));
    $('#surgeCov') && ($('#surgeCov').textContent = ` (охват ${pct.toFixed(0)}%)`);
  }

  // ---------- draw ----------
  async function update() {
    if (!window.map || !isActive()) { clearLayers(); return; }
    ensureUi();
    ensureLayers();
    clearLayers();

    const h = Number($('#surgeHour')?.value || 18);
    $('#surgeHourVal') && ($('#surgeHourVal').textContent = String(h));

    const limit = !!$('#surgeLimit')?.checked;
    if (limit) await updateCoverage();
    else { $('#surgeCov') && ($('#surgeCov').textContent = ''); }

    const data = await fetchSurge(h);
    if (!data) return;

    const pts = [];
    (data.items || []).forEach(it => {
      const [clat, clon] = h3Center(it.h3);
      if (limit && !pointInBounds(clat, clon)) return;

      const poly = h3Boundary(it.h3);
      if (!poly.length) return;

      const col = surgeColor(it.index || 1.0);
      const pg = L.polygon(poly, { color:'#1f2937', weight:1, fillOpacity:.6, fillColor:col })
        .bindPopup(`
          <div style="font:12px/1.35 Inter,system-ui,Segoe UI,Roboto,Arial">
            <b>Индекс всплеска:</b> ${(it.index||1).toFixed(2)}<br/>
            <b>Реком. множитель:</b> ×${(it.coef||1).toFixed(1)}
          </div>
        `, { maxWidth: 280, closeButton: true })
        .addTo(layer);

      const c = pg.getBounds().getCenter();
      L.marker([c.lat, c.lng], {
        icon: L.divIcon({
          className: '',
          html: `<div style="background:#0b0e14;color:blue;font-weight:bold;font-size:16px;padding:2px 4px;border-radius:6px;border:1px solid #444;font-family:system-ui,Arial">×${(it.coef||1).toFixed(1)}</div>`
        })
      }).addTo(labels);

      try { pg.getLatLngs()[0].forEach(ll => pts.push([ll.lat, ll.lng])); } catch(_) {}
    });

    // fitBounds только при первом заходе на вкладку
    if (firstFit && pts.length) {
      try { window.map.fitBounds(L.latLngBounds(pts), { padding:[20,20] }); } catch(_) {}
      firstFit = false;
    }
  }

  // ---------- animation ----------
  function toggleAnim() {
    if (anim.playing) {
      anim.playing = false;
      clearInterval(anim.timer); anim.timer = null;
      const b = $('#surgePlay'); if (b) b.textContent = '▶︎';
      return;
    }
    anim.playing = true;
    const b = $('#surgePlay'); if (b) b.textContent = '⏸';
    const hourEl = $('#surgeHour'); if (!hourEl) return;
    anim.timer = setInterval(async () => {
      const cur = Number(hourEl.value || 0);
      const next = (cur + 1) % 24;
      hourEl.value = String(next);
      $('#surgeHourVal') && ($('#surgeHourVal').textContent = String(next));
      await update();
    }, anim.stepMs);
  }

  // ---------- wiring ----------
  function wire() {
    $('#surgeHour')?.addEventListener('input', () => { firstFit=false; update(); });
    $$('.tab').forEach(T => {
      T.addEventListener('click', () => {
        if (T.dataset.tab === 'surge') { firstFit = true; update(); }
        else if (anim.playing) toggleAnim();
      });
    });
    wireMoveend();
  }

  // ---------- init ----------
  function init() {
    const t = setInterval(() => {
      if (window.map && $('#panel-surge')) {
        clearInterval(t);
        ensureUi();
        wire();
        if (isActive()) update();
      }
    }, 120);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
