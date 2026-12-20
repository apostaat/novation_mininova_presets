'use strict';
/* global Codec, createEditor */
// Console: tweak the MiniNova sound from the computer. The synth itself makes the sound (edit buffer);
// memory changes only via the “Save” buttons.
const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const BANKS = ['A', 'B', 'C'];
const slotLabel = (b, s) => BANKS[b] + String(s).padStart(3, '0');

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

function ask({ title, body, ok = 'OK', danger = true }) {
  const dlg = $('#dlg');
  $('#dlgTitle').textContent = title;
  const b = $('#dlgBody'); b.textContent = '';
  for (const part of [].concat(body || [])) b.append(typeof part === 'string' ? el('p', '', part) : part);
  $('#dlgOk').textContent = ok; $('#dlgOk').className = danger ? 'warn' : 'primary';
  dlg.returnValue = ''; dlg.showModal();
  return new Promise(res => { dlg.onclose = () => res(dlg.returnValue === 'ok'); });
}

// ---------------------------------------------------------------- state
const S = {
  mode: 'free',
  origin: null,      // {kind:'buffer'} | {kind:'slot', bank, slot} | {kind:'file', path, i}
  target: null,      // “To slot” mode: {bank, slot} we save to
  status: null, synthNames: null, lastJobSeq: 0, afterJob: null,
  compare: false,
};
let E;

// ---------------------------------------------------------------- sending to the synth
const connected = () => !!(S.status && S.status.connected);
let sendTimer = null;
function sendSoon() { clearTimeout(sendTimer); sendTimer = setTimeout(sendNow, 50); }
async function sendNow() {
  if (!E.bytes || !connected()) return;
  const bytes = S.compare ? E.orig : E.bytes;
  try { await api('POST', '/api/synth/buffer', { hex: Codec.toHex(bytes) }); } catch (e) { toast('Could not send: ' + e.message, true); }
}
function onEdit(bytes) {
  if (S.compare) setCompare(false);
  if (document.activeElement !== $('#pName')) $('#pName').value = Codec.nameOf(bytes);
  updateButtons();
  if ($('#live').checked) sendSoon();
}

// ---------------------------------------------------------------- loading a sound
function loadSound(hex, origin, origHex) {
  S.origin = origin;
  E.load(Codec.fromHex(hex), Codec.fromHex(origHex || hex));
  $('#pName').disabled = false; $('#pName').value = Codec.nameOf(E.bytes);
  $('#pOrigin').textContent = originText();
  setCompare(false); updateButtons();
  if (connected()) sendNow();
}
function originText() {
  const o = S.origin; if (!o) return '';
  if (o.kind === 'buffer') return 'from the current synth sound';
  if (o.kind === 'slot') return 'from slot ' + slotLabel(o.bank, o.slot);
  return `from ${o.path.replace(/\.syx$/i, '')} #${o.i}`;
}
async function confirmDiscard() {
  if (!E.changed) return true;
  return ask({ title: 'Unsaved edits', body: 'Your current edits will be lost. Continue?', ok: 'Continue' });
}

$('#btnFromBuffer').onclick = guard(async () => {
  if (!await confirmDiscard()) return;
  const j = await api('POST', '/api/synth/buffer/read');
  loadSound(j.hex, { kind: 'buffer' });
});

function slotPicker(bank, slot) {
  const box = el('div', 'grid');
  const bs = el('select'); BANKS.forEach((b, i) => { const o = el('option', '', 'Bank ' + b); o.value = i; bs.append(o); }); bs.value = bank;
  const sn = el('input'); sn.type = 'number'; sn.min = 0; sn.max = 127; sn.value = slot;
  const nm = el('span', 'muted');
  const get = () => ({ bank: +bs.value, slot: Math.max(0, Math.min(127, +sn.value || 0)) });
  const upd = () => { const { bank: b, slot: s } = get(); nm.textContent = nameAt(b, s); };
  bs.onchange = sn.oninput = upd; upd();
  const w = el('span'); w.append(bs, ' ', sn);
  box.append(el('span', '', 'Slot'), w, el('span'), nm);
  return { box, get };
}
function nameAt(b, s) {
  const n = S.synthNames && S.synthNames[b] && S.synthNames[b][s];
  return n == null ? 'currently: unknown' : `currently: “${n}”`;
}

