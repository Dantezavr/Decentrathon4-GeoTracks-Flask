// static/js/heatmap.js — v15.1
// • TopN теперь вставляется сразу ПОСЛЕ #hmAgg (не выплывает в другие панели)
// • Палитра фиксирована (зелёная, более контрастная)
// • Регистрация групп в ядре для авто-очистки между вкладками

(() => {
  const $  = (s)=>document.querySelector(s);
  const $$ = (s)=>Array.from(document.querySelectorAll(s));

  // Палитра (7 шагов — чуть контрастнее)
  const PALETTES = { default: ['#eaf6ef','#cdebd9','#9ed8bb','#6ecaa0','#3ebc86','#1f9c6b','#0b7a52'] };

  // ---------- Help content (кейс-ориентировано) ----------
  const HELP = {
    hours: `
      <b>Интервал часов</b><br/>
      Считаем данные <i>включительно</i> от «С» до «По». Если «С» > «По», окно идёт <i>через полночь</i> (напр., 22→02).<br/><br/>
      <b>Как это работает:</b> берём обезличенные посадки, агрегируем по часам и H3-сотам, затем сводим по выбранному окну.<br/>
      <b>Как считаем:</b> пусть W — множество часов окна. Тогда базовый ряд по ячейке c — это {m<sub>c</sub>(h)} для h∈W, где m<sub>c</sub>(h) — число поездок в час h (в зависимости от режима «Старт/Финиш»).<br/>
      <b>Когда применять:</b>
      <ul style="margin:6px 0 0 16px;">
        <li>обед / вечерний пик;</li>
        <li>«после концерта» или матча;</li>
        <li>ночные окна (через 00:00) для аэропортов/вокзалов.</li>
      </ul>
      <b>Для InDrive:</b> окно задаёт <i>операционное</i> время, за которое планируем покрытие и миссии.`,
    agg: `
      <b>Агрегация по часам</b><br/>
      <b>Сумма</b> — общий объём поездок за окно (где нужно больше машин всего).<br/>
      <b>Среднее</b> — «типичный» час в окне (удобно сравнивать 1ч vs 3ч).<br/>
      <b>Максимум</b> — пиковая нагрузка (где «узкое место», куда подтянуть водителей заранее).<br/><br/>
      <b>Как считаем:</b>
      <div style="margin-left:10px">
        Σ:  M<sub>sum</sub>(c) = Σ<sub>h∈W</sub> m<sub>c</sub>(h)<br/>
        Avg: M<sub>avg</sub>(c) = (1/|W|) · Σ<sub>h∈W</sub> m<sub>c</sub>(h)<br/>
        Max: M<sub>max</sub>(c) = max<sub>h∈W</sub> m<sub>c</sub>(h)
      </div>
      <b>Для InDrive:</b> <i>сумма</i> — план объёмов; <i>максимум</i> — превентивный surge/миссии; <i>среднее</i> — бенчмаркинг районов.`,
    res: `
      <b>H3-разрешение</b><br/>
      r7 — крупно (районы), r8 — средне (кварталы), r9 — детально (улицы/кластеры дворов). Если бэкенд не отдаёт r9, фронт <i>детализирует</i> r8 до r9 (апсемплинг).<br/><br/>
      <b>Как считаем (апсемплинг):</b>
      <div style="margin-left:10px">
        если значение v известно на родительской ячейке p, то для каждого дочернего c∈children(p):<br/>
        v(c) = v(p) / N<sub>children</sub>  &nbsp; (для r8→r9 в H3 обычно N=7)
      </div>
      <b>Для InDrive:</b>
      <ul style="margin:6px 0 0 16px;">
        <li><b>r7</b> — стратегия по районам;</li>
        <li><b>r8</b> — план смен/геозон;</li>
        <li><b>r9</b> — точечные спот-пикапы у ТРЦ/школ/рынков.</li>
      </ul>`,
    useEnd: `
      <b>Старт/Финиш</b><br/>
      <b>Старт поездок</b> — анализ ячеек <i>подбора</i> (где забирать).<br/>
      <b>Финиш поездок</b> — ячейки <i>выгрузки</i> (куда привозим).<br/><br/>
      <b>Практическая ценность:</b>
      <ul style="margin:6px 0 0 16px;">
        <li><b>Старт</b> — карта точек подбора: куда ставить водителей, какие «пункты встречи» и миссии рекомендовать.</li>
        <li><b>Финиш</b> — показывает, <i>где окажутся машины через 10–30 минут</i>: для репозиционирования после развозов, поиска «раковин» (много выгрузок — мало подхватов), планирования конца смен и выявления асимметрий потоков.</li>
      </ul>
      <b>Как считаем:</b> m<sub>c</sub>(h) формируется фильтром по <i>точке старта</i> или <i>точке окончания</i> каждой поездки в час h (остальная математика — как в «Агрегации»).`,
    meet: `
      <b>Пункты встречи</b><br/>
      Это удобные места для <b>встречи водителя и пассажира</b>: можно безопасно остановиться, точка легко объяснима и регулярно используется другими поездками.<br/><br/>
      <b>Как считаем:</b> сводный балл стабильного подбора (Stable Pickup Score):<br/>
      <div style="margin-left:10px">
        S(c) = F(c) − α · R(c) − β · V(c), &nbsp; где<br/>
        F(c) — стабильный поток стартов (например, медиана/среднее m<sub>c</sub>(h) по суткам, нормированная в [0;1]);<br/>
        R(c) — риск остановки (доля «резких» манёвров/торможений в первые 100–150 м и/или счёт аномалий безопасности, норм. в [0;1]);<br/>
        V(c) — вариативность по часам (коэфф. вариации: std/mean по {m<sub>c</sub>(h)}, норм. в [0;1]);<br/>
        α, β — веса (по умолчанию ~0.5/0.5, можно калибровать).
      </div>
      Чем выше S(c), тем надёжнее точка для назначения встречи (меньше отмен/созвонов, быстрее посадка).`,
    delta: `
      <b>Отклонение от обычного часа</b><br/>
      Показывает, <i>насколько сейчас необычно</i> для ячейки: рост/падение относительно «нормы». Шкала симметричная (−…%, +…%).<br/><br/>
      <b>Как считаем:</b>
      <div style="margin-left:10px">
        Δ(c) = ( M(c) − B(c) ) / B(c), &nbsp; где<br/>
        M(c) — выбранная метрика (сумма/среднее/макс) для текущего окна;<br/>
        B(c) — базовая «норма» за этот час суток (среднее в сутки по тому же часу).<br/>
        Для легенды берём max по |Δ| для симметрии: min = −max|Δ|, max = +max|Δ|.
      </div>
      <b>Зачем:</b> ловить всплески/провалы (концерт, ливень, ярмарка), которые не видны на абсолютной сумме.`,
    topn: `
      <b>Подсветить лидеров (N)</b><br/>
      Помечает <i>N</i> лучших сот по <u>текущей метрике</u> (сумма/среднее/макс или Δ). В кружке — <b>ранг</b> (1 — лучший).<br/><br/>
      <b>Как считаем:</b>
      <div style="margin-left:10px">
        упорядочиваем ячейки по M(c) по убыванию и берём первые N; при равенстве — дополнительная сортировка по id (стабильность).
      </div>
      <b>Для InDrive:</b> быстрый выбор зон для буста/миссий, приоритезация выезда.`,
    anim: `
      <b>Анимация суток</b><br/>
      Прокручивает часы последовательно (0→23), чтобы увидеть, как «мигрирует» спрос в течение дня.<br/>
      <b>Как считаем:</b> на каждом шаге t считаем M<sub>t</sub>(c) по окну [t;t] (или выбранному окну) и перерисовываем карту.`,
    smooth: `
      <b>Сгладить соседями (k-ring)</b><br/>
      Усредняет значение ячейки с её соседями в радиусе k (0–2) — убирает шум на детальном уровне r9.<br/>
      <b>Как считаем:</b>
      <div style="margin-left:10px">
        M′(c) = (1 / |D<sub>k</sub>(c)|) · Σ<sub>x∈D<sub>k</sub>(c)</sub> M(x), где D<sub>k</sub>(c) — k-ring (disk) вокруг c.
      </div>`,
    reset: `
      <b>Сброс вида</b><br/>
      Центрирует карту по текущим слоям (теплосоты, лидеры, пункты встречи).`
  };
  // --- state ---
  let layer=null, overlay=null, labels=null;
  let dataA=[], metaA={min:0,max:1,total:0};
  let globalRef=null, globalKey=null;
  let animPlaying=false;
  const ui = { agg:'sum', hours:[], hoursCount:1 };

  // --- utils h3/leaflet ---
  function ensureLayers(map){
    if(!layer){ layer=L.layerGroup().addTo(map); }
    if(!overlay){ overlay=L.layerGroup().addTo(map); }
    if(!labels){ labels=L.layerGroup().addTo(map); }
    // регистрируем один раз
    if(!layer.__registered){
      window.__registerFeatureGroup?.(layer, overlay, labels);
      layer.__registered = overlay.__registered = labels.__registered = true;
    }
  }
  const parseRes = v => { const m=String(v||'').match(/\d+/); return m?+m[0]:(+v||8); };
  const h3Boundary = (id)=>{ try{
    const poly = (h3.h3ToGeoBoundary||h3.cellToBoundary)(String(id), true);
    return (poly||[]).map(p=>[p[1],p[0]]);
  }catch{return [];} };
  const h3Res = (id)=> (h3.h3GetResolution||h3.getResolution)?.(String(id));
  const h3Children = (id,r)=> (h3.h3ToChildren||h3.cellToChildren)?.(String(id),r) || [];
  const indexByH3 = items => { const m=new Map(); (items||[]).forEach(x=>m.set(x.h3,x.count)); return m; };

  function colorScale(v,minV,maxV){
    const pal=PALETTES.default, n=pal.length;
    let t = (maxV>minV) ? (v-minV)/(maxV-minV) : 0.5;
    t = Math.max(0,Math.min(1,t));
    const i = Math.max(0, Math.min(n-1, Math.floor(t*(n-1))));
    return pal[i];
  }
  function setLegend(minV,maxV){
    const minEl=$('#legendMin'), maxEl=$('#legendMax'), scale=$('#legendScale');
    const isDelta=$('#hmDelta')?.checked;
    const fmt = v => isDelta ? `${(v*100).toFixed(0)}%`
                             : (Math.abs(v)<10? v.toFixed(1) : Math.round(v)).toLocaleString('ru-RU');
    minEl && (minEl.textContent = isFinite(minV)?fmt(minV):'—');
    maxEl && (maxEl.textContent = isFinite(maxV)?fmt(maxV):'—');
    scale && (scale.style.background = `linear-gradient(90deg, ${PALETTES.default.join(',')})`);
  }
  function smoothKR(items,r){
    r=+r||0; if(r<=0) return items;
    const idx=indexByH3(items), out=[];
    for(const it of items){
      const disk=(h3.gridDisk?h3.gridDisk(it.h3,r):h3.kRing(it.h3,r))||[];
      let s=0,n=0; for(const h of disk){ const v=idx.get(h); if(v!=null){s+=v;n++;} }
      out.push({h3:it.h3, count:n? s/n : it.count});
    }
    return out;
  }
  const makeDelta=(items, base)=> {
    const b=indexByH3(base);
    return items.map(it=>{ const m=b.get(it.h3)||0; return {h3:it.h3, count: m>1e-9? (it.count-m)/m : 0}; });
  };
  const topN=(items,n)=> [...items].sort((a,b)=>b.count-a.count).slice(0,n);
  function upsampleToRes(items, targetRes){
    if(!items?.length) return items;
    const out=new Map();
    for(const it of items){
      const cr=h3Res(it.h3);
      if(cr==null || cr>=targetRes){ out.set(it.h3,(out.get(it.h3)||0)+it.count); continue; }
      const kids=h3Children(it.h3, targetRes);
      if(!kids?.length){ out.set(it.h3,(out.get(it.h3)||0)+it.count); }
      else{
        const v=it.count/kids.length; kids.forEach(c=> out.set(c,(out.get(c)||0)+v));
      }
    }
    return Array.from(out, ([h3id,count])=>({h3:h3id,count}));
  }

  // --- data ---
  async function fetchDemandOnce(p){
    const url = `/api/demand?${Object.entries(p).map(([k,v])=>`${k}=${encodeURIComponent(v)}`).join('&')}&_=${Date.now()}`;
    const r = await fetch(url); if(!r.ok) throw new Error('fetch_fail'); return r.json();
  }
  async function fetchDemandSafe({from,to,agg,res,useEnd}){
    try{ return await fetchDemandOnce({h_from:from,h_to:to,agg,res,use_end:(useEnd?1:0),top:5000}); }
    catch{ return await fetchDemandOnce({h_from:from,h_to:to,agg,res:8,use_end:(useEnd?1:0),top:5000}); }
  }
  async function ensureGlobalRef(){
    const userRes=parseRes($('#hmRes').value);
    const useEnd=$('#hmUseEnd').value==='1';
    const agg=$('#hmAgg').value||'sum';
    const key=`BASE-${userRes}-${useEnd?'end':'start'}-${agg}`;
    if(globalKey===key && globalRef) return globalRef;
    const d=await fetchDemandSafe({from:0,to:23,agg,res:userRes,useEnd});
    let items=d.items, got=d.items?.length? h3Res(d.items[0].h3):null;
    if(got!=null && got<userRes) items=upsampleToRes(d.items,userRes);
    globalKey=key; globalRef={items, meta:d.meta}; return globalRef;
  }

  // --- fit/legend popup ---
  function collectAllBounds(){
    const pts=[];
    layer?.eachLayer?.(l=>{ if(l.getBounds){const b=l.getBounds(); pts.push(b.getSouthWest(),b.getNorthEast());}
                             else if(l.getLatLng){pts.push(l.getLatLng());} });
    labels?.eachLayer?.(l=>{ if(l.getLatLng) pts.push(l.getLatLng()); });
    overlay?.eachLayer?.(l=>{ if(l.getBounds){const b=l.getBounds(); pts.push(b.getSouthWest(),b.getNorthEast());}
                               else if(l.getLatLng){pts.push(l.getLatLng());} });
    return pts.length? L.latLngBounds(pts):null;
  }
  function fitToData(){ const b=collectAllBounds(); if(b){ try{ window.map.fitBounds(b,{padding:[20,20]}); }catch{} } }

  // --- render ---
  function render(map){
    ensureLayers(map); layer.clearLayers(); overlay.clearLayers(); labels.clearLayers();

    let items=[...dataA];
    const delta=$('#hmDelta')?.checked;
    if(delta){
      const base=(globalRef?.items||[]).map(x=>({h3:x.h3,count:(x.count/24)}));
      items=makeDelta(items, base);
    }

    autoTuneHiddenDefaults();
    const r=+($('#hmSmooth')?.value||'0'); if(r>0) items=smoothKR(items,r);

    let minV,maxV;
    if(delta){ const a=Math.max(...items.map(x=>Math.abs(x.count)),1); minV=-a; maxV=a; }
    else{ const vals=items.map(x=>x.count); minV=Math.min(...vals,0); maxV=Math.max(...vals,1); }
    setLegend(minV,maxV);

    const pts=[];
    for(const it of items){
      const b=h3Boundary(it.h3); if(!b.length) continue;
      const color=colorScale(it.count,minV,maxV);
      L.polygon(b,{color:'#0b1020',weight:1,fillOpacity:.65,fillColor:color})
        .bindPopup(hexPopup(it.count)).addTo(layer);
      pts.push(...b);
    }
    if(pts.length){ try{ map.fitBounds(L.latLngBounds(pts),{padding:[20,20]}); }catch{} }

    const n=+($('#hmTopN')?.value||'0');
    if(n>0){
      topN(items,n).forEach((it,idx)=>{
        const b=h3Boundary(it.h3); if(!b.length) return;
        const c=L.polygon(b).getBounds().getCenter();
        L.marker([c.lat,c.lng],{icon:L.divIcon({className:'',html:`<div style="background:#111;color:#fff;width:22px;height:22px;border-radius:11px;border:1px solid #444;display:flex;align-items:center;justify-content:center;font:12px/22px system-ui,Arial;">${idx+1}</div>`})})
          .addTo(labels);
      });
    }

    if($('#meet')?.checked){
      fetch(`/api/meeting_points?_=${Date.now()}`).then(r=>r.json()).then(d=>{
        d.items?.forEach(p=>{
          L.circleMarker([p.lat,p.lon],{radius:5,color:'#22c55e',fillColor:'#22c55e',fillOpacity:.9,weight:1})
           .bindPopup(`<b>Пункт встречи</b><br/>score: ${p.score?.toFixed?.(2)??p.score}`).addTo(overlay);
        });
      }).catch(()=>{});
    }
    updateAggHint();
  }

  function hexPopup(v){
    const isDelta=$('#hmDelta')?.checked;
    const name = {sum:'сумма',avg:'среднее',max:'максимум'}[ui.agg] || ui.agg;
    const valStr = isDelta ? `${(v*100).toFixed(0)}%`
                           : (Math.abs(v)<10? v.toFixed(1) : Math.round(v)).toLocaleString('ru-RU');
    const unit = isDelta ? 'к «норме»' : 'поездок';
    return `<div class='text-sm'><b>Метрика:</b> ${name} (из ${ui.hoursCount} ч.)<br><b>Значение:</b> ${valStr} ${unit}</div>`;
  }

  // --- load ---
  async function loadSeries(){
    const agg=$('#hmAgg').value||'sum';
    const userRes=parseRes($('#hmRes').value);
    const useEnd=$('#hmUseEnd').value==='1';
    const from=+($('#hmFrom').value||'0');
    const to  =+($('#hmTo').value||'0');

    const d=await fetchDemandSafe({from,to,agg,res:userRes,useEnd});

    ui.agg = d.agg || agg;
    ui.hours = Array.isArray(d.hours)?d.hours:[];
    ui.hoursCount=Math.max(1, ui.hours.length || (from===to?1:((from<to)?(to-from+1):(24-from+to+1))));

    let items=d.items, meta=d.meta;
    if(items?.length){
      const got=h3Res(items[0].h3);
      if(got!=null && got<userRes){
        items=upsampleToRes(items,userRes);
        const vals=items.map(x=>x.count);
        meta={total: vals.reduce((a,b)=>a+b,0), min:Math.min(...vals), max:Math.max(...vals)};
      }
    }
    dataA=items; metaA=meta;
  }
  async function loadAll(){ await ensureGlobalRef(); await loadSeries(); render(window.map); }

  function updateAggHint(){
    let box = $('#hmAggHelpText');
    if(!box){
      const sel=$('#hmAgg'); if(!sel) return;
      box=document.createElement('div'); box.id='hmAggHelpText';
      box.className='text-xs text-slate-400 mt-1';
      sel.parentElement.appendChild(box);
    }
    const mapName={sum:'сумма',avg:'среднее',max:'максимум'};
    const label=mapName[ui.agg] || ui.agg;
    box.textContent=`Метрика: ${label} (из ${ui.hoursCount} ч.)`;
  }

  // --- help popovers ---
  function attachHelpSimple(target, html){
    const el=(typeof target==='string')?document.querySelector(target):target;
    if(!el || el.dataset.helpAttached) return; el.dataset.helpAttached='1';
    const btn=document.createElement('button');
    btn.type='button'; btn.title='Что это?'; btn.textContent='?';
    btn.style.cssText='display:inline-block;vertical-align:middle;width:18px;height:18px;margin-left:8px;border-radius:50%;border:1px solid #3a475f;background:#25304a;color:#fff;font-weight:700;font-size:12px;cursor:pointer;line-height:18px;';
    const pop=document.createElement('div');
    pop.style.cssText='position:fixed;z-index:10000;max-width:min(360px,calc(100vw - 32px));min-width:220px;max-height:calc(100vh - 32px);overflow:auto;background:#0b1020;color:#eaeff7;border:1px solid #3a475f;border-radius:10px;padding:10px 12px;box-shadow:0 12px 28px rgba(0,0,0,.5);display:none;';
    pop.innerHTML=html;
    function hide(){ pop.style.display='none'; }
    function onDoc(e){ if(!pop.contains(e.target) && e.target!==btn) hide(); else document.addEventListener('mousedown', onDoc, {once:true}); }
    function onEsc(e){ if(e.key==='Escape') hide(); else document.addEventListener('keydown', onEsc, {once:true}); }
    function show(){
      const m=8; pop.style.visibility='hidden'; pop.style.display='block';
      const pr=pop.getBoundingClientRect(), br=btn.getBoundingClientRect();
      let left=br.right+m, top=br.bottom+m;
      if(left+pr.width>window.innerWidth-m) left=Math.max(m, br.left-pr.width-m);
      if(top+pr.height>window.innerHeight-m) top=Math.max(m, window.innerHeight-pr.height-m);
      pop.style.left=`${left}px`; pop.style.top=`${top}px`; pop.style.visibility='visible';
      document.addEventListener('mousedown', onDoc, {once:true}); document.addEventListener('keydown', onEsc, {once:true});
    }
    btn.addEventListener('click',(e)=>{e.stopPropagation(); (pop.style.display==='block')?hide():show();});
    if(el.type==='checkbox'){ (el.closest('label')||el.parentElement)?.appendChild(btn); } else { el.insertAdjacentElement('afterend', btn); }
    document.body.appendChild(pop);
  }

  function addAllHelps(){
    attachHelpSimple('#hmAgg', HELP.agg);
    attachHelpSimple('#hmUseEnd', HELP.useEnd);
    attachHelpSimple('#hmSmooth', HELP.smooth);
    attachHelpSimple('#hmDelta', HELP.delta);
    attachHelpSimple('#hmTopN', HELP.topn);
    attachHelpSimple('#hmPlay', HELP.anim);
  }

  // --- UI composition ---
  function ensureSimpleControls(){
    const panel = $('#panel-demand'); if(!panel) return;

    // Анимация суток под выбором времени
    if(!$('#hmPlay')){
      const host=$('#hmTo')?.parentElement || panel;
      const wrap=document.createElement('div'); wrap.className='mt-2';
      wrap.innerHTML=`<button id="hmPlay" class="text-xs px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500">▶︎ Анимация суток</button>`;
      host.insertAdjacentElement('afterend', wrap);
      $('#hmPlay').addEventListener('click', async ()=>{
        animPlaying=!animPlaying; $('#hmPlay').textContent = animPlaying ? '⏸ Остановить' : '▶︎ Анимация суток';
        while(animPlaying){
          const cur=(+($('#hmFrom').value||'0')+1)%24;
          $('#hmFrom').value=cur; $('#hmTo').value=cur;
          await loadAll(); await new Promise(r=>setTimeout(r,800));
        }
      });
    }

    // Сглаживание
    if(!$('#hmSmooth')){
      const el=document.createElement('div'); el.className='mt-2';
      el.innerHTML=`<div class="text-sm mb-1">Сгладить соседями (k-ring): <b id="hmSmoothVal">0</b></div>
                    <input id="hmSmooth" type="range" min="0" max="2" step="1" value="0" class="w-full">`;
      panel.appendChild(el);
      $('#hmSmooth').addEventListener('input', ()=>{
        $('#hmSmoothVal').textContent=$('#hmSmooth').value;
        $('#hmSmooth').dataset._touched='1';
        render(window.map);
      });
    }

    // Δ — под сглаживанием
    if(!$('#hmDelta')){
      const el=document.createElement('div'); el.className='mt-2';
      el.innerHTML=`<label class="text-sm"><input id="hmDelta" type="checkbox" class="mr-2">Отклонение от обычного часа</label>`;
      const anchor=$('#hmSmooth')?.closest('div') || panel.lastElementChild || panel;
      anchor.insertAdjacentElement('afterend', el);
      $('#hmDelta').addEventListener('change', loadAll);
    }

    // TopN — СРАЗУ ПОСЛЕ селекта #hmAgg (а не после панели)
    if(!$('#hmTopN')){
      const el=document.createElement('div'); el.className='mt-2 text-sm';
      el.innerHTML=`Подсветить лидеров (N): <input id="hmTopN" type="number" min="0" max="50" value="0" class="w-16 border rounded p-1 bg-transparent ml-2">`;
      const aggSelect = $('#hmAgg');
      aggSelect?.insertAdjacentElement('afterend', el);
      $('#hmTopN').addEventListener('input', ()=>render(window.map));
    }
  }

  function autoTuneHiddenDefaults(){
    const res=parseRes($('#hmRes').value);
    if($('#hmSmooth') && !$('#hmSmooth').dataset._touched){
      const auto=(res>=7 && res<=9)?1:0;
      $('#hmSmooth').value=auto; $('#hmSmoothVal') && ($('#hmSmoothVal').textContent=String(auto));
    }
  }

  function wireBase(){
    ['hmAgg','hmRes','hmUseEnd','hmFrom','hmTo'].forEach(id=>{
      const el=$('#'+id); if(!el) return;
      el.addEventListener('input', loadAll);
      el.addEventListener('change', loadAll);
    });
    $('#meet')?.addEventListener('change', ()=>render(window.map));
    $('#btnReset')?.addEventListener('click',(e)=>{ e.preventDefault(); fitToData(); });
  }

  function init(){
    const t=setInterval(()=>{
      if(window.map && $('#panel-demand')){
        clearInterval(t);
        ensureLayers(window.map);
        ensureSimpleControls();
        wireBase();
        addAllHelps();
        loadAll();
      }
    },120);
  }

  document.addEventListener('DOMContentLoaded', init);
})();