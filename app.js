/* Folia — lector PDF/Word PWA. Todo local (IndexedDB). */
'use strict';
const VERSION = '1.9.0';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

/* ---------- IndexedDB ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('folia', 1);
      r.onupgradeneeded = () => { const d = r.result; d.createObjectStore('docs', { keyPath: 'id' }); d.createObjectStore('files'); };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(store, mode), s = t.objectStore(store), out = fn(s);
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  },
  all() { return this.tx('docs', 'readonly', s => s.getAll()); },
  get(id) { return this.tx('docs', 'readonly', s => s.get(id)); },
  put(d) { return this.tx('docs', 'readwrite', s => s.put(d)); },
  del(id) { return Promise.all([this.tx('docs', 'readwrite', s => s.delete(id)), this.tx('files', 'readwrite', s => s.delete(id))]); },
  file(id) { return this.tx('files', 'readonly', s => s.get(id)); },
  putFile(id, blob) { return this.tx('files', 'readwrite', s => s.put(blob, id)); },
};

/* ---------- Ajustes ---------- */
const S = Object.assign({ theme: 'day', zoom: 1, mode: 'scroll', invert: true, fs: 19, ff: "Georgia, 'Times New Roman', serif", lh: 1.6, mw: 720, bright: 1, awake: false, sort: 'recent', goal: 20, rate: 1, voice: '' },
  JSON.parse(localStorage.getItem('folia.settings') || '{}'));
const saveS = () => localStorage.setItem('folia.settings', JSON.stringify(S));
const daily = JSON.parse(localStorage.getItem('folia.daily') || '{}');
const today = () => new Date().toISOString().slice(0, 10);

/* ---------- Utilidades ---------- */
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtTime = ms => { const m = Math.round(ms / 60000); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; };
const ago = t => { const d = (Date.now() - t) / 1000; if (d < 60) return 'ahora'; if (d < 3600) return Math.floor(d / 60) + ' min'; if (d < 86400) return Math.floor(d / 3600) + ' h'; return Math.floor(d / 86400) + ' d'; };
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('show'), 1800); }
function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function modal(title, html, okText = 'Guardar') {
  return new Promise(res => {
    $('#mTitle').textContent = title; $('#mBody').innerHTML = html; $('#mOk').textContent = okText;
    $('#modal').classList.remove('hidden');
    const f = $('#mBody').querySelector('textarea,input,select'); if (f) setTimeout(() => f.focus(), 30);
    const done = v => { $('#modal').classList.add('hidden'); $('#mOk').onclick = $('#mCancel').onclick = null; res(v); };
    $('#mOk').onclick = () => done(f ? f.value : true);
    $('#mCancel').onclick = () => done(null);
  });
}
function download(name, text, type = 'text/markdown') {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function applyTheme() {
  const eff = S.theme === 'auto' ? ((h => h >= 20 || h < 7)(new Date().getHours()) ? 'night' : 'day') : S.theme;
  document.body.dataset.theme = eff;
  $('meta[name=theme-color]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim() || '#fff';
  $$('.sw').forEach(b => b.classList.toggle('on', b.dataset.t === S.theme));
  $('#reader').classList.toggle('invert', S.invert && (eff === 'night' || eff === 'gray'));
}

/* ---------- Biblioteca ---------- */
let docs = [], filter = 'all', colF = '';
async function addFiles(files) {
  const added = [];
  for (const f of files) {
    const isPdf = /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name);
    const isDocx = /\.docx$/i.test(f.name);
    if (!isPdf && !isDocx) { toast('Formato no soportado: ' + f.name); continue; }
    const base = f.name.replace(/\.(pdf|docx)$/i, '');
    const dup = (await DB.all()).find(x => x.size === f.size && x.type === (isPdf ? 'pdf' : 'docx') && (x.file === f.name || x.name === base));
    if (dup) { toast('Ya está en tu biblioteca: ' + dup.name); added.push(dup.id); continue; }
    const id = uid();
    const d = { id, name: f.name.replace(/\.(pdf|docx)$/i, ''), type: isPdf ? 'pdf' : 'docx', file: f.name, size: f.size, added: Date.now(), lastOpened: 0,
      pos: null, pages: 0, progress: 0, fav: false, readMs: 0, bookmarks: [], highlights: [], cover: null };
    try {
      const buf = await f.arrayBuffer();
      if (isPdf) {
        const pdf = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
        d.pages = pdf.numPages;
        const meta = await pdf.getMetadata().catch(() => null);
        if (meta?.info?.Title && meta.info.Title.trim().length > 2 && !/^untitled|^microsoft|\.(docx?|pdf)$/i.test(meta.info.Title.trim())) d.name = meta.info.Title.trim();
        const p = await pdf.getPage(1), v = p.getViewport({ scale: 1 }), sc = 260 / v.width, vp = p.getViewport({ scale: sc });
        const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
        await p.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        d.cover = c.toDataURL('image/jpeg', .75);
        pdf.destroy();
      } else {
        const r = await mammoth.convertToHtml({ arrayBuffer: buf });
        d.html = r.value;
        d.words = (r.value.replace(/<[^>]+>/g, ' ').match(/\S+/g) || []).length;
      }
      await DB.putFile(id, new Blob([buf], { type: f.type }));
      await DB.put(d); added.push(id);
      toast('Añadido: ' + d.name);
    } catch (e) { console.error(e); toast('No se pudo abrir ' + f.name); }
  }
  await renderLibrary();
  return added;
}

async function renderLibrary() {
  docs = await DB.all();
  const q = $('#libSearch').value.trim().toLowerCase();
  let list = docs.filter(d => (!q || d.name.toLowerCase().includes(q)) && (!colF || d.col === colF));
  renderCols();
  list = list.filter(d => filter === 'all' || (filter === 'reading' && d.progress > 0 && d.progress < .98) ||
    (filter === 'unread' && !d.progress) || (filter === 'done' && d.progress >= .98) || (filter === 'fav' && d.fav));
  const sorters = { recent: (a, b) => (b.lastOpened || b.added) - (a.lastOpened || a.added), title: (a, b) => a.name.localeCompare(b.name), progress: (a, b) => b.progress - a.progress };
  list.sort(sorters[S.sort]);
  $('#empty').classList.toggle('hidden', docs.length > 0);
  $('#grid').innerHTML = list.map(d => `
    <div class="book" data-id="${d.id}" tabindex="0">
      <div class="cover">${d.cover ? `<img src="${d.cover}" alt="">` : `<div class="ph" style="background:linear-gradient(150deg,hsl(${hue(d.name)} 35% 38%),hsl(${hue(d.name)} 40% 18%))"><span>${esc(d.name)}</span><em>WORD</em></div>`}</div>
      <span class="badge">${d.type.toUpperCase()}</span>${d.fav ? '<span class="fav">★</span>' : ''}
      <button class="more" data-more="${d.id}" title="Opciones">⋯</button>
      <h4>${esc(d.name)}</h4>
      <div class="meta"><span>${d.progress >= .98 ? 'Terminado' : d.progress ? Math.round(d.progress * 100) + '%' : 'Nuevo'}</span><span>${d.lastOpened ? ago(d.lastOpened) : ''}</span></div>
      <div class="prog"><i style="width:${Math.round(d.progress * 100)}%"></i></div>
    </div>`).join('');
  if (selMode) paintSel();
  // Continuar leyendo
  const last = docs.filter(d => d.lastOpened && d.progress < .98).sort((a, b) => b.lastOpened - a.lastOpened)[0];
  const cont = $('#continue');
  if (last) {
    cont.classList.remove('hidden'); cont.dataset.id = last.id;
    const where = last.type === 'pdf' ? `Página ${last.pos?.page || 1} de ${last.pages}` : `${Math.round(last.progress * 100)}% leído`;
    cont.innerHTML = `${last.cover ? `<img class="ph" src="${last.cover}" style="padding:0">` : `<div class="ph" style="background:hsl(${hue(last.name)} 35% 35%)"></div>`}
      <div><small>Continuar leyendo</small><h3>${esc(last.name)}</h3><div class="muted">${where} · ${fmtTime(last.readMs)} de lectura</div>
      <div class="prog" style="width:200px"><i style="width:${Math.round(last.progress * 100)}%"></i></div></div>`;
  } else cont.classList.add('hidden');
  // Estadísticas
  const total = docs.reduce((a, d) => a + (d.readMs || 0), 0);
  let streak = 0; for (let i = 0; ; i++) { const k = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10); if (daily[k] > 60000) streak++; else if (i > 0) break; if (i > 999) break; }
  const inboxChip = myInbox() ? `<div class="stat" id="inboxStat" style="cursor:pointer"><b>📥 Vinculado</b><span>toca para buscar envíos del PC</span></div>` : '';
  $('#stats').innerHTML = (docs.length || inboxChip) ? inboxChip + `
    <div class="stat"><b>${docs.length}</b><span>documentos</span></div>
    <div class="stat goal" id="goalStat" title="Cambiar meta diaria"><b>${Math.round((daily[today()] || 0) / 60000)} / ${S.goal} min</b><span>meta de hoy ${(daily[today()] || 0) >= S.goal * 60000 ? '✓' : ''}</span><div class="ring"><i style="width:${Math.min(100, (daily[today()] || 0) / (S.goal * 600))}%"></i></div></div>
    <div class="stat"><b>${fmtTime(total)}</b><span>tiempo total</span></div>
    <div class="stat"><b>${streak} 🔥</b><span>días seguidos</span></div>
    <div class="stat"><b>${docs.filter(d => d.progress >= .98).length}</b><span>terminados</span></div>
    <div class="stat"><b>${docs.reduce((a, d) => a + d.highlights.length, 0)}</b><span>subrayados</span></div>`.repeat(docs.length ? 1 : 0) : '';
}

