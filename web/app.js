'use strict';
/* global Codec */
// Раскладка памяти MiniNova: слева паки, справа 384 слота (банки A/B/C).
// Патчи из паков кладутся в слоты раскладки, изменения копятся и записываются в синтезатор одной кнопкой.
const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const BANKS = ['A', 'B', 'C'], NSLOTS = 384;
const slotLabel = i => BANKS[Math.floor(i / 128)] + String(i % 128).padStart(3, '0');
const nameOfHex = h => h ? Codec.nameOf(Codec.fromHex(h.slice(0, 64))) : '';
const PLAN_KEY = 'mininova.plan.v1';

// ---------------------------------------------------------------- API
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function toast(text, err) {
  const t = el('div', 'toast' + (err ? ' err' : ''), text); document.body.append(t);
  setTimeout(() => t.remove(), err ? 8000 : 3500);
}
const guard = fn => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, true); } };

// ---------------------------------------------------------------- состояние
const S = {
  params: [],
  files: [],           // сводка библиотеки
  open: {},            // path → {path, items:[{name,hex,orig}], dirty}
  synth: new Array(NSLOTS).fill(''), // что сейчас в синтезаторе (hex, '' — неизвестно)
  backupDone: false, capture: 0,
  plan: {},            // слот → hex: что будет записано
  pack: null,          // {kind:'file', path} | {kind:'search', q, refs:[{path,i,name}]}
  packSel: new Set(), packAnchor: -1, packFocus: -1,
  laySel: new Set(), layAnchor: -1, cursor: 0,
  status: null, lastJobSeq: 0,
};

// ---------------------------------------------------------------- план (раскладка)
// samePatch сравнивает содержимое (имя + параметры), не заголовок. Если в патче арпеджиатор
// «не задан» (байт 325 = 0 или 64), синтезатор подставляет свои значения в 324..326 — их не сравниваем.
function samePatch(planHex, synthHex) {
  if (!planHex || !synthHex) return false;
  const b325 = parseInt(planHex.substr(325 * 2, 2), 16);
  if (b325 !== 0 && b325 !== 64) return planHex.slice(30, 1050) === synthHex.slice(30, 1050);
  return planHex.slice(30, 648) === synthHex.slice(30, 648) && planHex.slice(654, 1050) === synthHex.slice(654, 1050);
}
const slotHex = i => S.plan[i] ?? S.synth[i];
const isChanged = i => S.plan[i] !== undefined && !samePatch(S.plan[i], S.synth[i]);
const changedSlots = () => Object.keys(S.plan).map(Number).filter(isChanged).sort((a, b) => a - b);
function setPlan(i, hex) { if (samePatch(hex, S.synth[i])) delete S.plan[i]; else S.plan[i] = hex; }
function prunePlan() { for (const k of Object.keys(S.plan)) if (samePatch(S.plan[k], S.synth[k])) delete S.plan[k]; }
function savePlan() { try { localStorage.setItem(PLAN_KEY, JSON.stringify(S.plan)); } catch (e) { /* переполнение — не критично */ } }
function loadPlan() { try { S.plan = JSON.parse(localStorage.getItem(PLAN_KEY) || '{}'); } catch (e) { S.plan = {}; } }

// ---------------------------------------------------------------- диалог
function ask({ title, body, ok = 'OK', danger = true, input }) {
  const dlg = $('#dlg');
  $('#dlgTitle').textContent = title;
  const b = $('#dlgBody'); b.textContent = '';
  for (const part of [].concat(body || [])) b.append(typeof part === 'string' ? el('p', '', part) : part);
  let inp = null;
  if (input) { inp = el('input'); inp.value = input.value || ''; inp.style.width = '100%'; b.append(inp); }
  $('#dlgOk').textContent = ok; $('#dlgOk').className = danger ? 'warn' : 'primary';
  dlg.returnValue = ''; dlg.showModal();
  if (inp) setTimeout(() => { inp.focus(); inp.select(); }, 0);
  return new Promise(res => { dlg.onclose = () => res(dlg.returnValue === 'ok' ? (inp ? inp.value : true) : null); });
}