$('#btnFromSlot').onclick = guard(async () => {
  if (!await confirmDiscard()) return;
  const pk = slotPicker(0, 0);
  if (!await ask({ title: 'Load sound from slot', body: [pk.box, el('p', 'muted', 'The slot is only read; you can save anywhere.')], ok: 'Load', danger: false })) return;
  const { bank, slot } = pk.get();
  const j = await api('GET', `/api/synth/slot?bank=${BANKS[bank]}&slot=${slot}&fresh=1`);
  loadSound(j.hex, { kind: 'slot', bank, slot });
});

$('#btnFromPack').onclick = guard(async () => {
  if (!await confirmDiscard()) return;
  const files = await api('GET', '/api/library');
  const fs = el('select'); files.forEach(f => { const o = el('option', '', `${f.path.replace(/\.syx$/i, '')} (${f.count})`); o.value = f.path; fs.append(o); });
  const ps = el('select'); ps.size = 14;
  const fill = () => {
    const f = files.find(x => x.path === fs.value); ps.textContent = '';
    (f.patches || []).forEach((p, i) => { const o = el('option', '', String(i).padStart(3, '0') + '  ' + p.name); o.value = i; ps.append(o); });
    ps.value = 0;
  };
  fs.onchange = fill; fill();
  ps.ondblclick = () => $('#dlgOk').click();
  if (!await ask({ title: 'Load sound from pack', body: [fs, ps], ok: 'Load', danger: false })) return;
  const f = await api('GET', '/api/file?path=' + encodeURIComponent(fs.value));
  const i = +ps.value;
  loadSound(f.patches[i].hex, { kind: 'file', path: fs.value, i });
});

// ---------------------------------------------------------------- modes
function setMode(m) {
  S.mode = m;
  document.querySelectorAll('#mode button').forEach(b => b.classList.toggle('act', b.dataset.mode === m));
  $('#freeBar').hidden = m !== 'free';
  $('#slotBar').hidden = m !== 'slot';
  updateTargetName(); updateButtons();
}
document.querySelectorAll('#mode button').forEach(b => { b.onclick = () => setMode(b.dataset.mode); });
function targetFromInputs() { return { bank: +$('#tBank').value, slot: Math.max(0, Math.min(127, +$('#tSlot').value || 0)) }; }
function updateTargetName() { const t = targetFromInputs(); $('#tName').textContent = nameAt(t.bank, t.slot).replace('currently: ', ''); }
$('#tBank').onchange = $('#tSlot').oninput = () => { updateTargetName(); updateButtons(); };

$('#btnLoadSlot').onclick = guard(async () => {
  if (!await confirmDiscard()) return;
  const t = targetFromInputs();
  const j = await api('GET', `/api/synth/slot?bank=${BANKS[t.bank]}&slot=${t.slot}&fresh=1`);
  S.target = t;
  loadSound(j.hex, { kind: 'slot', bank: t.bank, slot: t.slot });
  toast(`Tweaking ${slotLabel(t.bank, t.slot)} “${j.name}”. Save with “Save to ${slotLabel(t.bank, t.slot)}”.`);
});

// ---------------------------------------------------------------- saving
async function writeToSlot(bank, slot) {
  const name = Codec.nameOf(E.bytes);
  const body = [`Write “${name}” to ${slotLabel(bank, slot)}. ${nameAt(bank, slot).replace('currently', 'Currently there')} — it will be replaced.`];
  if (!S.backupDone) body.push(el('p', 'muted', 'Before the first write of the session, the whole memory will be saved to backups/.'));
  if (!await ask({ title: 'Save to synth', body, ok: 'Write to ' + slotLabel(bank, slot) })) return;
  const hex = Codec.toHex(E.bytes);
  await api('POST', '/api/synth/write', { items: [{ hex, bank: BANKS[bank], slot }] });
  S.afterJob = ok => {
    if (!ok) return;
    E.orig = Codec.fromHex(hex);
    S.origin = { kind: 'slot', bank, slot }; $('#pOrigin').textContent = originText();
    if (S.mode === 'free') { $('#tBank').value = bank; $('#tSlot').value = slot; }
    S.target = { bank, slot };
    updateButtons();
  };
  await poll();
}