function bookMenu(id, x, y) {
  $('.ctx')?.remove();
  const d = docs.find(d => d.id === id);
  const m = document.createElement('div'); m.className = 'ctx';
  m.innerHTML = `<button data-a="open">Abrir</button><button data-a="fav">${d.fav ? 'Quitar de favoritos' : '★ Añadir a favoritos'}</button>
    <button data-a="rename">Renombrar</button><button data-a="col">Mover a colección…</button><button data-a="phone">📲 Enviar al celular</button><button data-a="reset">Marcar como no leído</button><button data-a="done">Marcar como terminado</button>
    <button data-a="notes">Exportar subrayados</button><button data-a="dl">Descargar original</button><button data-a="del" class="danger">Eliminar</button>`;
  document.body.append(m);
  m.style.left = Math.min(x, innerWidth - 200) + 'px'; m.style.top = Math.min(y, innerHeight - m.offsetHeight - 10) + 'px';
  m.onclick = async e => {
    const a = e.target.dataset.a; if (!a) return; m.remove();
    if (a === 'open') return openDoc(id);
    if (a === 'fav') d.fav = !d.fav;
    if (a === 'rename') { const n = await modal('Renombrar', `<input value="${esc(d.name)}">`); if (!n) return; d.name = n.trim(); }
    if (a === 'phone') return sendDocToPhone(id);
    if (a === 'col') { const cols = [...new Set(docs.map(x => x.col).filter(Boolean))]; const n = await modal('Colección', `<input list="colList" value="${esc(d.col || '')}" placeholder="Ej: Universidad, Novelas… (vacío = ninguna)"><datalist id="colList">${cols.map(c => `<option value="${esc(c)}">`).join('')}</datalist>`); if (n === null) return; d.col = n.trim(); }
    if (a === 'reset') { d.progress = 0; d.pos = null; }
    if (a === 'done') d.progress = 1;
    if (a === 'notes') return download(d.name + ' - notas.md', notesMd(d));
    if (a === 'dl') { const b = await DB.file(id); const u = URL.createObjectURL(b); const l = document.createElement('a'); l.href = u; l.download = d.name + '.' + d.type; l.click(); return; }
    if (a === 'del') { if (!await modal('¿Eliminar documento?', `<p>Se borrará <b>${esc(d.name)}</b> con sus marcadores y subrayados.</p>`, 'Eliminar')) return; await DB.del(id); toast('Eliminado'); return renderLibrary(); }
    await DB.put(d); renderLibrary();
  };
  setTimeout(() => addEventListener('pointerdown', function h(ev) { if (!m.contains(ev.target)) { m.remove(); removeEventListener('pointerdown', h); } }), 0);
}

/* ---------- Lector: estado ---------- */
let cur = null, pdf = null, pageEls = [], baseVp = null, scale = 1, curPage = 1, renderObs = null, rendered = new Map(), pageTexts = [];
let readTimer = null, saveT = null, wakeLock = null;
const stage = $('#stage');

async function openDoc(id) {
  cur = await DB.get(id); if (!cur) return;
  cur.lastOpened = Date.now(); DB.put(cur);
  $('#library').classList.remove('active'); $('#reader').classList.add('active');
  $('#docTitle').textContent = cur.name;
  $('#reader').className = 'view active ' + (cur.type === 'pdf' ? 'is-pdf' : 'is-docx');
  applyTheme(); closePanels();
  history.pushState({ reader: id }, '', '#' + id);
  if (cur.type === 'pdf') await openPdf(); else await openDocx();
  startTimer(); setAwake(S.awake);
}

function closeReader() {
  ttsStop(); saveNow(); stopTimer();
  if (pdf) { pdf.destroy(); pdf = null; }
  renderObs?.disconnect(); rendered.clear(); pageEls = []; pageTexts = [];
  $('#pdfPages').innerHTML = ''; $('#docx').innerHTML = '';
  wakeLock?.release?.(); wakeLock = null;
  cur = null;
  $('#reader').classList.remove('active'); $('#library').classList.add('active');
  renderLibrary();
}

/* ---------- PDF ---------- */
async function openPdf() {
  $('#docx').classList.add('hidden'); const wrap = $('#pdfPages'); wrap.classList.remove('hidden');
  wrap.innerHTML = '<div class="loading">Abriendo…</div>';
  const blob = await DB.file(cur.id);
  pdf = await pdfjsLib.getDocument({ data: await blob.arrayBuffer() }).promise;
  cur.pages = pdf.numPages;
  baseVp = (await pdf.getPage(1)).getViewport({ scale: 1 });
  $('#scrub').max = pdf.numPages;
  layoutPdf(cur.pos?.page || 1, cur.pos?.frac || 0);
}

function fitScale() { return Math.min(stage.clientWidth - 24, 1000) / baseVp.width * S.zoom; }

function layoutPdf(goPage = curPage, frac = 0) {
  scale = fitScale();
  const wrap = $('#pdfPages'); wrap.innerHTML = ''; rendered.clear(); renderObs?.disconnect();
  wrap.classList.toggle('paged', S.mode === 'page');
  pageEls = [];
  const w = baseVp.width * scale, h = baseVp.height * scale;
  for (let i = 1; i <= pdf.numPages; i++) {
    const el = document.createElement('div'); el.className = 'page'; el.dataset.p = i;
    el.style.width = w + 'px'; el.style.height = h + 'px';
    el.innerHTML = `<span class="bm"></span><span class="num">${i}</span>`;
    wrap.append(el); pageEls.push(el);
  }
  markBookmarks();
  renderObs = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) renderPage(+e.target.dataset.p); }), { root: stage, rootMargin: '1200px 0px' });
  pageEls.forEach(el => renderObs.observe(el));
  $('#zoomVal').textContent = Math.round(S.zoom * 100) + '%';
  goTo(goPage, frac);
}

async function renderPage(n) {
  if (rendered.has(n) || !pdf) return;
  rendered.set(n, true);
  const el = pageEls[n - 1]; if (!el) return;
  const page = await pdf.getPage(n);
  const vp = page.getViewport({ scale });
  el.style.width = vp.width + 'px'; el.style.height = vp.height + 'px';
  const dpr = Math.min(devicePixelRatio || 1, 2.5);
  const c = document.createElement('canvas'); c.width = Math.floor(vp.width * dpr); c.height = Math.floor(vp.height * dpr);
  const tl = document.createElement('div'); tl.className = 'textLayer'; tl.style.setProperty('--scale-factor', scale);
  const hl = document.createElement('div'); hl.className = 'hl-layer';
  el.querySelectorAll('canvas,.textLayer,.hl-layer').forEach(x => x.remove());
  el.prepend(c); el.append(tl, hl);
  try {
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise;
    const tc = await page.getTextContent();
    pageTexts[n - 1] = tc.items.map(i => i.str).join(' ');
    pdfjsLib.renderTextLayer({ textContentSource: tc, container: tl, viewport: vp, textDivs: [] });
  } catch (e) { console.warn(e); }
  drawHighlights(n);
  // liberar páginas lejanas
  if (rendered.size > 14) for (const k of [...rendered.keys()]) if (Math.abs(k - curPage) > 8) {
    rendered.delete(k); pageEls[k - 1]?.querySelectorAll('canvas,.textLayer,.hl-layer').forEach(x => x.remove());
  }
}

function drawHighlights(n) {
  const el = pageEls[n - 1]; const layer = el?.querySelector('.hl-layer'); if (!layer) return;
  layer.innerHTML = '';
  cur.highlights.filter(h => h.page === n).forEach(h => h.rects.forEach(r => {
    const d = document.createElement('div'); d.className = 'hl-' + h.color; d.dataset.h = h.id;
    Object.assign(d.style, { left: r[0] * 100 + '%', top: r[1] * 100 + '%', width: r[2] * 100 + '%', height: r[3] * 100 + '%' });
    if (h.note) d.title = h.note;
    layer.append(d);
  }));
}

function goTo(n, frac = 0) {
  n = Math.max(1, Math.min(n, pageEls.length)); curPage = n;
  if (S.mode === 'page') { pageEls.forEach(p => p.classList.toggle('cur', +p.dataset.p === n)); stage.scrollTop = 0; renderPage(n); }
  else { const el = pageEls[n - 1]; stage.scrollTop = el.offsetTop - 64 + frac * el.offsetHeight; }
  updatePos();
}

function trackPdf() {
  if (S.mode === 'page' || !pageEls.length) return;
  const mid = stage.scrollTop + stage.clientHeight * .35;
  let lo = 0, hi = pageEls.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pageEls[m].offsetTop <= mid) lo = m; else hi = m - 1; }
  curPage = lo + 1; updatePos();
}

/* ---------- DOCX ---------- */
async function openDocx() {
  $('#pdfPages').classList.add('hidden'); const art = $('#docx'); art.classList.remove('hidden');
  art.innerHTML = cur.html || '<p>Documento vacío</p>';
  art.querySelectorAll('h1,h2,h3').forEach((h, i) => h.id = 'h' + i);
  art.querySelectorAll('a[href^="http"]').forEach(a => { a.target = '_blank'; a.rel = 'noopener'; });
  applyDocxStyle();
  $('#scrub').max = 1000;
  requestAnimationFrame(() => { stage.scrollTop = (cur.pos?.frac || 0) * (stage.scrollHeight - stage.clientHeight); updatePos(); });
}
function applyDocxStyle() {
  const a = $('#docx').style; a.setProperty('--fs', S.fs + 'px'); a.setProperty('--ff', S.ff); a.setProperty('--lh', S.lh); a.setProperty('--mw', S.mw + 'px');
  $('#fsVal').textContent = S.fs; $('#font').value = S.ff; $('#lh').value = S.lh; $('#mw').value = S.mw;
}
const docFrac = () => { const m = stage.scrollHeight - stage.clientHeight; return m > 0 ? stage.scrollTop / m : 1; };

/* ---------- Posición y guardado ---------- */
function updatePos() {
  if (!cur) return;
  if (cur.type === 'pdf') {
    $('#scrub').value = curPage;
    const left = pdf.numPages - curPage;
    $('#pos').textContent = `${curPage} / ${pdf.numPages}` + (left ? ` · quedan ${left}` : '');
    cur.progress = pdf.numPages > 1 ? (curPage - 1) / (pdf.numPages - 1) : 1;
    $('#btnBookmark').classList.toggle('on', cur.bookmarks.some(b => b.page === curPage));
  } else {
    const f = docFrac(); $('#scrub').value = Math.round(f * 1000);
    const minsLeft = Math.ceil((cur.words || 0) * (1 - f) / 230);
    $('#pos').textContent = `${Math.round(f * 100)}%` + (minsLeft > 0 ? ` · ~${minsLeft} min` : '');
    cur.progress = f;
    $('#btnBookmark').classList.toggle('on', cur.bookmarks.some(b => Math.abs(b.frac - f) < .01));
  }
  clearTimeout(saveT); saveT = setTimeout(saveNow, 600);
}
function saveNow() {
  if (!cur) return;
  if (cur.type === 'pdf' && pageEls.length) {
    const el = pageEls[curPage - 1]; const frac = S.mode === 'page' ? 0 : Math.max(0, (stage.scrollTop + 64 - el.offsetTop) / el.offsetHeight);
    cur.pos = { page: curPage, frac: Math.min(frac, .99) };
  } else if (cur.type === 'docx') cur.pos = { frac: docFrac() };
  DB.put(cur);
}
addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); else if (cur) setAwake(S.awake); });
addEventListener('pagehide', saveNow);