// ---------------------------------------------------------------- паки
async function loadFile(path) {
  if (S.open[path]) return S.open[path];
  const j = await api('GET', '/api/file?path=' + encodeURIComponent(path));
  return (S.open[path] = { path, dirty: false, items: (j.patches || []).map(p => ({ name: p.name, hex: p.hex, orig: p.hex })) });
}
// элементы текущего списка паков: [{name, path, i, edited}]
function packRows() {
  const p = S.pack; if (!p) return [];
  if (p.kind === 'file') {
    const f = S.open[p.path];
    return f.items.map((it, i) => ({ name: it.name, path: p.path, i, edited: it.hex !== it.orig }));
  }
  return p.refs.map(r => ({ ...r, tag: r.path.replace(/\.syx$/i, '') + ' #' + r.i }));
}
async function hexOfRef(r) { return (await loadFile(r.path)).items[r.i].hex; }

function renderPackSelect() {
  const s = $('#packSelect'), cur = S.pack && S.pack.kind === 'file' ? S.pack.path : '';
  s.textContent = '';
  if (!cur) s.append(Object.assign(el('option', '', S.pack ? '— результаты поиска —' : '— выберите пак —'), { value: '' }));
  for (const f of S.files) {
    const o = el('option', '', `${f.path.replace(/\.syx$/i, '')}  (${f.count})` + (S.open[f.path] && S.open[f.path].dirty ? ' •' : ''));
    o.value = f.path; s.append(o);
  }
  s.value = cur;
}

const openPack = guard(async path => {
  await loadFile(path);
  S.pack = { kind: 'file', path }; $('#search').value = '';
  S.packSel = new Set(); S.packAnchor = -1; S.packFocus = -1;
  renderPackSelect(); renderPack();
});

function renderPack() {
  const list = $('#packList'); list.textContent = '';
  const rows = packRows();
  rows.forEach((r, k) => {
    const d = el('div', 'row' + (S.packSel.has(k) ? ' sel' : '') + (r.edited ? ' edited' : ''));
    d.append(el('span', 'i', String(r.i).padStart(3, '0')), el('span', 'nm', r.name));
    if (r.tag) d.append(el('span', 'tag', r.tag));
    d.draggable = true; d.dataset.k = k;
    list.append(d);
  });
  const f = S.pack && S.pack.kind === 'file' ? S.open[S.pack.path] : null;
  $('#packInfo').textContent = !S.pack ? '' : (S.pack.kind === 'search' ? `найдено: ${rows.length}` : `${rows.length} патчей`) + (S.packSel.size ? ` · выделено ${S.packSel.size}` : '');
  $('#packSave').hidden = !(f && f.dirty);
  updatePlaceHint();
}
function updatePackSelClasses() {
  const ch = $('#packList').children;
  for (let k = 0; k < ch.length; k++) ch[k].classList.toggle('sel', S.packSel.has(k));
  const rows = packRows();
  $('#packInfo').textContent = !S.pack ? '' : (S.pack.kind === 'search' ? `найдено: ${rows.length}` : `${rows.length} патчей`) + (S.packSel.size ? ` · выделено ${S.packSel.size}` : '');
  updatePlaceHint();
}
function updatePlaceHint() {
  const n = S.packSel.size;
  $('#btnPlace').disabled = !n;
  $('#btnPlaceAll').disabled = !(S.pack && packRows().length);
  $('#placeHint').textContent = `с ${slotLabel(S.cursor)}` + (n ? ` по ${slotLabel(Math.min(NSLOTS - 1, S.cursor + n - 1))}` : '');
}

// выделение мышью/клавишами (общая логика для пака и раскладки)
function applyClick(set, anchor, k, e) {
  if (e.shiftKey && anchor >= 0) {
    if (!(e.metaKey || e.ctrlKey)) set.clear();
    const [a, b] = anchor < k ? [anchor, k] : [k, anchor];
    for (let x = a; x <= b; x++) set.add(x);
    return anchor;
  }
  if (e.metaKey || e.ctrlKey) { if (set.has(k)) set.delete(k); else set.add(k); return k; }
  set.clear(); set.add(k); return k;
}

