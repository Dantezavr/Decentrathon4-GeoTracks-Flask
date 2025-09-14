// static/js/core.js — базовая инициализация карты, вкладок и загрузки CSV
// НЕ ES-модуль, подключается обычным <script src="/static/js/core.js"></script>

(() => {
  const $  = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // ---------------------------
  // 1) Создать карту и слои
  // ---------------------------
  function createMap() {
    const map = L.map('map', { zoomControl: true }).setView([20, 0], 2);
    const base = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap',
      maxZoom: 19
    }).addTo(map);

    const hexLayer   = L.layerGroup().addTo(map);
    const overlayLay = L.layerGroup().addTo(map);

    window.map       = map;
    window.hexLayer  = hexLayer;
    window.overlay   = overlayLay;
    window.__baseTileLayer = base;
  }

  // --------------------------------
  // 1.1) Централизованная очистка оверлеев
  // --------------------------------
  function clearMapOverlays() {
    if (!window.map) return;
    // слои
    window.map.eachLayer(l => {
      if (l === window.__baseTileLayer || l instanceof L.TileLayer) return;
      try {
        if (typeof l.clearLayers === 'function') l.clearLayers();
        else window.map.removeLayer(l);
      } catch (_) {}
    });
    // НОВОЕ: снести все чужие controls (легенды и т.п.), кроме zoom
    const cc = document.querySelector('.leaflet-control-container');
    cc?.querySelectorAll('.leaflet-control:not(.leaflet-control-zoom)').forEach(n => n.remove());

    // (опц.) если модуль безопасности держит ссылку на легенду — попросим убрать
    window.__safety_legend_off?.();
  }


    // --------------------------------
  // 2) KPI карточки (шапка)
  // --------------------------------
  async function loadKpis() {
    try {
      const d = await (await fetch('/api/kpis?_=' + Date.now())).json();
      $('#kpi-trips').textContent = (d.trips ?? '—').toLocaleString('ru-RU');
      $('#kpi-hot').textContent   = d.hot_hexes ?? '—';
      $('#kpi-risk').textContent  = d.top_risk ?? '—';
      $('#kpi-anom').textContent  = d.anomalies ?? '—';
    } catch (e) {}
  }

  // --------------------------------
  // 3) Подогнать карту к датасету
  // --------------------------------
  async function fitToDataset() {
    try {
      const d = await (await fetch('/api/bounds?_=' + Date.now())).json();
      if (!d || !d.bounds) return;
      const b = L.latLngBounds(d.bounds[0], d.bounds[1]);
      window.map.fitBounds(b, { padding: [20, 20] });
    } catch (e) {}
  }

  // --------------------------------
  // 4) Загрузка CSV
  // --------------------------------
  function wireUpload() {
    const fileInput = $('#fileInput');
    const uploadBtn = $('#uploadBtn');
    if (!fileInput || !uploadBtn) return;

    uploadBtn.addEventListener('click', async () => {
      if (!fileInput.files?.length) {
        alert('Выбери CSV-файл.'); return;
      }
      const fd = new FormData();
      fd.append('file', fileInput.files[0], fileInput.files[0].name);

      uploadBtn.disabled = true;
      uploadBtn.textContent = 'Загружаю...';
      try {
        const r = await fetch('/upload?_=' + Date.now(), { method: 'POST', body: fd });
        const d = await r.json();
        if (!d.ok) {
          alert('Ошибка: ' + (d.error || 'неизвестно'));
        } else {
          alert('Готово! Загружено поездок: ' + d.rows);
          await loadKpis();
          await fitToDataset();
          // Перерисуем активную вкладку
          const active = document.querySelector('.tab.tab-active')?.dataset.tab || 'demand';
          document.querySelector(`.tab[data-tab="${active}"]`)?.click();
        }
      } catch (e) {
        alert('Ошибка сети: ' + e);
      } finally {
        uploadBtn.disabled = false;
        uploadBtn.textContent = 'Загрузить CSV';
      }
    });
  }

  // --------------------------------
  // 5) Вкладки и панели слева
  // --------------------------------
  function wireTabs() {
    const panels = {
      demand: $('#panel-demand'),
      safety: $('#panel-safety'),
      alloc:  $('#panel-alloc'),
      surge:  $('#panel-surge'),
      cover:  $('#panel-cover'),
    };

    const legendTitle = $('#legendTitle');

    $$('.tab').forEach(btn => {
      btn.addEventListener('click', () => {
        // 0) Очистить текущие оверлеи, чтобы не наслаивались
        clearMapOverlays();

        // 1) переключаем активную кнопку
        $$('.tab').forEach(t => t.classList.remove('tab-active'));
        btn.classList.add('tab-active');

        // 2) показываем нужную панель
        Object.values(panels).forEach(p => p?.classList.add('hide'));
        (panels[btn.dataset.tab] || panels.demand)?.classList.remove('hide');

        // 3) заголовок легенды
        const titles = {
          demand: 'Теплокарта спроса',
          safety: 'Маяки безопасности',
          alloc:  'Распределение',
          surge:  'Surge-кандидаты',
          cover:  'Гарантия покрытия'
        };
        legendTitle.textContent = titles[btn.dataset.tab] || 'Теплокарта спроса';

		// 4) триггер соответствующего модуля
		if (btn.dataset.tab === 'demand') {
		  $('#hmFrom')?.dispatchEvent(new Event('input'));
		} else if (btn.dataset.tab === 'safety') {
		  window.__safety_draw?.();
		} else if (btn.dataset.tab === 'surge') {
		  $('#surgeHour')?.dispatchEvent(new Event('input'));
		} else if (btn.dataset.tab === 'alloc') {
		  window.__alloc_draw?.();             // распределение
		} else if (btn.dataset.tab === 'cover') {
		  window.__cover_draw?.();             // Гарантия покрытия  <-- добавить это
		}
      });
    });

    // активируем первую вкладку при старте
    document.querySelector('.tab[data-tab="demand"]')?.click();
  }

  // --------------------------------
  // Старт
  // --------------------------------
  document.addEventListener('DOMContentLoaded', async () => {
    createMap();
    wireUpload();
    wireTabs();
    await loadKpis();
    await fitToDataset();
  });

  window.loadKpis       = loadKpis;
  window.fitToDataset   = fitToDataset;
  window.clearOverlays  = clearMapOverlays;
})();