/* ---------- Tiempo de lectura ---------- */
function startTimer() {
  stopTimer(); let lastAct = Date.now();
  ['scroll', 'pointerdown', 'keydown'].forEach(ev => stage.addEventListener(ev, () => lastAct = Date.now(), { passive: true }));
  readTimer = setInterval(() => {
    if (!cur || document.hidden || Date.now() - lastAct > 5 * 60000) return;
    cur.readMs = (cur.readMs || 0) + 10000; daily[today()] = (daily[today()] || 0) + 10000;
    localStorage.setItem('folia.daily', JSON.stringify(daily));
  }, 10000);
}
function stopTimer() { clearInterval(readTimer); }
async function setAwake(on) {
  try { if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); else { await wakeLock?.release(); wakeLock = null; } } catch { }
}

/* ---------- Marcadores ---------- */
async function toggleBookmark() {
  if (cur.type === 'pdf') {
    const i = cur.bookmarks.findIndex(b => b.page === curPage);
    if (i >= 0) { cur.bookmarks.splice(i, 1); toast('Marcador eliminado'); }
    else { cur.bookmarks.push({ id: uid(), page: curPage, label: (pageTexts[curPage - 1] || '').trim().slice(0, 70), at: Date.now() }); toast('Página ' + curPage + ' marcada'); }
  } else {
    const f = docFrac(); const i = cur.bookmarks.findIndex(b => Math.abs(b.frac - f) < .01);
    if (i >= 0) { cur.bookmarks.splice(i, 1); toast('Marcador eliminado'); }
    else { cur.bookmarks.push({ id: uid(), frac: f, label: visibleDocxText().slice(0, 70), at: Date.now() }); toast('Marcador añadido'); }
  }
  cur.bookmarks.sort((a, b) => (a.page ?? a.frac) - (b.page ?? b.frac));
  markBookmarks(); updatePos(); DB.put(cur); if (panel === 'marks') renderSide();
}
function markBookmarks() { if (cur?.type === 'pdf') pageEls.forEach(p => p.classList.toggle('marked', cur.bookmarks.some(b => b.page === +p.dataset.p))); }
function visibleDocxText() {
  const top = stage.getBoundingClientRect().top + 70;
  const el = $$('#docx p, #docx h1, #docx h2, #docx h3, #docx li').find(e => e.getBoundingClientRect().bottom > top);
  return el ? el.textContent.trim() : '';
}

/* ---------- Selección y subrayados ---------- */
let selRange = null;
function onSelection() {
  const sel = getSelection();
  if (!cur || sel.isCollapsed || !sel.rangeCount || !stage.contains(sel.anchorNode)) { $('#selMenu').classList.add('hidden'); return; }
  selRange = sel.getRangeAt(0).cloneRange();
  const r = selRange.getBoundingClientRect(), m = $('#selMenu');
  m.classList.remove('hidden');
  m.style.left = Math.max(8, Math.min(r.left + r.width / 2 - m.offsetWidth / 2, innerWidth - m.offsetWidth - 8)) + 'px';
  m.style.top = (r.top > 120 ? r.top - m.offsetHeight - 10 : r.bottom + 10) + 'px';
}
document.addEventListener('selectionchange', () => { clearTimeout(onSelection.t); onSelection.t = setTimeout(onSelection, 250); });

async function addHighlight(color, withNote) {
  if (!selRange) return;
  const text = selRange.toString().trim(); if (!text) return;
  let note = '';
  if (withNote) { note = await modal('Nota', `<p class="quote">“${esc(text.slice(0, 200))}”</p><textarea placeholder="Escribe tu nota…"></textarea>`); if (note === null) return; }
  const h = { id: uid(), color, text, note, at: Date.now() };
  if (cur.type === 'pdf') {
    const byPage = {};
    for (const r of selRange.getClientRects()) {
      if (r.width < 1 || r.height < 1) continue;
      const el = pageEls.find(p => { const b = p.getBoundingClientRect(); return r.top + r.height / 2 >= b.top && r.top + r.height / 2 <= b.bottom; });
      if (!el) continue; const b = el.getBoundingClientRect();
      (byPage[el.dataset.p] ||= []).push([(r.left - b.left) / b.width, (r.top - b.top) / b.height, r.width / b.width, r.height / b.height]);
    }
    const pages = Object.keys(byPage);
    pages.forEach((p, i) => {
      const hh = i === 0 ? h : { ...h, id: uid() };
      cur.highlights.push({ ...hh, page: +p, rects: mergeRects(byPage[p]) }); drawHighlights(+p);
    });
  } else {
    wrapRange(selRange, h); cur.html = $('#docx').innerHTML; cur.highlights.push(h);
  }
  getSelection().removeAllRanges(); $('#selMenu').classList.add('hidden');
  DB.put(cur); toast(note ? 'Nota guardada' : 'Subrayado'); if (panel === 'notes') renderSide();
}
function mergeRects(rs) {
  rs.sort((a, b) => a[1] - b[1] || a[0] - b[0]); const out = [];
  for (const r of rs) {
    const l = out[out.length - 1];
    if (l && Math.abs(l[1] - r[1]) < .004 && r[0] <= l[0] + l[2] + .01) { const right = Math.max(l[0] + l[2], r[0] + r[2]); l[2] = right - l[0]; l[3] = Math.max(l[3], r[3]); }
    else if (!(l && r[0] >= l[0] && r[0] + r[2] <= l[0] + l[2] && r[1] >= l[1] && r[1] + r[3] <= l[1] + l[3] + .002)) out.push([...r]);
  }
  return out;
}
function wrapRange(range, h, cls) {
  const nodes = []; const root = range.commonAncestorContainer.nodeType === 3 ? range.commonAncestorContainer.parentNode : range.commonAncestorContainer;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (w.nextNode()) if (range.intersectsNode(w.currentNode) && w.currentNode.data.trim()) nodes.push(w.currentNode);
  const made = [];
  nodes.forEach(n => {
    let s = 0, e = n.data.length;
    if (n === range.startContainer) s = range.startOffset;
    if (n === range.endContainer) e = range.endOffset;
    if (s >= e) return;
    const part = n.splitText(s); part.splitText(e - s);
    const m = document.createElement('mark'); m.className = cls || 'hl-' + h.color;
    if (h) { m.dataset.h = h.id; if (h.note) { m.dataset.note = '1'; m.title = h.note; } }
    part.parentNode.insertBefore(m, part); m.append(part); made.push(m);
  });
  return made;
}
function removeHighlight(id) {
  const h = cur.highlights.find(x => x.id === id); if (!h) return;
  cur.highlights = cur.highlights.filter(x => x.id !== id);
  if (cur.type === 'pdf') drawHighlights(h.page);
  else { $$(`#docx mark[data-h="${id}"]`).forEach(m => m.replaceWith(...m.childNodes)); $('#docx').normalize(); cur.html = $('#docx').innerHTML; }
  DB.put(cur); renderSide();
}
async function editNote(id) {
  const h = cur.highlights.find(x => x.id === id); if (!h) return;
  const n = await modal('Nota', `<p class="quote">“${esc(h.text.slice(0, 200))}”</p><textarea>${esc(h.note || '')}</textarea>`);
  if (n === null) return; h.note = n.trim();
  if (cur.type === 'docx') { $$(`#docx mark[data-h="${id}"]`).forEach(m => { m.title = h.note; h.note ? m.dataset.note = '1' : delete m.dataset.note; }); cur.html = $('#docx').innerHTML; }
  else drawHighlights(h.page);
  DB.put(cur); renderSide();
}
function hlMenu(id, x, y) {
  $('.ctx')?.remove();
  const m = document.createElement('div'); m.className = 'ctx';
  m.innerHTML = `<button data-a="note">✎ Nota</button><button data-a="copy">Copiar texto</button><button data-a="del" class="danger">Quitar subrayado</button>`;
  document.body.append(m); m.style.left = Math.min(x, innerWidth - 200) + 'px'; m.style.top = Math.min(y, innerHeight - 140) + 'px';
  m.onclick = e => { const a = e.target.dataset.a; m.remove(); if (a === 'note') editNote(id); if (a === 'del') removeHighlight(id); if (a === 'copy') { navigator.clipboard.writeText(cur.highlights.find(h => h.id === id)?.text || ''); toast('Copiado'); } };
  setTimeout(() => addEventListener('pointerdown', function h(ev) { if (!m.contains(ev.target)) { m.remove(); removeEventListener('pointerdown', h); } }), 0);
}
const COLORS = { y: '#ffd84d', g: '#7ee08a', b: '#6ec3ff', p: '#ff8fc8' };
function notesMd(d) {
  let s = `# ${d.name}\n\n`;
  if (d.bookmarks.length) s += `## Marcadores\n\n` + d.bookmarks.map(b => `- ${b.page ? 'Página ' + b.page : Math.round(b.frac * 100) + '%'}: ${b.label || ''}`).join('\n') + '\n\n';
  if (d.highlights.length) s += `## Subrayados\n\n` + d.highlights.slice().sort((a, b) => (a.page || 0) - (b.page || 0)).map(h => `> ${h.text.replace(/\n/g, ' ')}\n${h.page ? `\n— p. ${h.page}` : ''}${h.note ? `\n\n**Nota:** ${h.note}` : ''}\n`).join('\n');
  return s;
}