$('#packList').addEventListener('click', guard(async e => {
  const row = e.target.closest('.row'); if (!row) return;
  const k = +row.dataset.k;
  S.packAnchor = applyClick(S.packSel, S.packAnchor, k, e); S.packFocus = k;
  updatePackSelClasses();
  if (!e.shiftKey && !e.metaKey && !e.ctrlKey) await auditionRef(packRows()[k]);
}));
$('#packList').addEventListener('dblclick', guard(async e => {
  const row = e.target.closest('.row'); if (!row) return;
  const r = packRows()[+row.dataset.k];
  openEditor(await hexOfRef(r), { kind: 'file', path: r.path, i: r.i });
}));
$('#packList').addEventListener('keydown', guard(async e => {
  const rows = packRows(); if (!rows.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const k = Math.max(0, Math.min(rows.length - 1, S.packFocus + (e.key === 'ArrowDown' ? 1 : -1)));
    S.packAnchor = applyClick(S.packSel, e.shiftKey ? S.packAnchor : k, k, { shiftKey: e.shiftKey }); S.packFocus = k;
    updatePackSelClasses(); $('#packList').children[k].scrollIntoView({ block: 'nearest' });
    if (!e.shiftKey) await auditionRef(rows[k]);
  } else if (e.key === 'a' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault(); S.packSel = new Set(rows.map((_, k) => k)); updatePackSelClasses();
  } else if (e.key === 'Enter') { e.preventDefault(); await placeSelected(); }
  else if (e.key === ' ') { e.preventDefault(); if (S.packFocus >= 0) await auditionRef(rows[S.packFocus], true); }
}));
$('#packList').addEventListener('dragstart', e => {
  const row = e.target.closest('.row'); if (!row) return;
  const k = +row.dataset.k;
  if (!S.packSel.has(k)) { S.packSel = new Set([k]); S.packAnchor = k; updatePackSelClasses(); }
  e.dataTransfer.setData('text/x-pack', JSON.stringify([...S.packSel].sort((a, b) => a - b)));
  e.dataTransfer.effectAllowed = 'copy';
});
$('#packSelect').onchange = () => { if ($('#packSelect').value) openPack($('#packSelect').value); };

let searchTimer = null;
$('#search').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = $('#search').value.trim().toLowerCase();
    if (!q) { S.pack = null; renderPackSelect(); renderPack(); return; }
    const refs = [];
    for (const f of S.files) (f.patches || []).forEach((p, i) => { if (p.name.toLowerCase().includes(q)) refs.push({ path: f.path, i, name: p.name }); });
    S.pack = { kind: 'search', q, refs }; S.packSel = new Set(); S.packAnchor = -1; S.packFocus = -1;
    renderPackSelect(); renderPack();
  }, 150);
};