$('#btnSaveSlot').onclick = guard(async () => {
  const t = S.target; if (!t) return;
  await writeToSlot(t.bank, t.slot);
});

$('#btnSaveFree').onclick = guard(async () => {
  if (!E.bytes) return;
  const where = el('select');
  [['slot', 'to a synth slot'], ['file', 'to a file (append)']].forEach(([v, t]) => { const o = el('option', '', t); o.value = v; where.append(o); });
  const o0 = S.origin && S.origin.kind === 'slot' ? S.origin : { bank: 0, slot: 0 };
  const pk = slotPicker(o0.bank, o0.slot);
  const path = el('input'); path.value = 'my-banks/my-sounds.syx'; path.style.width = '100%';
  const fileBox = el('div'); fileBox.append(el('p', 'muted', 'Path inside the library folder. The file is created if it does not exist.'), path);
  const upd = () => { pk.box.hidden = where.value !== 'slot'; fileBox.hidden = where.value !== 'file'; };
  where.onchange = upd; upd();
  if (!await ask({ title: `Save “${Codec.nameOf(E.bytes)}”`, body: [where, pk.box, fileBox], ok: 'Next', danger: false })) return;
  if (where.value === 'slot') { const { bank, slot } = pk.get(); await writeToSlot(bank, slot); return; }
  let items = [];
  try { items = (await api('GET', '/api/file?path=' + encodeURIComponent(path.value))).patches.map(p => p.hex); } catch (e) { /* new file */ }
  const m = Uint8Array.from(E.bytes); m[7] = 1; m[8] = 0; m[11] = 1; m[12] = items.length % 128;
  items.push(Codec.toHex(m));
  await api('POST', '/api/file', { path: path.value, patches: items });
  E.orig = E.bytes; updateButtons();
  toast(`Appended to ${path.value} (#${items.length - 1}).`);
});

// ---------------------------------------------------------------- A/B, history, name
function setCompare(on) {
  S.compare = on;
  $('#btnCompare').classList.toggle('on', on);
  $('#btnCompare').textContent = on ? 'A/B: original' : 'A/B: edited';
  if (E.bytes && connected()) sendNow();
}
$('#btnCompare').onclick = () => { if (E.bytes) setCompare(!S.compare); };
$('#btnUndo').onclick = () => E.undo();
$('#btnRedo').onclick = () => E.redo();
$('#btnRevert').onclick = () => { if (E.bytes) E.replace(E.orig); };
$('#pName').oninput = () => { if (E.bytes) E.setName($('#pName').value); };

function updateButtons() {
  const has = !!E.bytes, busy = S.status && S.status.job.running;
  $('#btnUndo').disabled = !E.canUndo; $('#btnRedo').disabled = !E.canRedo;
  $('#btnRevert').disabled = !E.changed; $('#btnCompare').disabled = !has || !E.changed && !S.compare;
  $('#btnSaveFree').disabled = !has || busy;
  for (const id of ['#btnFromBuffer', '#btnFromSlot', '#btnLoadSlot']) $(id).disabled = !connected() || busy;
  const t = S.target, tin = targetFromInputs();
  const ready = has && t && t.bank === tin.bank && t.slot === tin.slot && S.origin && S.origin.kind === 'slot' && S.origin.bank === t.bank && S.origin.slot === t.slot;
  const sb = $('#btnSaveSlot');
  sb.textContent = 'Save to ' + slotLabel(tin.bank, tin.slot);
  sb.disabled = !ready || !connected() || busy;
  sb.title = ready ? '' : 'Press “Load slot” for the selected slot first';
}