/* ---------- Panel lateral ---------- */
let panel = 'toc', outlineCache = null;
async function renderSide() {
  const b = $('#sideBody'); $$('#side .tabs button').forEach(x => x.classList.toggle('on', x.dataset.p === panel));
  if (panel === 'toc') {
    if (cur.type === 'pdf') {
      if (!outlineCache) {
        outlineCache = [];
        const ol = await pdf.getOutline().catch(() => null);
        const walk = async (items, lvl) => { for (const it of items || []) {
          let p = null;
          try { let dest = it.dest; if (typeof dest === 'string') dest = await pdf.getDestination(dest); if (dest) p = (await pdf.getPageIndex(dest[0])) + 1; } catch { }
          outlineCache.push({ t: it.title, p, lvl }); if (lvl < 3) await walk(it.items, lvl + 1);
        } };
        await walk(ol, 0);
      }
      b.innerHTML = outlineCache.length ? outlineCache.map(o => `<div class="item lvl${o.lvl}" data-go="${o.p || ''}"><div class="grow">${esc(o.t)}</div><small>${o.p || ''}</small></div>`).join('')
        : `<div class="empty-s">Este PDF no tiene índice.<br>Páginas:</div>` + Array.from({ length: pdf.numPages }, (_, i) => `<div class="item" data-go="${i + 1}"><div class="grow">Página ${i + 1}</div></div>`).join('');
    } else {
      const hs = $$('#docx h1, #docx h2, #docx h3');
      b.innerHTML = hs.length ? hs.map(h => `<div class="item lvl${+h.tagName[1] - 1}" data-hid="${h.id}"><div class="grow">${esc(h.textContent)}</div></div>`).join('') : '<div class="empty-s">El documento no tiene títulos.</div>';
    }
  } else if (panel === 'marks') {
    b.innerHTML = cur.bookmarks.length ? cur.bookmarks.map(m => `<div class="item" data-bm="${m.id}"><span>🔖</span><div class="grow"><b>${m.page ? 'Página ' + m.page : Math.round(m.frac * 100) + '%'}</b><small>${esc(m.label || '')}</small></div><button class="x" data-delbm="${m.id}">✕</button></div>`).join('')
      : '<div class="empty-s">Sin marcadores.<br>Pulsa 🔖 o la tecla <b>B</b> para marcar la página actual.</div>';
  } else {
    const hs = cur.highlights.slice().sort((a, b) => (a.page || 0) - (b.page || 0));
    b.innerHTML = hs.length ? hs.map(h => `<div class="item" data-hl="${h.id}"><span class="chip" style="background:${COLORS[h.color]}"></span><div class="grow"><div class="quote">“${esc(h.text.slice(0, 220))}”</div>${h.note ? `<div class="note-t">${esc(h.note)}</div>` : ''}<small>${h.page ? 'p. ' + h.page + ' · ' : ''}${new Date(h.at).toLocaleDateString()}</small></div><button class="x" data-editnote="${h.id}" title="Nota">✎</button><button class="x" data-delhl="${h.id}">✕</button></div>`).join('')
      : '<div class="empty-s">Selecciona texto para subrayar o añadir notas.</div>';
  }
}
$('#sideBody').addEventListener('click', e => {
  const t = e.target.closest('[data-go],[data-hid],[data-bm],[data-hl],[data-delbm],[data-delhl],[data-editnote]'); if (!t) return;
  if (t.dataset.delbm) { cur.bookmarks = cur.bookmarks.filter(b => b.id !== t.dataset.delbm); markBookmarks(); updatePos(); DB.put(cur); return renderSide(); }
  if (t.dataset.delhl) return removeHighlight(t.dataset.delhl);
  if (t.dataset.editnote) return editNote(t.dataset.editnote);
  if (t.dataset.go) goTo(+t.dataset.go);
  if (t.dataset.hid) document.getElementById(t.dataset.hid).scrollIntoView();
  if (t.dataset.bm) { const m = cur.bookmarks.find(b => b.id === t.dataset.bm); if (m.page) goTo(m.page); else stage.scrollTop = m.frac * (stage.scrollHeight - stage.clientHeight); }
  if (t.dataset.hl) { const h = cur.highlights.find(x => x.id === t.dataset.hl); if (h.page) goTo(h.page, Math.max(0, h.rects[0][1] - .15)); else $(`#docx mark[data-h="${h.id}"]`)?.scrollIntoView({ block: 'center' }); }
  if (innerWidth < 800) closePanels();
});

/* ---------- Búsqueda ---------- */
let searchSeq = 0;
async function runSearch(q) {
  const seq = ++searchSeq; const out = $('#results'); out.innerHTML = '';
  q = q.trim(); if (q.length < 2) { $('#qInfo').textContent = ''; return; }
  const ql = q.toLowerCase(), res = [];
  const snip = (txt, i) => esc(txt.slice(Math.max(0, i - 40), i)) + '<mark>' + esc(txt.substr(i, q.length)) + '</mark>' + esc(txt.slice(i + q.length, i + q.length + 60));
  if (cur.type === 'pdf') {
    for (let p = 1; p <= pdf.numPages; p++) {
      if (seq !== searchSeq) return;
      if (pageTexts[p - 1] == null) { const tc = await (await pdf.getPage(p)).getTextContent(); pageTexts[p - 1] = tc.items.map(i => i.str).join(' '); }
      const txt = pageTexts[p - 1], low = txt.toLowerCase(); let i = low.indexOf(ql), k = 0;
      while (i >= 0 && k < 20) { res.push({ p, html: snip(txt, i), k }); i = low.indexOf(ql, i + ql.length); k++; }
      if (p % 15 === 0) $('#qInfo').textContent = `Buscando… ${p}/${pdf.numPages}`;
    }
  } else {
    const txt = $('#docx').textContent, low = txt.toLowerCase(); let i = low.indexOf(ql), k = 0;
    while (i >= 0 && k < 500) { res.push({ k, html: snip(txt, i) }); i = low.indexOf(ql, i + ql.length); k++; }
  }
  if (seq !== searchSeq) return;
  $('#qInfo').textContent = res.length ? `${res.length} resultado${res.length > 1 ? 's' : ''}` : 'Sin resultados';
  out.innerHTML = res.map(r => `<div class="item res" data-p="${r.p || ''}" data-k="${r.k}"><div class="grow">${r.p ? `<small>Página ${r.p}</small>` : ''}${r.html}</div></div>`).join('');
}
$('#results').addEventListener('click', async e => {
  const it = e.target.closest('.item'); if (!it) return; const q = $('#q').value.trim().toLowerCase();
  if (cur.type === 'pdf') {
    const p = +it.dataset.p, k = +it.dataset.k; goTo(p); await renderPage(p);
    setTimeout(() => {
      const el = pageEls[p - 1], b = el.getBoundingClientRect();
      el.querySelectorAll('.hit').forEach(x => x.remove());
      const spans = [...el.querySelectorAll('.textLayer span')].filter(s => s.textContent.toLowerCase().includes(q));
      const s = spans[Math.min(k, spans.length - 1)] || spans[0]; if (!s) return;
      const r = s.getBoundingClientRect(), h = document.createElement('div'); h.className = 'hit';
      Object.assign(h.style, { left: r.left - b.left + 'px', top: r.top - b.top + 'px', width: r.width + 'px', height: r.height + 'px' });
      el.append(h); setTimeout(() => h.remove(), 3500);
      if (S.mode !== 'page') stage.scrollTop += r.top - stage.getBoundingClientRect().top - stage.clientHeight / 3;
    }, 350);
  } else {
    $$('#docx mark.hit2').forEach(m => m.replaceWith(...m.childNodes));
    const k = +it.dataset.k; let n = 0; const w = document.createTreeWalker($('#docx'), NodeFilter.SHOW_TEXT);
    // localizar la k-ésima coincidencia sobre el texto concatenado
    const full = $('#docx').textContent.toLowerCase(); let idx = -1; for (let i = 0; i <= k; i++) idx = full.indexOf(q, idx + (i ? q.length : 0));
    let acc = 0, sN, sO, eN, eO;
    while (w.nextNode()) { const L = w.currentNode.data.length;
      if (sN == null && idx < acc + L) { sN = w.currentNode; sO = idx - acc; }
      if (sN != null && idx + q.length <= acc + L) { eN = w.currentNode; eO = idx + q.length - acc; break; }
      acc += L; n++; }
    if (!sN || !eN) return;
    const r = document.createRange(); r.setStart(sN, sO); r.setEnd(eN, eO);
    const ms = wrapRange(r, null, 'hit2'); ms[0]?.scrollIntoView({ block: 'center' });
    setTimeout(() => { ms.forEach(m => m.isConnected && m.replaceWith(...m.childNodes)); $('#docx').normalize(); }, 3000);
  }
  if (innerWidth < 800) closePanels();
});

/* ---------- Paneles ---------- */
function closePanels() { $('#side').classList.remove('open'); $('#searchPanel').classList.remove('open'); $('#aa').classList.add('hidden'); }
function openSide(p) { const o = $('#side').classList.contains('open') && panel === p; closePanels(); if (o) return; panel = p || panel; $('#side').classList.add('open'); renderSide(); }

/* ---------- Eventos ---------- */
$('#fileInput').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };
$('#libSearch').oninput = renderLibrary;
$('#libSort').value = S.sort; $('#libSort').onchange = e => { S.sort = e.target.value; saveS(); renderLibrary(); };
$('#libTabs').onclick = e => { if (!e.target.dataset.f) return; filter = e.target.dataset.f; $$('#libTabs button').forEach(b => b.classList.toggle('on', b === e.target)); renderLibrary(); };
$('#themeLib').onclick = () => { const t = ['day', 'sepia', 'gray', 'night', 'auto']; S.theme = t[(t.indexOf(S.theme) + 1) % 5]; toast('Tema: ' + { day: 'Día', sepia: 'Sepia', gray: 'Gris', night: 'Noche', auto: 'Automático' }[S.theme]); saveS(); applyTheme(); };
$('#grid').onclick = e => { if (selMode) { const b = e.target.closest('.book'); if (b) toggleSel(b.dataset.id); return; } const m = e.target.closest('[data-more]'); if (m) { const r = m.getBoundingClientRect(); return bookMenu(m.dataset.more, r.left, r.bottom + 4); } const b = e.target.closest('.book'); if (b) openDoc(b.dataset.id); };
$('#grid').oncontextmenu = e => { const b = e.target.closest('.book'); if (b) { e.preventDefault(); if ('ontouchstart' in window) return; if (selMode) toggleSel(b.dataset.id); else bookMenu(b.dataset.id, e.clientX, e.clientY); } };
// Mantener presionado (celular) = empezar a seleccionar
let lpT = null;
$('#grid').addEventListener('touchstart', e => { const b = e.target.closest('.book'); if (!b || e.target.closest('.more')) return; lpT = setTimeout(() => { lpT = 'done'; if (!selMode) startSel(); toggleSel(b.dataset.id); navigator.vibrate?.(30); }, 500); }, { passive: true });
['touchend', 'touchmove', 'touchcancel'].forEach(ev => $('#grid').addEventListener(ev, e => { if (lpT === 'done' && ev === 'touchend') e.preventDefault(); clearTimeout(lpT); lpT = null; }));