// ---------------------------------------------------------------- раскладка
function renderLayout() {
  const box = $('#banks'); box.textContent = '';
  for (let b = 0; b < 3; b++) {
    const col = el('div', 'bank'), h = el('h4');
    let n = 0; for (let s = 0; s < 128; s++) if (isChanged(b * 128 + s)) n++;
    h.append(el('span', '', 'Банк ' + BANKS[b]), el('span', 'n', n ? `изменено ${n}` : ''));
    const list = el('div', 'list'); list.tabIndex = 0;
    for (let s = 0; s < 128; s++) list.append(slotRow(b * 128 + s));
    col.append(h, list); box.append(col);
  }
  updateLayoutInfo();
}
function slotRow(i) {
  const d = el('div', 'row slot'), hex = slotHex(i);
  d.dataset.i = i; d.draggable = true;
  d.append(el('span', 'i', String(i % 128).padStart(3, '0')), el('span', 'nm', hex ? nameOfHex(hex) : '(не прочитан)'));
  if (isChanged(i) && S.synth[i]) d.append(el('span', 'old', nameOfHex(S.synth[i])));
  d.classList.toggle('unknown', !hex);
  d.classList.toggle('changed', isChanged(i));
  d.classList.toggle('sel', S.laySel.has(i));
  d.classList.toggle('cursor', S.cursor === i);
  return d;
}
function refreshSlots(idxs) {
  for (const i of idxs) {
    const old = document.querySelector(`.slot[data-i="${i}"]`);
    if (old) old.replaceWith(slotRow(i));
  }
  // счётчики в заголовках банков
  document.querySelectorAll('.bank h4 .n').forEach((n, b) => {
    let c = 0; for (let s = 0; s < 128; s++) if (isChanged(b * 128 + s)) c++;
    n.textContent = c ? `изменено ${c}` : '';
  });
  updateLayoutInfo();
}
function refreshSel() {
  document.querySelectorAll('.slot').forEach(d => {
    const i = +d.dataset.i;
    d.classList.toggle('sel', S.laySel.has(i)); d.classList.toggle('cursor', S.cursor === i);
  });
  updatePlaceHint(); updateLayoutInfo();
}
function updateLayoutInfo() {
  const n = changedSlots().length, known = S.synth.filter(Boolean).length;
  $('#layInfo').textContent = (known < NSLOTS ? `прочитано ${known}/384 · ` : '') + `выбран ${slotLabel(S.cursor)}` + (S.laySel.size > 1 ? ` (+${S.laySel.size - 1})` : '');
  const w = $('#btnWrite'); w.textContent = n ? `Записать изменения (${n})` : 'Записать изменения';
  w.disabled = !n || !(S.status && S.status.connected) || (S.status && S.status.job.running);
  $('#btnRevertAll').disabled = !n;
  $('#btnRevertSel').disabled = ![...S.laySel].some(isChanged);
}

$('#banks').addEventListener('click', guard(async e => {
  const row = e.target.closest('.slot'); if (!row) return;
  const i = +row.dataset.i;
  S.layAnchor = applyClick(S.laySel, S.layAnchor, i, e);
  S.cursor = Math.min(...S.laySel.size ? S.laySel : [i]);
  refreshSel();
  if (!e.shiftKey && !e.metaKey && !e.ctrlKey && slotHex(i)) await auditionHex(slotHex(i));
}));
$('#banks').addEventListener('dblclick', e => {
  const row = e.target.closest('.slot'); if (!row) return;
  const i = +row.dataset.i; if (slotHex(i)) openEditor(slotHex(i), { kind: 'slot', i });
});
$('#banks').addEventListener('keydown', guard(async e => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const i = Math.max(0, Math.min(NSLOTS - 1, S.cursor + (e.key === 'ArrowDown' ? 1 : -1)));
    S.layAnchor = applyClick(S.laySel, e.shiftKey ? S.layAnchor : i, i, { shiftKey: e.shiftKey });
    S.cursor = i; refreshSel();
    const d = document.querySelector(`.slot[data-i="${i}"]`); if (d) { d.scrollIntoView({ block: 'nearest' }); d.parentElement.focus(); }
    if (!e.shiftKey && slotHex(i)) await auditionHex(slotHex(i));
  } else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); revertSel(); }
  else if (e.key === 'Enter') { if (slotHex(S.cursor)) openEditor(slotHex(S.cursor), { kind: 'slot', i: S.cursor }); }
  else if (e.key === ' ') { e.preventDefault(); if (slotHex(S.cursor)) await auditionHex(slotHex(S.cursor), true); }
}));