// ---------------------------------------------------------------- computer keyboard → MiniNova notes
const KEYMAP = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12, o: 13, l: 14, p: 15 };
// the same physical keys on a Russian keyboard layout
const RU = { ф: 'a', ц: 'w', ы: 's', у: 'e', в: 'd', а: 'f', е: 't', п: 'g', н: 'y', р: 'h', г: 'u', о: 'j', л: 'k', щ: 'o', д: 'l', з: 'p', я: 'z', ч: 'x' };
let octave = 4; const held = new Map();
const chan = () => ((S.status && S.status.identity && S.status.identity.channel) || 1) - 1;
const midiSend = msgs => api('POST', '/api/synth/midi', { msgs }).catch(e => toast(e.message, true));
function allOff() { held.clear(); midiSend([[0xB0 | chan(), 123, 0], [0xB0 | chan(), 120, 0]]); }
function kbdInfo() { $('#kbdInfo').textContent = `♪ keyboard: A…L, Z/X octave (C${octave}), Esc`; $('#kbdInfo').classList.toggle('on', held.size > 0); }
function typing(t) { return t && ((t.tagName === 'INPUT' && t.type !== 'range' && t.type !== 'checkbox') || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA'); }
document.addEventListener('keydown', e => {
  if ($('#dlg').open) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !typing(e.target)) { e.preventDefault(); if (e.shiftKey) E.redo(); else E.undo(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
  const k = RU[e.key.toLowerCase()] || e.key.toLowerCase();
  if (e.key === 'Escape') { allOff(); kbdInfo(); return; }
  if (e.key === '`' || e.key === 'ё') /* ` key, also on a Russian layout */ { e.preventDefault(); if (E.bytes) setCompare(!S.compare); return; }
  if (k === 'z' || k === 'x') { octave = Math.max(0, Math.min(8, octave + (k === 'z' ? -1 : 1))); kbdInfo(); return; }
  if (!(k in KEYMAP) || e.repeat || !connected()) return;
  e.preventDefault();
  const note = Math.min(127, 12 * (octave + 1) + KEYMAP[k]);
  if (held.has(e.code)) return;
  held.set(e.code, note); kbdInfo();
  midiSend([[0x90 | chan(), note, 100]]);
});
document.addEventListener('keyup', e => {
  const note = held.get(e.code); if (note === undefined) return;
  held.delete(e.code); kbdInfo();
  midiSend([[0x80 | chan(), note, 0]]);
});
window.addEventListener('blur', () => { if (held.size) allOff(); kbdInfo(); });
window.addEventListener('beforeunload', e => { if (E && E.changed) { e.preventDefault(); e.returnValue = ''; } });

// ---------------------------------------------------------------- state
$('#btnConnect').onclick = guard(async () => { await api('POST', '/api/connect'); await poll(); toast('MiniNova connected'); });
async function poll() {
  let st;
  try { st = await api('GET', '/api/status'); } catch (e) { $('#conn').textContent = 'no connection to the tool'; $('#conn').className = 'conn off'; return; }
  S.status = st;
  const c = $('#conn');
  if (st.connected) {
    const id = st.identity;
    c.textContent = st.port + (id ? ` · channel ${id.channel}` + (id.protect ? ' · ⚠ Protect is on' : '') : ' · not responding');
    c.className = 'conn on' + (st.identity && st.identity.protect ? ' warn' : '');
  } else { c.textContent = 'not connected'; c.className = 'conn off'; }
  const job = st.job, jb = $('#job');
  if (job.seq && job.seq !== S.lastJobSeq) {
    jb.hidden = false; jb.classList.toggle('err', !!job.error);
    jb.querySelector('.bar div').style.width = (job.total ? 100 * job.done / job.total : 0) + '%';
    jb.querySelector('span').textContent = job.error ? '✗ ' + job.error : (job.running ? (job.message || job.name) : '✓ ' + job.message);
    if (job.finished) {
      S.lastJobSeq = job.seq;
      if (job.error) toast(job.error, true); else toast(job.message);
      if (S.afterJob) { S.afterJob(!job.error); S.afterJob = null; }
      await refreshNames();
    }
  }
  const log = $('#log'), txt = st.log.join('\n');
  if (log.textContent !== txt) { log.textContent = txt; log.scrollTop = log.scrollHeight; }
  updateButtons();
}
async function refreshNames() {
  const v = await api('GET', '/api/synth');
  S.synthNames = v.banks; S.backupDone = v.backupDone;
  updateTargetName();
}

(async () => {
  const params = await (await fetch('params.json')).json();
  E = createEditor({ tabsEl: $('#tabs'), panelEl: $('#panel'), params, onChange: onEdit });
  await poll();
  S.lastJobSeq = S.status ? S.status.job.seq : 0;
  await refreshNames();
  kbdInfo(); updateButtons();
  if (connected()) { try { const j = await api('POST', '/api/synth/buffer/read'); loadSound(j.hex, { kind: 'buffer' }); } catch (e) { /* the synth is silent — not a problem */ } }
  setInterval(poll, 800);
})();