/* ---------- Selección múltiple ---------- */
let selMode = false; const selected = new Set();
function startSel() { selMode = true; selected.clear(); document.body.classList.add('selecting'); $('#selBar').classList.remove('hidden'); paintSel(); }
function endSel() { selMode = false; selected.clear(); document.body.classList.remove('selecting'); $('#selBar').classList.add('hidden'); paintSel(); }
function toggleSel(id) { selected.has(id) ? selected.delete(id) : selected.add(id); paintSel(); }
function paintSel() {
  $$('#grid .book').forEach(b => b.classList.toggle('picked', selected.has(b.dataset.id)));
  $('#selCount').textContent = selected.size ? `${selected.size} seleccionado${selected.size > 1 ? 's' : ''}` : 'Toca para seleccionar';
  $$('#selBar [data-need]').forEach(b => b.disabled = !selected.size);
}
$('#selectBtn').onclick = () => selMode ? endSel() : startSel();
$('#selBar').onclick = async e => {
  const a = e.target.closest('button')?.dataset.s; if (!a) return;
  if (a === 'close') return endSel();
  if (a === 'all') { const ids = $$('#grid .book').map(b => b.dataset.id); const allOn = ids.every(i => selected.has(i)); ids.forEach(i => allOn ? selected.delete(i) : selected.add(i)); return paintSel(); }
  const list = docs.filter(d => selected.has(d.id)); if (!list.length) return;
  if (a === 'del') {
    if (!await modal(`¿Eliminar ${list.length} documento${list.length > 1 ? 's' : ''}?`, `<p>Se borrarán con sus marcadores y subrayados:</p><ul>${list.slice(0, 8).map(d => `<li>${esc(d.name)}</li>`).join('')}${list.length > 8 ? `<li>…y ${list.length - 8} más</li>` : ''}</ul>`, 'Eliminar')) return;
    for (const d of list) await DB.del(d.id);
    toast(`Eliminados ${list.length}`); endSel(); return renderLibrary();
  }
  if (a === 'fav') { const on = !list.every(d => d.fav); for (const d of list) { d.fav = on; await DB.put(d); } toast(on ? 'Añadidos a favoritos' : 'Quitados de favoritos'); }
  if (a === 'col') {
    const cols = [...new Set(docs.map(x => x.col).filter(Boolean))];
    const n = await modal('Mover a colección', `<input list="colList2" placeholder="Nombre (vacío = ninguna)"><datalist id="colList2">${cols.map(c => `<option value="${esc(c)}">`).join('')}</datalist>`, 'Mover');
    if (n === null) return; for (const d of list) { d.col = n.trim(); await DB.put(d); } toast('Movidos');
  }
  if (a === 'done') { for (const d of list) { d.progress = 1; await DB.put(d); } toast('Marcados como terminados'); }
  endSel(); renderLibrary();
};
async function removeDuplicates() {
  const all = await DB.all(), groups = {};
  all.forEach(d => (groups[d.type + '|' + d.size + '|' + (d.file || d.name).replace(/\.(pdf|docx)$/i, '').toLowerCase()] ||= []).push(d));
  const extra = [];
  for (const g of Object.values(groups)) if (g.length > 1) {
    // se queda la copia con más avance (subrayados, marcadores, progreso)
    g.sort((a, b) => (b.highlights.length + b.bookmarks.length) - (a.highlights.length + a.bookmarks.length) || b.progress - a.progress || (b.lastOpened || 0) - (a.lastOpened || 0));
    extra.push(...g.slice(1));
  }
  if (!extra.length) return toast('No hay documentos duplicados');
  if (!await modal('Quitar duplicados', `<p>Encontré <b>${extra.length}</b> copia${extra.length > 1 ? 's' : ''} repetida${extra.length > 1 ? 's' : ''}. Se conserva la que tiene más avance y notas:</p><ul>${extra.slice(0, 10).map(d => `<li>${esc(d.name)}</li>`).join('')}</ul>`, 'Quitar')) return;
  for (const d of extra) await DB.del(d.id);
  toast(`Quitados ${extra.length} duplicados`); renderLibrary();
}
$('#grid').onkeydown = e => { if (e.key === 'Enter' && e.target.dataset.id) openDoc(e.target.dataset.id); };
$('#continue').onclick = () => openDoc($('#continue').dataset.id);
// Arrastrar y soltar
let dragN = 0;
addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { dragN++; $('#drop').classList.remove('hidden'); } });
addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('#drop').classList.add('hidden'); } });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); dragN = 0; $('#drop').classList.add('hidden'); if (e.dataTransfer.files.length) { if (cur) closeReader(); addFiles([...e.dataTransfer.files]); } });

$('#back').onclick = () => history.back();
addEventListener('popstate', () => { if (cur) closeReader(); });
$('#btnBookmark').onclick = toggleBookmark;
$('#btnToc').onclick = () => openSide('toc');
$('#btnSearch').onclick = () => { const o = $('#searchPanel').classList.contains('open'); closePanels(); if (!o) { $('#searchPanel').classList.add('open'); $('#q').focus(); $('#q').select(); } };
$('#closeSearch').onclick = closePanels;
let qT; $('#q').oninput = e => { clearTimeout(qT); qT = setTimeout(() => runSearch(e.target.value), 300); };
$('#btnAa').onclick = () => { const h = $('#aa').classList.contains('hidden'); closePanels(); $('#aa').classList.toggle('hidden', !h); };
$('#btnFull').onclick = () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.();
$$('#side .tabs button').forEach(b => b.onclick = () => { panel = b.dataset.p; renderSide(); });
$('#exportNotes').onclick = () => download(cur.name + ' - notas.md', notesMd(cur));
$('#prev').onclick = () => step(-1);
$('#next').onclick = () => step(1);
$('#scrub').oninput = e => { if (cur.type === 'pdf') goTo(+e.target.value); else stage.scrollTop = e.target.value / 1000 * (stage.scrollHeight - stage.clientHeight); };
function step(d) {
  if (!cur) return;
  if (cur.type === 'pdf') goTo(curPage + d);
  else stage.scrollBy({ top: d * (stage.clientHeight - 90), behavior: 'smooth' });
}
stage.addEventListener('scroll', () => { if (!cur) return; if (cur.type === 'pdf') trackPdf(); else updatePos(); $('#selMenu').classList.add('hidden'); }, { passive: true });

// Tocar el centro = modo inmersivo; bordes = pasar página
stage.addEventListener('click', e => {
  if (!cur || !getSelection().isCollapsed) return;
  const hl = e.target.closest('[data-h]'); if (hl) return hlMenu(hl.dataset.h, e.clientX, e.clientY);
  if (e.target.closest('a')) return;
  if ($('#side').classList.contains('open') || $('#searchPanel').classList.contains('open') || !$('#aa').classList.contains('hidden')) return closePanels();
  const x = e.clientX / innerWidth;
  if (x < .2 && (S.mode === 'page' || cur.type === 'docx')) step(-1);
  else if (x > .8 && (S.mode === 'page' || cur.type === 'docx')) step(1);
  else $('#reader').classList.toggle('immersive');
});
// Deslizar en modo página
let tx0 = null;
stage.addEventListener('touchstart', e => { tx0 = e.touches.length === 1 ? [e.touches[0].clientX, e.touches[0].clientY] : null; }, { passive: true });
stage.addEventListener('touchend', e => {
  if (!tx0 || !cur || S.mode !== 'page' || cur.type !== 'pdf' || !getSelection().isCollapsed) return;
  const dx = e.changedTouches[0].clientX - tx0[0], dy = e.changedTouches[0].clientY - tx0[1];
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && stage.scrollWidth <= stage.clientWidth + 2) step(dx < 0 ? 1 : -1);
});
// Zoom con Ctrl+rueda
stage.addEventListener('wheel', e => { if (!e.ctrlKey || cur?.type !== 'pdf') return; e.preventDefault(); zoom(e.deltaY < 0 ? 1.1 : 1 / 1.1); }, { passive: false });
function zoom(f) { S.zoom = f === 'fit' ? 1 : Math.max(.4, Math.min(4, S.zoom * f)); saveS(); const p = curPage; layoutPdf(p); }

/* ---------- Zoom con los dedos (celular y tablet) ---------- */
// PDF: se agranda en vivo con transform y al soltar se vuelve a dibujar nítido, manteniendo el punto bajo los dedos.
// Word: cambia el tamaño de letra.
const pinch = { on: false };
const tDist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
stage.addEventListener('touchstart', e => {
  if (e.touches.length !== 2 || !cur) return;
  const r = stage.getBoundingClientRect(), wrap = $('#pdfPages');
  const fx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left, fy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
  Object.assign(pinch, { on: true, d0: tDist(e.touches), ratio: 1, fx, fy, fs0: S.fs, frac: docFrac(),
    ox: stage.scrollLeft + fx - wrap.offsetLeft, oy: stage.scrollTop + fy - wrap.offsetTop });
  getSelection().removeAllRanges(); $('#selMenu').classList.add('hidden');
}, { passive: true });
stage.addEventListener('touchmove', e => {
  if (!pinch.on || e.touches.length !== 2) return;
  e.preventDefault();
  if (cur.type === 'pdf') {
    pinch.ratio = Math.max(.4 / S.zoom, Math.min(4 / S.zoom, tDist(e.touches) / pinch.d0));
    const w = $('#pdfPages'); w.style.transformOrigin = `${pinch.ox}px ${pinch.oy}px`; w.style.transform = `scale(${pinch.ratio})`;
  } else {
    const fs = Math.round(Math.max(12, Math.min(40, pinch.fs0 * tDist(e.touches) / pinch.d0)));
    if (fs !== S.fs) { S.fs = fs; applyDocxStyle(); stage.scrollTop = pinch.frac * (stage.scrollHeight - stage.clientHeight); }
  }
}, { passive: false });
stage.addEventListener('touchend', e => {
  if (!pinch.on || e.touches.length > 1) return;
  pinch.on = false; saveS();
  if (cur.type !== 'pdf') return toast(`Letra ${S.fs}`);
  const w = $('#pdfPages'); w.style.transform = ''; w.style.transformOrigin = '';
  if (Math.abs(pinch.ratio - 1) < .03) return;
  const old = S.zoom; S.zoom = Math.max(.4, Math.min(4, old * pinch.ratio)); saveS();
  const k = S.zoom / old;
  layoutPdf(curPage);
  // mantener bajo los dedos el mismo punto del documento
  stage.scrollLeft = pinch.ox * k + w.offsetLeft - pinch.fx;
  stage.scrollTop = pinch.oy * k + w.offsetTop - pinch.fy;
  trackPdf(); $('#zoomVal').textContent = Math.round(S.zoom * 100) + '%';
  toast(Math.round(S.zoom * 100) + '%');
});
// Doble toque en PDF: acercar al 200 % en ese punto / volver a ajustar
stage.addEventListener('dblclick', e => {
  if (cur?.type !== 'pdf' || e.target.closest('[data-h]')) return;
  const r = stage.getBoundingClientRect(), w = $('#pdfPages');
  const fx = e.clientX - r.left, fy = e.clientY - r.top, ox = stage.scrollLeft + fx - w.offsetLeft, oy = stage.scrollTop + fy - w.offsetTop;
  const old = S.zoom; S.zoom = old > 1.2 ? 1 : 2; saveS(); const k = S.zoom / old;
  layoutPdf(curPage); stage.scrollLeft = ox * k + w.offsetLeft - fx; stage.scrollTop = oy * k + w.offsetTop - fy; trackPdf();
  $('#reader').classList.remove('immersive'); getSelection().removeAllRanges();
});