// перетаскивание: из пака — положить подряд; внутри раскладки — переместить блок (вытесненные патчи меняются местами)
$('#banks').addEventListener('dragstart', e => {
  const row = e.target.closest('.slot'); if (!row) return;
  const i = +row.dataset.i;
  if (!S.laySel.has(i)) { S.laySel = new Set([i]); S.layAnchor = i; S.cursor = i; refreshSel(); }
  e.dataTransfer.setData('text/x-slots', JSON.stringify([...S.laySel].sort((a, b) => a - b)));
  e.dataTransfer.effectAllowed = 'move';
});
let dropRow = null;
$('#banks').addEventListener('dragover', e => {
  const row = e.target.closest('.slot'); if (!row) return;
  e.preventDefault();
  if (dropRow !== row) { if (dropRow) dropRow.classList.remove('drop'); dropRow = row; row.classList.add('drop'); }
});
$('#banks').addEventListener('dragleave', e => { if (dropRow && !e.relatedTarget?.closest?.('#banks')) { dropRow.classList.remove('drop'); dropRow = null; } });
$('#banks').addEventListener('drop', guard(async e => {
  const row = e.target.closest('.slot'); if (dropRow) dropRow.classList.remove('drop'); dropRow = null;
  if (!row) return;
  e.preventDefault();
  const at = +row.dataset.i;
  const pk = e.dataTransfer.getData('text/x-pack'), sl = e.dataTransfer.getData('text/x-slots');
  if (pk) { const rows = packRows(); await placeRefs(JSON.parse(pk).map(k => rows[k]), at); }
  else if (sl) moveSlots(JSON.parse(sl), at);
}));

// placeRefs кладёт патчи подряд, начиная со слота start
async function placeRefs(refs, start) {
  if (!refs.length) return;
  const room = NSLOTS - start, n = Math.min(refs.length, room);
  const hexes = [];
  for (const r of refs.slice(0, n)) hexes.push(await hexOfRef(r));
  const idxs = [];
  hexes.forEach((h, k) => { setPlan(start + k, h); idxs.push(start + k); });
  savePlan();
  S.laySel = new Set(idxs); S.layAnchor = start;
  S.cursor = Math.min(NSLOTS - 1, start + n);
  refreshSlots(idxs); refreshSel();
  const d = document.querySelector(`.slot[data-i="${S.cursor}"]`); if (d) d.scrollIntoView({ block: 'nearest' });
  toast(`Положено ${n}: ${slotLabel(start)}–${slotLabel(start + n - 1)}` + (refs.length > n ? `. Не поместилось ${refs.length - n}` : '') + '. В синтезатор пока ничего не записано.');
}
const placeSelected = guard(async () => {
  const rows = packRows();
  await placeRefs([...S.packSel].sort((a, b) => a - b).map(k => rows[k]), S.cursor);
});
const placeAll = guard(async () => {
  const rows = packRows(); if (!rows.length) return;
  const room = NSLOTS - S.cursor;
  if (rows.length > room && !await ask({ title: 'Не всё поместится', body: `В паке ${rows.length} патчей, а от ${slotLabel(S.cursor)} до конца памяти ${room} слотов. Положить первые ${room}?`, ok: 'Положить', danger: false })) return;
  await placeRefs(rows, S.cursor);
});

function moveSlots(src, at) {
  const n = src.length; if (!n) return;
  if (at + n > NSLOTS) at = NSLOTS - n;
  const target = Array.from({ length: n }, (_, k) => at + k);
  if (target.every((t, k) => t === src[k])) return;
  const srcSet = new Set(src), tgtSet = new Set(target);
  const moving = src.map(slotHex);
  const displaced = target.filter(t => !srcSet.has(t)).map(slotHex);
  const vacated = src.filter(s => !tgtSet.has(s));
  target.forEach((t, k) => setPlan(t, moving[k]));
  vacated.forEach((v, k) => setPlan(v, displaced[k]));
  savePlan();
  S.laySel = new Set(target); S.cursor = at; S.layAnchor = at;
  refreshSlots([...target, ...vacated]); refreshSel();
}

function revertSel() {
  const idxs = [...S.laySel].filter(isChanged);
  idxs.forEach(i => delete S.plan[i]); savePlan(); refreshSlots(idxs);
}
$('#btnRevertSel').onclick = revertSel;
$('#btnRevertAll').onclick = guard(async () => {
  const n = changedSlots().length;
  if (!await ask({ title: 'Сбросить раскладку', body: `Отменить все ${n} запланированных изменений? Синтезатор это не затрагивает.`, ok: 'Сбросить' })) return;
  S.plan = {}; savePlan(); renderLayout();
});
$('#btnPlace').onclick = placeSelected;
$('#btnPlaceAll').onclick = placeAll;

