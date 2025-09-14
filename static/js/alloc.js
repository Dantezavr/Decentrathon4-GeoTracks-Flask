// static/js/alloc.js — Распределение водителей (Auto-N + bbox + почасовая прокрутка)
// v3.4 (чистый Auto-N, без safety/μ/N/α):
//  • Бэк считает N сам (auto=1), фронт только визуализирует.
//  • Ограничение расчёта видимой областью карты (bbox).
//  • Почасовой слайдер + автопрокрутка ▶︎/⏸.
//  • Подробные "?"-подсказки и развёрнутое описание панели.
//  • Дебаунс перерисовок и защита от гонок ответов.

(() => {
  const $  = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  // ---------- слой ----------
  let allocLayer = null;
  function ensureLayer() {
    if (!allocLayer) allocLayer = L.layerGroup();
    if (window.map && !window.map.hasLayer(allocLayer)) allocLayer.addTo(window.map);
  }
  function clearLayer(){ if (allocLayer) allocLayer.clearLayers(); }
  const isAllocActive = () => document.querySelector('.tab.tab-active')?.dataset.tab === 'alloc';

  const colorMain = '#3b82f6';
  const radiusByDrivers = (d) => Math.max(40, Math.min(320, 22 * Math.sqrt(Number(d || 0))));

  // ---------- helpers ----------
  const toast = (text, ms=1400) => { const el = document.createElement('div');
    el.textContent = text;
    el.style.cssText='position:fixed;left:20px;bottom:22px;background:#111827;color:#fff;padding:8px 10px;border-radius:8px;font-size:12px;opacity:.95;z-index:20000';
    document.body.appendChild(el); setTimeout(()=>el.remove(), ms);
  };
  function helpBadge(title) {
    const s = document.createElement('span');
    s.textContent = ' ?';
    s.title = title;
    s.style.cssText='display:inline-block;margin-left:6px;color:#93c5fd;background:#1e293b;border:1px solid #334155;border-radius:999px;padding:0 6px;font-size:11px;cursor:help';
    return s;
  }

  // ---------- state ----------
  const state = {
    hour: null,           // 0..23 | null => "лучший" на бэке
    playing: false,
    timer: null,
    reqSeq: 0,
    debTimer: null,
    totals: { N: 0, cells: 0 },
  };

  // ---------- UI ----------
  function replacePanelDescription() {
    const p = $('#panel-alloc')?.querySelector('p');
    if (!p) return;
    p.innerHTML = `
      <span class="text-xs text-slate-400">
        Эта панель рассчитывает <b>куда и сколько водителей вывести</b> на выбранный час.
        <br><br>
        Как считаем:
        <ul style="margin-left:14px;list-style:disc">
          <li>берём спрос по H3-ячейкам за выбранный час;</li>
          <li>если включено «Ограничить областью карты», учитываем только видимую часть;</li>
          <li>бэкенд считает <b>N</b> (Auto-N) и распределяет его <b>пропорционально спросу</b>;</li>
          <li>радиус круга ~ √N, чем больше круг — тем больше выдача здесь.</li>
        </ul>
        <br>
        Использование в inDrive: выбери час (или включи ▶︎), двигай карту — так планируем расстановку по районам на пике.
      </span>`;
  }

  function ensureControls() {
    const panel = $('#panel-alloc');
    if (!panel) return;

    // спрячем старые элементы если остались
    $('#allocDrivers')?.closest('div') && ($('#allocDrivers').closest('div').style.display='none');
    $('#allocAlpha')?.closest('div')   && ($('#allocAlpha').closest('div').style.display='none');
    $('#allocHour')?.closest('div')    && ($('#allocHour').closest('div').style.display='none');
    $('#allocSafe')?.closest('label')  && ($('#allocSafe').closest('label').style.display='none');

    replacePanelDescription();

    // 1) итоги
    if (!$('#allocSummary')) {
      const row = document.createElement('div');
      row.id   = 'allocSummary';
      row.style.cssText = 'margin:6px 0 6px;font-size:12px;opacity:.9';
      row.innerHTML = `<div><b>Всего водителей (Auto-N):</b> <span id="allocTotalN">—</span>
                        <span id="allocCells" style="margin-left:8px;opacity:.8"></span></div>`;
      panel.insertBefore(row, panel.children[1] || null);
      row.appendChild(
        helpBadge('Auto-N: общее число водителей N берём из данных спроса за выбранный час в видимой области карты (bbox). Бэкенд под капотом делит суммарный спрос на μ и распределяет N по ячейкам пропорционально спросу.')
      );
    }

    // 2) ограничение областью карты (bbox)
    if (!$('#allocLimitRow')) {
      const row = document.createElement('div');
      row.id = 'allocLimitRow';
      row.style.cssText='margin:6px 0 10px';
      row.innerHTML = `
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input id="allocLimit" type="checkbox" checked>
          <span>Ограничить видимой областью карты</span>
        </label>`;
      panel.appendChild(row);
      row.querySelector('label').appendChild(
        helpBadge('Рассчитывать выдачу только для текущего окна карты. Двигай/зумируй карту — расклад пересчитается под этот район.')
      );

      if (window.map && !window.__alloc_bound_move) {
        window.__alloc_bound_move = true;
        window.map.on('moveend zoomend', () => {
          if (!$('#allocLimit')?.checked) return;
          clearTimeout(state.debTimer);
          state.debTimer = setTimeout(update, 220);
        });
      }
      $('#allocLimit').addEventListener('change', update);
    }

    // 3) время (час) + автоплей
    if (!$('#allocTimeWrap')) {
      const row = document.createElement('div');
      row.id = 'allocTimeWrap';
      row.style.cssText = 'margin:10px 0';
      row.innerHTML = `
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
          <span style="min-width:96px">Время (час)</span>
          <button id="allocPlay" type="button"
            style="padding:2px 8px;border-radius:6px;border:1px solid #3a475f;background:#25304a;color:#fff">▶︎</button>
          <span id="allocHourVal" style="opacity:.9">лучший</span>
        </div>
        <input id="allocHourSlider" type="range" min="0" max="23" step="1" value="0" style="width:220px">`;
      panel.appendChild(row);

      row.querySelector('div').appendChild(
        helpBadge('Почасовой просмотр. Выбери конкретный час или включи ▶︎ — увидишь, как меняется оптимальная расстановка в течение суток.')
      );

      $('#allocPlay').addEventListener('click', toggleAnimation);
      $('#allocHourSlider').addEventListener('input', () => {
        state.hour = Number($('#allocHourSlider').value);
        $('#allocHourVal').textContent = `${String(state.hour).padStart(2,'0')}:00`;
        update();
      });
    }
  }

  // ---------- API ----------
  async function fetchAllocData() {
    const p = new URLSearchParams();
    if (state.hour == null) p.set('hour', 'current');
    else p.set('hour', String(Math.max(0, Math.min(23, state.hour))));
    p.set('auto', '1'); // Auto-N на бэке

    if ($('#allocLimit')?.checked && window.map?.getBounds) {
      const b = window.map.getBounds();
      p.set('bbox', [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map(x=>x.toFixed(6)).join(','));
    }

    const r = await fetch(`/api/alloc?${p.toString()}&_=${Date.now()}`, { cache: 'no-store' });
    return r.ok ? r.json() : { items: [] };
  }

  // ---------- рисуем ----------
  function draw(items) {
    clearLayer();
    if (!isAllocActive()) return;

    if (!items || !items.length) {
      $('#allocTotalN') && ($('#allocTotalN').textContent = '0');
      $('#allocCells')  && ($('#allocCells').textContent  = '(0 ячеек)');
      toast('Нет данных для выбранного часа/области');
      return;
    }

    const N = items.reduce((s, x) => s + Number(x.drivers || 0), 0);
    const cells = items.length;
    state.totals = { N, cells };
    $('#allocTotalN') && ($('#allocTotalN').textContent = N.toLocaleString('ru-RU'));
    $('#allocCells')  && ($('#allocCells').textContent  = `(${cells} яч.)`);

    const hourTxt = (state.hour == null) ? 'лучший' : `${String(state.hour).padStart(2,'0')}:00`;
    const vpBadge = $('#allocLimit')?.checked
      ? `<span style="display:inline-block;margin-left:6px;padding:0 6px;border-radius:999px;background:#25304a;border:1px solid #3a475f;color:#9fb0d1;font-size:10px">viewport</span>` : '';

    for (const it of items) {
      const r = radiusByDrivers(it.drivers ?? 0);
      const circle = L.circle([it.lat, it.lon], {
        radius: r, color: colorMain, weight: 1.2, fillColor: colorMain, fillOpacity: 0.25
      }).addTo(allocLayer);

      const share = state.totals.N > 0 ? Math.round((Number(it.drivers||0)/state.totals.N)*1000)/10 : 0;

      const html = `
        <div style="font-family:Inter,system-ui,Segoe UI,Roboto,Arial;font-size:12px;min-width:220px">
          <div style="margin-bottom:6px"><b>Распределение водителей</b>${vpBadge}</div>
          <div><b>Время:</b> ${hourTxt}</div>
          <div><b>Водителей в ячейке:</b> ${Number(it.drivers ?? 0)} <span style="opacity:.75">(${share}% от N)</span></div>
          ${it.count!=null ? `<div><b>Спрос (час):</b> ${Number(it.count).toFixed(0)}</div>` : ``}
          <div style="margin-top:6px;opacity:.8">N считается как Auto-N на бэке по видимой области. Круги пропорциональны √N.</div>
        </div>`;
      circle.bindPopup(html, { maxWidth: 340, closeButton: true });
    }
  }

  // ---------- апдейт ----------
  async function update() {
    if (!window.map || !isAllocActive()) { clearLayer(); return; }
    window.clearOverlays?.();
    ensureLayer(); ensureControls();

    const seq = ++state.reqSeq;
    try {
      const data = await fetchAllocData();
      if (seq !== state.reqSeq) return;
      draw(data.items || []);
    } catch (_) {}
  }

  // ---------- автоплей ----------
  function toggleAnimation() {
    if (state.playing) {
      state.playing=false; clearInterval(state.timer); state.timer=null;
      $('#allocPlay').textContent='▶︎'; return;
    }
    state.playing=true; $('#allocPlay').textContent='⏸';
    if (state.hour == null) state.hour = 0;
    $('#allocHourSlider').value = String(state.hour);
    $('#allocHourVal').textContent = `${String(state.hour).padStart(2,'0')}:00`;
    state.timer = setInterval(() => {
      state.hour = (state.hour + 1) % 24;
      $('#allocHourSlider').value = String(state.hour);
      $('#allocHourVal').textContent = `${String(state.hour).padStart(2,'0')}:00`;
      update();
    }, 800);
  }

  // ---------- таб-жизненный цикл ----------
  function wireTabLifeCycle() {
    $$('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.tab === 'alloc') update();
        else { if (state.playing) toggleAnimation(); clearLayer(); }
      });
    });
  }

  // ---------- init ----------
  function init() {
    const t = setInterval(() => {
      if (window.map && document.getElementById('panel-alloc')) {
        clearInterval(t);
        ensureLayer();
        ensureControls();
        wireTabLifeCycle();
        state.hour = null; // "лучший" час
        $('#allocHourVal') && ($('#allocHourVal').textContent = 'лучший');
        update();
      }
    }, 120);
  }

  window.__alloc_draw = update;
  document.addEventListener('DOMContentLoaded', init);
})();