$('#selMenu').addEventListener('pointerdown', e => e.preventDefault());
$('#selMenu').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.c) addHighlight(b.dataset.c, false);
  if (b.dataset.act === 'note') addHighlight('y', true);
  if (b.dataset.act === 'define') { const w = selRange.toString().trim().split(/\s+/).slice(0, 3).join(' '); open('https://dle.rae.es/' + encodeURIComponent(w), '_blank', 'noopener'); }
  if (b.dataset.act === 'translate') open('https://translate.google.com/?sl=auto&tl=es&op=translate&text=' + encodeURIComponent(selRange.toString().trim().slice(0, 1500)), '_blank', 'noopener');
  if (b.dataset.act === 'copy') { navigator.clipboard.writeText(selRange.toString()); toast('Copiado'); }
};

// Apariencia
$('#aa').onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.t) { S.theme = b.dataset.t; applyTheme(); }
  if (b.dataset.z) zoom(b.dataset.z === '+' ? 1.15 : b.dataset.z === '-' ? 1 / 1.15 : 'fit');
  if (b.dataset.m) { S.mode = b.dataset.m; layoutPdf(curPage); }
  if (b.dataset.f) { S.fs = Math.max(12, Math.min(34, S.fs + (b.dataset.f === '+' ? 1 : -1))); const f = docFrac(); applyDocxStyle(); stage.scrollTop = f * (stage.scrollHeight - stage.clientHeight); }
  saveS();
};
$('#font').onchange = e => { S.ff = e.target.value; applyDocxStyle(); saveS(); };
$('#lh').oninput = e => { S.lh = +e.target.value; applyDocxStyle(); saveS(); };
$('#mw').oninput = e => { S.mw = +e.target.value; applyDocxStyle(); saveS(); };
$('#bright').oninput = e => { S.bright = +e.target.value; $('#dim').style.opacity = 1 - S.bright; saveS(); };
$('#invert').onchange = e => { S.invert = e.target.checked; applyTheme(); saveS(); };
$('#keepAwake').onchange = e => { S.awake = e.target.checked; setAwake(S.awake); saveS(); };

let resizeT; addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (cur?.type === 'pdf') layoutPdf(curPage); }, 250); });

addEventListener('keydown', e => {
  if (!cur || e.target.matches('input,textarea,select')) { if (e.key === 'Escape') closePanels(); return; }
  const k = e.key;
  if ((e.ctrlKey || e.metaKey) && k === 'f') { e.preventDefault(); $('#btnSearch').click(); return; }
  if ((e.ctrlKey || e.metaKey) && (k === '+' || k === '=')) { e.preventDefault(); cur.type === 'pdf' ? zoom(1.15) : ($('[data-f="+"]').click()); return; }
  if ((e.ctrlKey || e.metaKey) && k === '-') { e.preventDefault(); cur.type === 'pdf' ? zoom(1 / 1.15) : ($('[data-f="-"]').click()); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && S.mode === 'page')) { e.preventDefault(); step(1); }
  else if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); step(-1); }
  else if (k === 'Home' && cur.type === 'pdf') goTo(1);
  else if (k === 'End' && cur.type === 'pdf') goTo(pdf.numPages);
  else if (k === 'b' || k === 'B') toggleBookmark();
  else if (k === 'l' || k === 'L') $('#btnTts').click();
  else if (k === 'g' || k === 'G') goToPrompt();
  else if (k === 'f' || k === 'F') $('#btnFull').click();
  else if (k === 't' || k === 'T') openSide('toc');
  else if (k === 'Escape') { closePanels(); $('#reader').classList.remove('immersive'); }
});

/* ---------- Actualizaciones automáticas ---------- */
// Al publicar una versión nueva en el servidor, la app la detecta sola (al abrir, al volver a ella y cada 30 min),
// la descarga en segundo plano y se recarga guardando antes la posición de lectura. No hay que reinstalar nada.
async function setupUpdates() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    if (typeof outbox !== 'undefined' && outbox.some(o => /Enviando|En camino/.test(o.state))) return checkVersion(false); // no cortar envíos: solo avisar
    reloading = true; saveNow();
    localStorage.setItem('folia.updated', '1');
    if (cur) localStorage.setItem('folia.reopen', cur.id);
    location.reload();
  });
  try {
    const reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    const check = () => { reg.update().catch(() => { }); checkVersion(false); };
    check();
    setInterval(check, 30 * 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
    addEventListener('online', check);
  } catch { }
  if (localStorage.getItem('folia.updated')) {
    localStorage.removeItem('folia.updated');
    const v = await fetch('version.json', { cache: 'no-store' }).then(r => r.json()).catch(() => null);
    toast('Folia se actualizó' + (v ? ' a la versión ' + v.version : ''));
    const id = localStorage.getItem('folia.reopen'); localStorage.removeItem('folia.reopen');
    if (id) openDoc(id);
  }
}

/* ---------- Colecciones ---------- */
function renderCols() {
  const cols = [...new Set(docs.map(d => d.col).filter(Boolean))].sort();
  if (colF && !cols.includes(colF)) colF = '';
  $('#colTabs').innerHTML = cols.length ? `<button data-c="" class="${colF ? '' : 'on'}">Todas las colecciones</button>` + cols.map(c => `<button data-c="${esc(c)}" class="${c === colF ? 'on' : ''}">📁 ${esc(c)} <small>${docs.filter(d => d.col === c).length}</small></button>`).join('') : '';
}
$('#colTabs').onclick = e => { const b = e.target.closest('[data-c]'); if (!b) return; colF = b.dataset.c; renderLibrary(); };
$('#stats').addEventListener('click', async e => { if (e.target.closest('#inboxStat')) toast(await pollInbox(true)); });
$('#stats').onclick = async e => {
  if (!e.target.closest('#goalStat')) return;
  const n = await modal('Meta diaria de lectura', `<input type="number" min="5" max="300" step="5" value="${S.goal}"> <p class="muted">Minutos al día. Cuenta para tu racha 🔥.</p>`);
  if (n && +n > 0) { S.goal = +n; saveS(); renderLibrary(); }
};

/* ---------- Ir a página ---------- */
async function goToPrompt() {
  if (!cur) return;
  const pdfMode = cur.type === 'pdf';
  const v = await modal(pdfMode ? 'Ir a la página' : 'Ir a la posición', `<input type="number" min="1" max="${pdfMode ? pdf.numPages : 100}" placeholder="${pdfMode ? '1 – ' + pdf.numPages : '% (0 – 100)'}">`, 'Ir');
  if (v === null || v === '') return;
  if (pdfMode) goTo(+v); else stage.scrollTop = Math.min(100, Math.max(0, +v)) / 100 * (stage.scrollHeight - stage.clientHeight);
}
$('#pos').onclick = goToPrompt;

/* ---------- Copia de seguridad ---------- */
const b64 = blob => new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(blob); });
async function exportBackup() {
  toast('Preparando copia…');
  const all = await DB.all(), out = { app: 'folia', v: 1, at: Date.now(), settings: S, daily, docs: [] };
  for (const d of all) { const f = await DB.file(d.id); out.docs.push({ ...d, file: f ? await b64(f) : null }); }
  download(`folia-copia-${today()}.json`, JSON.stringify(out), 'application/json');
}
async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text()); if (data.app !== 'folia') throw 0;
    const have = await DB.all(); let n = 0;
    for (const d of data.docs) {
      const { file: f, ...meta } = d;
      const prev = have.find(h => h.id === d.id);
      if (prev && (prev.lastOpened || 0) > (d.lastOpened || 0)) continue;
      if (f) await DB.putFile(d.id, await (await fetch(f)).blob());
      await DB.put(meta); n++;
    }
    for (const [k, v] of Object.entries(data.daily || {})) daily[k] = Math.max(daily[k] || 0, v);
    localStorage.setItem('folia.daily', JSON.stringify(daily));
    toast(`Restaurados ${n} documentos`); renderLibrary();
  } catch { toast('Ese archivo no es una copia de Folia'); }
}
$('#libMore').onclick = e => {
  $('.ctx')?.remove();
  const m = document.createElement('div'); m.className = 'ctx'; const r = e.currentTarget.getBoundingClientRect();
  m.innerHTML = `<button data-a="send">📲 Enviar al celular</button><button data-a="recv">📥 Recibir del PC</button><hr><button data-a="exp">⬇ Exportar copia de seguridad</button><button data-a="imp">⬆ Restaurar copia</button><hr>
    <button data-a="sel">☑ Seleccionar varios</button><button data-a="dups">🧹 Quitar duplicados</button><hr><button data-a="goal">🎯 Meta diaria (${S.goal} min)</button><button data-a="notes">📝 Exportar todas las notas</button><hr>
    <button data-a="help">⌨ Atajos de teclado</button><hr><button data-a="upd">🔄 Buscar actualizaciones</button><div class="muted" style="padding:4px 12px;font-size:12px">Folia versión ${VERSION}</div>`;
  document.body.append(m); m.style.left = Math.max(8, r.right - 260) + 'px'; m.style.top = r.bottom + 6 + 'px';
  m.onclick = async ev => {
    const a = ev.target.dataset.a; if (!a) return; m.remove();
    if (a === 'exp') exportBackup();
    if (a === 'send') showSend();
    if (a === 'sel') startSel();
    if (a === 'dups') removeDuplicates();
    if (a === 'upd') { if (await checkVersion(true)) applyUpdate(); }
    if (a === 'recv') showReceive();
    if (a === 'imp') { const i = document.createElement('input'); i.type = 'file'; i.accept = '.json,application/json'; i.onchange = () => i.files[0] && importBackup(i.files[0]); i.click(); }
    if (a === 'goal') $('#stats').onclick({ target: { closest: () => true } });
    if (a === 'notes') download(`folia-notas-${today()}.md`, (await DB.all()).filter(d => d.highlights.length || d.bookmarks.length).map(notesMd).join('\n---\n\n') || 'Sin notas todavía.');
    if (a === 'help') modal('Atajos de teclado', `<p>← → / RePág AvPág: pasar página<br>B: marcador · G: ir a página · L: leer en voz alta<br>T: índice · F: pantalla completa · Ctrl+F: buscar<br>Ctrl + / Ctrl −: zoom o tamaño de letra · Esc: cerrar paneles<br>Tocar el centro: modo inmersivo · Tocar los bordes: pasar página</p>`, 'Cerrar');
  };
  setTimeout(() => addEventListener('pointerdown', function h(ev) { if (!m.contains(ev.target)) { m.remove(); removeEventListener('pointerdown', h); } }), 0);
};