// ---------------------------------------------------------------- запись
$('#btnWrite').onclick = guard(async () => {
  const idxs = changedSlots(); if (!idxs.length) return;
  const lines = idxs.map(i => `${slotLabel(i)}  ${S.synth[i] ? nameOfHex(S.synth[i]).padEnd(16) : '?'.padEnd(16)} → ${nameOfHex(S.plan[i])}`).join('\n');
  const perBank = BANKS.map((b, k) => [b, idxs.filter(i => Math.floor(i / 128) === k).length]).filter(x => x[1]).map(([b, c]) => `${b}: ${c}`).join(', ');
  const body = [`Будет перезаписано ${idxs.length} слотов (${perBank}). Займёт около ${Math.ceil(idxs.length * 0.3)} с.`, el('pre', '', lines)];
  if (!S.backupDone) body.push(el('p', 'muted', 'Сначала вся память (384 патча) будет прочитана и сохранена в backups/. Если бэкап не удастся, запись не начнётся.'));
  if (!await ask({ title: 'Записать раскладку в MiniNova', body, ok: `Записать ${idxs.length}` })) return;
  await api('POST', '/api/synth/write', { items: idxs.map(i => ({ hex: S.plan[i], bank: BANKS[Math.floor(i / 128)], slot: i % 128 })) });
  await poll();
});

$('#btnRead').onclick = guard(async () => { await api('POST', '/api/synth/backup'); await poll(); });

$('#btnSaveLayout').onclick = guard(async () => {
  const missing = []; for (let i = 0; i < NSLOTS; i++) if (!slotHex(i)) missing.push(i);
  if (missing.length) throw new Error(`Не прочитано ${missing.length} слотов. Сначала нажмите «Прочитать из синта».`);
  const d = new Date(), p2 = x => String(x).padStart(2, '0');
  const path = await ask({ title: 'Сохранить раскладку в файл', body: 'Все 384 слота в одном .syx (путь в папке библиотеки). Потом его можно разложить обратно кнопкой «весь пак →» от A000.', ok: 'Сохранить', danger: false, input: { value: `my-banks/layout-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.syx` } });
  if (!path) return;
  const patches = []; for (let i = 0; i < NSLOTS; i++) { const m = Codec.fromHex(slotHex(i)); m[7] = 1; m[8] = 0; m[11] = Math.floor(i / 128) + 1; m[12] = i % 128; patches.push(Codec.toHex(m)); }
  await api('POST', '/api/file', { path, patches });
  toast('Сохранено: ' + path); await refreshLibrary();
});

// ---------------------------------------------------------------- прослушивание
let lastAud = '';
async function auditionHex(hex, force) {
  if (!hex || !(S.status && S.status.connected)) return;
  if (!force && !$('#autoAudition').checked) return;
  if (!force && hex === lastAud) return;
  lastAud = hex;
  try { await api('POST', '/api/synth/buffer', { hex }); } catch (e) { toast('Не удалось отправить в синтезатор: ' + e.message, true); }
}
async function auditionRef(r, force) { if (r) await auditionHex(await hexOfRef(r), force); }

// ---------------------------------------------------------------- редактор (общий модуль editor.js)
let E = null; // создаётся при старте
let edOrigin = null; // {kind:'file',path,i} | {kind:'slot',i} | {kind:'buffer'}
function openEditor(hex, origin) {
  edOrigin = origin;
  let orig = hex;
  if (origin.kind === 'file') orig = S.open[origin.path].items[origin.i].orig;
  if (origin.kind === 'slot' && S.synth[origin.i]) orig = S.synth[origin.i];
  $('#editor').hidden = false;
  E.load(Codec.fromHex(hex), Codec.fromHex(orig));
  $('#pName').value = Codec.nameOf(E.bytes);
  $('#pOrigin').textContent = origin.kind === 'slot' ? 'слот ' + slotLabel(origin.i) + ' (раскладка)' : origin.kind === 'file' ? `${origin.path} #${origin.i}` : 'текущий звук синтезатора';
  $('#ePlace').hidden = origin.kind === 'slot';
  updateEditorButtons();
  if ($('#live').checked) auditionHex(hex, true);
}
function closeEditor() { $('#editor').hidden = true; edOrigin = null; }
$('#eClose').onclick = closeEditor;
document.addEventListener('keydown', e => {
  if ($('#editor').hidden || $('#dlg').open) return;
  if (e.key === 'Escape') closeEditor();
  else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && e.target.tagName !== 'INPUT') { e.preventDefault(); if (e.shiftKey) E.redo(); else E.undo(); }
});