setInterval(() => S.theme === 'auto' && applyTheme(), 5 * 60000);

/* ---------- Leer en voz alta ---------- */
const tts = { on: false, paused: false, queue: [], i: 0, page: 0, sleepT: null, els: [] };
const synth = window.speechSynthesis;
function loadVoices() {
  if (!synth) return;
  const vs = synth.getVoices().filter(v => /^es/i.test(v.lang)).concat(synth.getVoices().filter(v => !/^es/i.test(v.lang)));
  $('#ttsVoice').innerHTML = vs.map(v => `<option value="${esc(v.name)}">${esc(v.name.replace(/Microsoft |Google /, ''))} (${v.lang})</option>`).join('');
  if (S.voice) $('#ttsVoice').value = S.voice;
}
if (synth) { loadVoices(); synth.onvoiceschanged = loadVoices; }
const sentences = t => (t.replace(/\s+/g, ' ').match(/[^.!?;:]+[.!?;:]*\s*/g) || []).map(x => x.trim()).filter(x => x.length > 1)
  .flatMap(x => { if (x.length <= 220) return [x]; const out = []; let c = ''; for (const w of x.split(' ')) { if ((c + ' ' + w).length > 200) { out.push(c); c = w; } else c = c ? c + ' ' + w : w; } if (c) out.push(c); return out; });

async function ttsStart() {
  if (!synth) return toast('Tu navegador no tiene voz');
  tts.on = true; tts.paused = false; $('#ttsBar').classList.remove('hidden'); $('#btnTts').classList.add('on'); $('#ttsPlay').textContent = '⏸';
  $('#ttsRate').value = String(S.rate);
  await ttsLoad(); ttsSpeak();
}
async function ttsLoad() {
  tts.queue = []; tts.i = 0; tts.els = [];
  if (cur.type === 'pdf') {
    tts.page = curPage;
    if (pageTexts[curPage - 1] == null) { const tc = await (await pdf.getPage(curPage)).getTextContent(); pageTexts[curPage - 1] = tc.items.map(i => i.str).join(' '); }
    tts.queue = sentences(pageTexts[curPage - 1] || '');
  } else {
    const top = stage.getBoundingClientRect().top + 60;
    const blocks = $$('#docx p, #docx h1, #docx h2, #docx h3, #docx h4, #docx li').filter(e => e.textContent.trim());
    const start = Math.max(0, blocks.findIndex(e => e.getBoundingClientRect().bottom > top));
    blocks.slice(start).forEach(el => sentences(el.textContent).forEach(s => { tts.queue.push(s); tts.els.push(el); }));
  }
}
function ttsSpeak() {
  if (!tts.on) return;
  synth.cancel();
  if (tts.i >= tts.queue.length) {
    if (cur.type === 'pdf' && tts.page < pdf.numPages) { goTo(tts.page + 1); return ttsLoad().then(ttsSpeak); }
    toast('Fin de la lectura'); return ttsStop();
  }
  const u = new SpeechSynthesisUtterance(tts.queue[tts.i]);
  const v = synth.getVoices().find(v => v.name === $('#ttsVoice').value); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'es-ES';
  u.rate = S.rate;
  u.onend = () => { if (tts.on && !tts.paused) { tts.i++; ttsSpeak(); } };
  u.onerror = e => { if (e.error !== 'interrupted' && e.error !== 'canceled') { tts.i++; ttsSpeak(); } };
  $$('#docx .reading').forEach(e => e.classList.remove('reading'));
  const el = tts.els[tts.i]; if (el) { el.classList.add('reading'); const r = el.getBoundingClientRect(); if (r.top < 70 || r.bottom > innerHeight - 90) el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  synth.speak(u);
}
function ttsStop() {
  tts.on = false; synth?.cancel(); clearTimeout(tts.sleepT); $('#ttsSleep').value = '0';
  $('#ttsBar').classList.add('hidden'); $('#btnTts').classList.remove('on'); $$('#docx .reading').forEach(e => e.classList.remove('reading'));
}
$('#btnTts').onclick = () => tts.on ? ttsStop() : ttsStart();
$('#ttsStop').onclick = ttsStop;
$('#ttsPlay').onclick = () => {
  if (tts.paused) { tts.paused = false; $('#ttsPlay').textContent = '⏸'; ttsSpeak(); }
  else { tts.paused = true; synth.cancel(); $('#ttsPlay').textContent = '▶'; }
};
$('#ttsNext').onclick = () => { tts.i = Math.min(tts.i + 1, tts.queue.length); tts.paused = false; ttsSpeak(); };
$('#ttsPrev').onclick = () => { tts.i = Math.max(0, tts.i - 1); tts.paused = false; ttsSpeak(); };
$('#ttsRate').onchange = e => { S.rate = +e.target.value; saveS(); if (!tts.paused) ttsSpeak(); };
$('#ttsVoice').onchange = e => { S.voice = e.target.value; saveS(); if (!tts.paused) ttsSpeak(); };
$('#ttsSleep').onchange = e => { clearTimeout(tts.sleepT); const m = +e.target.value; if (m) { tts.sleepT = setTimeout(() => { ttsStop(); toast('Temporizador: lectura detenida'); }, m * 60000); toast(`Se detendrá en ${m} min`); } };
$('#ttsBar').addEventListener('click', e => e.stopPropagation());
// En Chrome la voz se corta si la frase dura >15 s; reanudar periódicamente lo evita
setInterval(() => { if (tts.on && !tts.paused && synth.speaking) { synth.pause(); synth.resume(); } }, 10000);

/* ---------- Abrir lo compartido desde WhatsApp u otras apps ---------- */
async function receiveShared() {
  if (!('caches' in window)) return;
  const cache = await caches.open('folia-shared'), keys = await cache.keys();
  if (!keys.length) return;
  const files = [];
  for (const k of keys) {
    const r = await cache.match(k), blob = await r.blob();
    let name = decodeURIComponent(r.headers.get('X-Name') || 'documento');
    const head = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
    // WhatsApp a veces manda el archivo sin extensión: se detecta por su firma
    if (!/\.(pdf|docx)$/i.test(name)) name += head[0] === 0x25 && head[1] === 0x50 ? '.pdf' : head[0] === 0x50 && head[1] === 0x4b ? '.docx' : '';
    files.push(new File([blob], name, { type: blob.type }));
    await cache.delete(k);
  }
  const ids = await addFiles(files);
  if (ids.length) openDoc(ids[0]);
}

/* ---------- Envíos PC → celular (servidor Folia Envíos) ---------- */
const API = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) ? 'http://localhost:8787' : 'https://folia-envios.onrender.com';
S.targets ||= []; // dispositivos a los que este equipo envía: [{ name, ch }]
const stored = () => { try { return JSON.parse(localStorage.getItem('folia.settings') || '{}'); } catch { return {}; } };
const myInbox = () => S.inbox || (S.inbox = stored().inbox);
addEventListener('storage', e => { if (e.key !== 'folia.settings') return; const n = stored(); S.inbox = n.inbox; S.targets = n.targets || []; pollInbox(); });
async function api(path, opts = {}, slowMsg = true) {
  const slow = slowMsg && setTimeout(() => toast('Despertando el servidor… (puede tardar ~30 s)'), 2500);
  try {
    const r = await fetch(API + path, opts);
    const j = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
    if (!r.ok) throw new Error(j?.error || 'Error ' + r.status);
    return j;
  } finally { clearTimeout(slow); }
}
const fmtSize = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const deviceName = () => /Android/i.test(navigator.userAgent) ? (navigator.userAgent.match(/;\s*([^;)]+)\s+Build/)?.[1] || 'Celular Android') : /iPhone|iPad/.test(navigator.userAgent) ? 'iPhone/iPad' : 'Computador';

function envioModal(html) {
  $('#mTitle').textContent = 'Enviar y recibir documentos'; $('#mBody').innerHTML = html;
  $('#mOk').textContent = 'Cerrar'; $('#mCancel').classList.add('hidden'); $('#modal').classList.remove('hidden');
  const close = () => { $('#modal').classList.add('hidden'); $('#mCancel').classList.remove('hidden'); clearInterval(envioModal.t); $('#mOk').onclick = null; };
  $('#mOk').onclick = close; return close;
}

// ----- Celular: recibir -----
async function showReceive() {
  if (!/Android|iPhone|iPad/i.test(navigator.userAgent) && !myInbox() && !confirm('Esta opción se usa en el CELULAR que va a recibir. Estás en un computador: ¿seguro que quieres que ESTE equipo reciba?')) return;
  envioModal(`<p>En el <b>PC</b> abre <b>folia-lector.onrender.com</b> → menú ⋯ → <b>Enviar al celular</b> y escribe este código:</p>
    <div id="pairCode" style="font:700 40px/1.2 ui-monospace,monospace;letter-spacing:8px;text-align:center;margin:14px 0">······</div>
    <p class="muted" id="pairInfo" style="text-align:center">Generando código…</p>
    <p class="muted" style="font-size:13px">Después de vincular, todo lo que mandes desde el PC llegará solo a tu biblioteca cada vez que abras Folia.</p>
    ${myInbox() ? '<p style="margin-top:10px">✅ Este celular ya está vinculado. <button class="btn primary" id="checkNow">Buscar envíos ahora</button></p><p class="muted" id="checkMsg"></p><button class="btn" id="unpair" style="margin-top:6px">Desvincular este celular</button>' : ''}`);
  $('#checkNow')?.addEventListener('click', async () => { $('#checkMsg').textContent = 'Buscando…'; $('#checkMsg').textContent = await pollInbox(true); });
  $('#unpair')?.addEventListener('click', () => { delete S.inbox; saveS(); toast('Celular desvinculado'); $('#mOk').click(); });
  try {
    const r = await api('/pair/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ch: S.inbox, name: deviceName() }) });
    S.inbox = r.ch; saveS();
    $('#pairCode').textContent = r.code;
    let left = r.exp; const tick = () => { $('#pairInfo').textContent = left > 0 ? `Válido por ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Código vencido: vuelve a abrir esta ventana'; left--; };
    tick(); envioModal.t = setInterval(() => { tick(); }, 1000);
  } catch (e) { $('#pairInfo').textContent = 'No se pudo conectar: ' + e.message; }
}
let polling = false;
async function pollInbox(manual) {
  const ch = myInbox();
  if (!ch || polling || (!manual && document.hidden)) return manual ? 'Este dispositivo no está vinculado' : '';
  polling = true; let got = 0, msg = '';
  try {
    const list = await api(`/c/${ch}/files`, {}, !!manual);
    for (const f of list) {
      toast(`Recibiendo del PC: ${f.name}`);
      const r = await fetch(`${API}/c/${ch}/files/${f.id}`); if (!r.ok) continue;
      const blob = await r.blob();
      let name = f.name; if (!/\.(pdf|docx)$/i.test(name)) name += blob.type.includes('pdf') ? '.pdf' : '.docx';
      const ids = await addFiles([new File([blob], name, { type: blob.type })]);
      if (!ids.length) { msg = `No se pudo abrir ${f.name}`; continue; } // se deja en el servidor para reintentar
      await fetch(`${API}/c/${ch}/files/${f.id}`, { method: 'DELETE' });
      got++; toast(`📥 Llegó del PC: ${f.name}`);
      if (ids.length === 1 && list.length === 1 && !cur) openDoc(ids[0]);
    }
    msg ||= got ? `Recibidos ${got} documento(s)` : 'No hay envíos pendientes';
  } catch (e) { msg = 'Sin conexión con el servidor: ' + e.message; } finally { polling = false; }
  return msg;
}
setInterval(pollInbox, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) pollInbox(); });

// ----- PC: enviar -----
function showSend() {
  const rows = S.targets.map((t, i) => `<div class="item"><span>📱</span><div class="grow"><b>${esc(t.name)}</b></div>
    <button class="btn primary" data-send="${i}">Enviar archivos</button><button class="x" data-forget="${i}" title="Olvidar">✕</button></div>`).join('');
  envioModal(`${rows || '<p class="muted">Aún no hay celulares vinculados.</p>'}
    <h4 style="margin:16px 0 6px">Vincular un celular</h4>
    <p class="muted" style="font-size:13px">En el celular abre Folia → menú ⋯ → <b>Recibir del PC</b> y escribe aquí el código que aparece.</p>
    <div style="display:flex;gap:8px"><input id="claimCode" inputmode="numeric" maxlength="6" placeholder="000000" style="font:600 20px ui-monospace,monospace;letter-spacing:4px"><button class="btn primary" id="claimBtn">Vincular</button></div>
    <div id="sendList" style="margin-top:12px"></div>`);
  $('#claimBtn').onclick = async () => {
    try {
      const r = await api('/pair/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: $('#claimCode').value }) });
      if (r.ch === myInbox()) return toast('Ese código lo generaste en ESTE mismo equipo. Genera el código en el celular.');
      if (r.name === 'Computador' && !confirm('Ese código viene de un computador, no de un celular. ¿Vincular igual?')) return;
      if (!S.targets.some(t => t.ch === r.ch)) S.targets.push({ name: r.name, ch: r.ch }); saveS();
      toast('Vinculado con ' + r.name); showSend();
    } catch (e) { toast(e.message); }
  };
  $('#mBody').onclick = e => {
    const s = e.target.dataset.send, f = e.target.dataset.forget;
    if (f != null) { S.targets.splice(+f, 1); saveS(); return showSend(); }
    if (s != null) {
      const i = document.createElement('input'); i.type = 'file'; i.multiple = true; i.accept = '.pdf,.docx';
      i.onchange = () => [...i.files].forEach(file => sendFile(S.targets[+s], file, file.name)); i.click();
    }
  };
}
const outbox = [];
function renderOutbox() {
  const el = $('#sendList'); if (!el) return;
  el.innerHTML = outbox.map(o => `<div class="item"><div class="grow">${esc(o.name)}<small>${o.state}</small></div></div>`).join('');
}
function sendFile(target, blob, name) {
  const o = { name, state: 'Enviando… 0%' }; outbox.unshift(o); renderOutbox();
  const x = new XMLHttpRequest();
  x.open('PUT', `${API}/c/${target.ch}/files`);
  x.setRequestHeader('X-Name', encodeURIComponent(name));
  x.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');
  x.upload.onprogress = e => { if (e.lengthComputable) { o.state = `Enviando… ${Math.round(e.loaded / e.total * 100)}% de ${fmtSize(e.total)}`; renderOutbox(); } };
  x.onload = () => {
    if (x.status !== 201) { o.state = '❌ ' + (JSON.parse(x.responseText || '{}').error || 'Error ' + x.status); renderOutbox(); return toast(o.state); }
    const { id } = JSON.parse(x.responseText);
    o.state = `En camino a ${target.name}: abre Folia en el celular (deja esta ventana abierta)`; renderOutbox(); toast('Enviado: ' + name);
    // Mientras espera, mantiene despierto el servidor y avisa cuando el celular lo recibe
    const iv = setInterval(async () => {
      try {
        const { state } = await api(`/c/${target.ch}/files/${id}/status`, {}, false);
        if (state === 'delivered') { clearInterval(iv); o.state = '✓ Entregado'; renderOutbox(); toast(`✓ ${name} llegó a ${target.name}`); }
        if (state === 'unknown') { clearInterval(iv); o.state = '❌ Se perdió (el servidor se reinició). Vuelve a enviarlo'; renderOutbox(); toast(o.state); }
      } catch { }
    }, 15000);
  };
  x.onerror = () => { o.state = '❌ Sin conexión con el servidor'; renderOutbox(); };
  x.send(blob);
}
async function sendDocToPhone(id) {
  if (!S.targets.length) return showSend();
  const d = docs.find(x => x.id === id), blob = await DB.file(id);
  let t = S.targets[0];
  if (S.targets.length > 1) { const v = await modal('¿A qué celular?', `<select style="width:100%">${S.targets.map((t, i) => `<option value="${i}">${esc(t.name)}</option>`).join('')}</select>`, 'Enviar'); if (v === null) return; t = S.targets[+v]; }
  showSend(); sendFile(t, blob, d.name + '.' + d.type);
}

/* ---------- Instalar ---------- */
let installEvt = null;
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone;
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; });
addEventListener('appinstalled', () => { $('#installBtn').classList.add('hidden'); toast('Folia instalada'); });
$('#installBtn').onclick = async () => {
  if (installEvt) { installEvt.prompt(); const r = await installEvt.userChoice; installEvt = null; if (r.outcome === 'accepted') $('#installBtn').classList.add('hidden'); return; }
  const ua = navigator.userAgent;
  let pasos;
  if (/SamsungBrowser/i.test(ua)) pasos = 'Toca el menú <b>☰</b> (abajo a la derecha) → <b>Añadir página a</b> → <b>Pantalla de inicio</b>.';
  else if (/iPhone|iPad/i.test(ua)) pasos = 'Toca <b>Compartir</b> (cuadro con flecha) → <b>Agregar a inicio</b>. Debe ser en Safari.';
  else if (/Android/i.test(ua)) pasos = 'En Chrome toca el menú <b>⋮</b> (arriba a la derecha) → <b>Instalar app</b> o <b>Agregar a la pantalla principal</b> → <b>Instalar</b>.<br><br>Si no aparece, recarga la página una vez y vuelve a intentarlo. Dentro de apps como WhatsApp o Instagram no se puede: abre el enlace en Chrome.';
  else if (/Firefox/i.test(ua)) pasos = 'Firefox de computador no instala apps web. Abre <b>folia-lector.onrender.com</b> en Chrome o Edge.';
  else pasos = 'En Chrome o Edge, pulsa el ícono <b>⊕ Instalar</b> al final de la barra de direcciones, o menú <b>⋮</b> → <b>Transmitir, guardar y compartir</b> → <b>Instalar página como app</b> (en Edge: <b>Aplicaciones → Instalar este sitio</b>).';
  await modal('Instalar Folia', `<p>${pasos}</p>`, 'Entendido');
};

/* ---------- Buscar actualizaciones (manual + aviso) ---------- */
async function checkVersion(manual) {
  let v = null;
  try { v = (await (await fetch('version.json?t=' + Date.now(), { cache: 'no-store' })).json()).version; } catch { }
  const newer = v && v.localeCompare(VERSION, undefined, { numeric: true }) > 0;
  $('#updBar')?.remove();
  if (newer) {
    const b = document.createElement('div'); b.id = 'updBar'; b.className = 'upd-bar';
    b.innerHTML = `<span>✨ Hay una versión nueva de Folia (${esc(v)})</span><button class="btn primary">Actualizar</button>`;
    b.querySelector('button').onclick = applyUpdate; document.body.append(b);
  } else if (manual) toast(v ? `Ya tienes la última versión (${VERSION})` : 'Sin conexión: no se pudo comprobar');
  return newer;
}
async function applyUpdate() {
  toast('Actualizando…'); saveNow();
  if (cur) localStorage.setItem('folia.reopen', cur.id);
  localStorage.setItem('folia.updated', '1');
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update(); reg?.waiting?.postMessage('skip');
    // Borra la copia guardada de la app (no tus documentos) para traer todo nuevo
    for (const k of await caches.keys()) if (k !== 'folia-shared') await caches.delete(k);
  } catch { }
  setTimeout(() => location.reload(), 600);
}

/* ---------- Inicio ---------- */
(async () => {
  $('#invert').checked = S.invert; $('#keepAwake').checked = S.awake; $('#bright').value = S.bright; $('#dim').style.opacity = 1 - S.bright;
  applyTheme();
  await DB.open();
  if (navigator.storage?.persist) navigator.storage.persist();
  await renderLibrary();
  // Compartir/abrir archivos desde el sistema (PWA instalada)
  if ('launchQueue' in window) launchQueue.setConsumer(async p => { if (p.files?.length) addFiles(await Promise.all(p.files.map(f => f.getFile()))); });
  setupUpdates();
  if (isStandalone()) $('#installBtn').classList.add('hidden');
  history.replaceState({}, '', location.pathname);
  await receiveShared();
  pollInbox();
})();