// правка сохраняется туда, откуда патч открыт: в файл пака (затем «Сохранить файл») или в слот раскладки
function commitEdit(bytes) {
  if (!edOrigin) return;
  const o = edOrigin, hex = Codec.toHex(bytes);
  if (document.activeElement !== $('#pName')) $('#pName').value = Codec.nameOf(bytes);
  if (o.kind === 'file') {
    const f = S.open[o.path], it = f.items[o.i];
    it.hex = hex; it.name = Codec.nameOf(bytes);
    f.dirty = f.items.some(x => x.hex !== x.orig);
    if (S.pack) renderPack();
    renderPackSelect();
  } else if (o.kind === 'slot') {
    setPlan(o.i, hex); savePlan(); refreshSlots([o.i]);
  }
  updateEditorButtons();
  if ($('#live').checked) sendSoon();
}
let sendTimer = null;
function sendSoon() { clearTimeout(sendTimer); sendTimer = setTimeout(() => edOrigin && auditionHex(Codec.toHex(E.bytes), true), 60); }
function updateEditorButtons() {
  if (!edOrigin) return;
  $('#eSend').disabled = !(S.status && S.status.connected);
  $('#eRevert').disabled = !E.changed;
}
$('#eSend').onclick = guard(() => auditionHex(Codec.toHex(E.bytes), true));
$('#eRevert').onclick = () => { E.replace(E.orig); $('#pName').value = Codec.nameOf(E.bytes); };
$('#pName').oninput = () => { if (edOrigin) E.setName($('#pName').value); };
$('#ePlace').onclick = () => {
  const i = S.cursor, hex = Codec.toHex(E.bytes);
  setPlan(i, hex); savePlan(); refreshSlots([i]);
  toast(`«${Codec.nameOf(E.bytes)}» положен в ${slotLabel(i)}. В синтезатор пока ничего не записано.`);
};
$('#packSave').onclick = guard(async () => {
  const f = S.open[S.pack.path];
  const mine = f.path.startsWith('my-banks/') || f.path.startsWith('captures/');
  if (!mine && !await ask({ title: 'Перезаписать файл пака?', body: `«${f.path}» будет перезаписан. Старая версия сохранится в .mininova/trash.`, ok: 'Перезаписать' })) return;
  await api('POST', '/api/file', { path: f.path, patches: f.items.map(x => x.hex) });
  f.items.forEach(x => { x.orig = x.hex; }); f.dirty = false;
  toast('Сохранено: ' + f.path); renderPack(); await refreshLibrary();
});

// ---------------------------------------------------------------- верхняя панель
$('#btnConnect').onclick = guard(async () => { await api('POST', '/api/connect'); await poll(); toast('MiniNova подключена'); });
$('#btnGrab').onclick = guard(async () => { const j = await api('POST', '/api/synth/buffer/read'); openEditor(j.hex, { kind: 'buffer' }); });
$('#btnCapture').onclick = guard(async () => { const j = await api('POST', '/api/capture/save'); toast('Сохранено: ' + j.path); await refreshLibrary(); });
$('#btnHelp').onclick = () => ask({
  title: 'Как пользоваться', ok: 'Понятно', danger: false,
  body: [
    'Справа раскладка: все 384 слота MiniNova. Сначала там то, что сейчас в синтезаторе.',
    'Выберите слот, с которого начинать, затем выделите патчи в паке слева (Shift/Cmd+клик, Cmd+A) и нажмите «→ в раскладку» (или Enter, или перетащите на слот). Патчи лягут подряд, а выбранный слот сдвинется дальше, так что следующий пак можно класть сразу.',
    'Пак больше 128 патчей (например, бэкап на 384) переходит через границу банков: A127 → B000 → … → C127.',
    'Внутри раскладки слоты можно перетаскивать: вытесненные патчи меняются местами с перемещёнными. Del возвращает выделенные слоты к тому, что в синтезаторе.',
    'Изменённые слоты подсвечены, старое имя зачёркнуто. Ничего не пишется, пока вы не нажмёте «Записать изменения»: тогда записываются все изменённые слоты сразу, во всех банках. Перед первой записью за сессию автоматически делается полный бэкап в backups/.',
    'Клик по патчу — прослушать (уходит в edit buffer, память не меняется). Двойной клик — редактор параметров.',
  ],
});

// ---------------------------------------------------------------- опрос состояния
async function poll() {
  let st;
  try { st = await api('GET', '/api/status'); } catch (e) { $('#conn').textContent = 'нет связи с утилитой'; $('#conn').className = 'conn off'; return; }
  S.status = st;
  const c = $('#conn');
  if (st.connected) {
    const id = st.identity;
    c.textContent = st.port + (id ? ` · канал ${id.channel}` + (id.protect ? ' · ⚠ Protect включён' : '') : ' · не отвечает');
    c.title = id ? `Ответ на идентификацию: ${id.raw}` : '';
    c.className = 'conn on' + (st.identity && st.identity.protect ? ' warn' : '');
  } else { c.textContent = 'не подключено'; c.className = 'conn off'; }
  const job = st.job, jb = $('#job');
  $('#btnRead').disabled = !st.connected || job.running;
  $('#btnGrab').disabled = !st.connected || job.running;
  if (job.seq) {
    jb.hidden = false; jb.classList.toggle('err', !!job.error);
    jb.querySelector('.bar div').style.width = (job.total ? 100 * job.done / job.total : 0) + '%';
    const t = job.error ? '✗ ' + job.error : (job.running ? (job.message || job.name) : '✓ ' + job.message);
    jb.querySelector('span').textContent = t; jb.title = t;
  }
  if (job.seq !== S.lastJobSeq && job.finished) {
    S.lastJobSeq = job.seq;
    if (job.error) toast(job.name + ': ' + job.error, true); else toast(job.message);
    await refreshSynth(true); await refreshLibrary();
  }
  if (job.running) await refreshSynth(false);
  const log = $('#log'), txt = st.log.join('\n');
  if (log.textContent !== txt) { log.textContent = txt; log.scrollTop = log.scrollHeight; }
  updateLayoutInfo(); updateEditorButtons();
}

let lastSynthTxt = '';
async function refreshSynth(force) {
  const j = await api('GET', '/api/synth/all');
  S.backupDone = j.backupDone;
  if (j.capture !== S.capture) { S.capture = j.capture; $('#btnCapture').hidden = !j.capture; $('#btnCapture').textContent = `Сохранить принятые дампы (${j.capture})`; }
  const txt = j.slots.join('');
  if (!force && txt === lastSynthTxt) return;
  lastSynthTxt = txt;
  S.synth = j.slots;
  prunePlan(); savePlan(); renderLayout();
}
async function refreshLibrary() {
  S.files = await api('GET', '/api/library');
  renderPackSelect();
}

// ---------------------------------------------------------------- старт
(async () => {
  S.params = await (await fetch('params.json')).json();
  E = createEditor({ tabsEl: $('#tabs'), panelEl: $('#panel'), params: S.params, onChange: commitEdit });
  loadPlan();
  await Promise.all([refreshLibrary(), poll()]);
  await refreshSynth(true);
  S.lastJobSeq = S.status ? S.status.job.seq : 0;
  S.laySel = new Set([0]); refreshSel();
  renderPack();
  setInterval(poll, 700);
})();
