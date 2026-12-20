'use strict';
/* global Codec */
// Patch parameter panel: tabs, sections, sliders/dropdowns, edit history (undo/redo).
// Used by both the memory layout (app.js) and the console (synth.js).
(function (root) {
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  function createEditor({ tabsEl, panelEl, params, onChange }) {
    const tabs = Codec.layout(params);
    const ed = { tab: tabs.keys().next().value, bytes: null, orig: null, undo: [], redo: [] };
    let groupTimer = null, groupOpen = false;

    function load(bytes, orig) {
      ed.bytes = Uint8Array.from(bytes); ed.orig = Uint8Array.from(orig || bytes);
      ed.undo = []; ed.redo = []; groupOpen = false;
      renderTabs(); renderPanel();
    }

    // consecutive edits (dragging a slider) are merged into a single history step
    function snapshot() {
      if (!groupOpen) { ed.undo.push(Uint8Array.from(ed.bytes)); if (ed.undo.length > 200) ed.undo.shift(); ed.redo = []; groupOpen = true; }
      clearTimeout(groupTimer); groupTimer = setTimeout(() => { groupOpen = false; }, 400);
    }
    function set(p, v) {
      const before = Uint8Array.from(ed.bytes);
      if (!Codec.put(p, before, v)) return false;
      snapshot(); ed.bytes = before; onChange && onChange(ed.bytes, p);
      return true;
    }
    function setName(name) { snapshot(); Codec.setName(ed.bytes, name); onChange && onChange(ed.bytes, null); }
    function replace(bytes) { snapshot(); groupOpen = false; ed.bytes = Uint8Array.from(bytes); renderPanel(); onChange && onChange(ed.bytes, null); }
    function undo() { if (!ed.undo.length) return; ed.redo.push(ed.bytes); ed.bytes = ed.undo.pop(); groupOpen = false; renderPanel(); onChange && onChange(ed.bytes, null); }
    function redo() { if (!ed.redo.length) return; ed.undo.push(ed.bytes); ed.bytes = ed.redo.pop(); groupOpen = false; renderPanel(); onChange && onChange(ed.bytes, null); }

    function renderTabs() {
      tabsEl.textContent = '';
      for (const t of tabs.keys()) {
        const b = el('button', t === ed.tab ? 'act' : '', t);
        b.onclick = () => { ed.tab = t; renderTabs(); renderPanel(); };
        tabsEl.append(b);
      }
    }
    function renderPanel() {
      panelEl.textContent = '';
      if (!ed.bytes) return;
      for (const [sec, ps] of tabs.get(ed.tab)) {
        const card = el('div', 'card' + (ps.length > 16 ? ' compact' : ''));
        card.append(el('h4', '', sec));
        const rows = el('div', 'rows');
        for (const p of ps) rows.append(paramRow(p));
        card.append(rows); panelEl.append(card);
      }
    }
    function paramRow(p) {
      const row = el('div', 'prow'), v = Codec.get(p, ed.bytes), bd = Codec.bounds(p);
      const lab = el('label', '', Codec.labelOf(p));
      lab.title = `${p.id} (byte ${p.b}). Double-click to restore the original value`;
      row.append(lab);
      const mark = () => row.classList.toggle('changed', Codec.get(p, ed.bytes) !== Codec.get(p, ed.orig));
      let sync;
      if (p.enum) {
        const sel = el('select');
        for (let i = bd.lo; i <= bd.hi; i++) { const o = el('option', '', p.enum[i] || '#' + i); o.value = i; sel.append(o); }
        if (v < bd.lo || v > bd.hi) { const o = el('option', '', '#' + v + ' (outside the table)'); o.value = v; sel.prepend(o); }
        sel.value = v;
        sel.onchange = () => { set(p, +sel.value); mark(); };
        sync = () => { sel.value = Codec.get(p, ed.bytes); };
        row.append(sel);
      } else {
        const r = el('input'), n = el('input');
        r.type = 'range'; n.type = 'number';
        r.min = n.min = bd.lo; r.max = n.max = bd.hi; r.value = n.value = v;
        r.oninput = () => { n.value = r.value; set(p, +r.value); mark(); };
        n.onchange = () => { set(p, +n.value); r.value = n.value = Codec.get(p, ed.bytes); mark(); };
        sync = () => { r.value = n.value = Codec.get(p, ed.bytes); };
        row.append(r, n);
      }
      lab.ondblclick = () => { set(p, Codec.get(p, ed.orig)); sync(); mark(); };
      mark();
      return row;
    }

    return {
      load, undo, redo, setName, replace, renderPanel,
      get bytes() { return ed.bytes; },
      get orig() { return ed.orig; },
      set orig(o) { ed.orig = Uint8Array.from(o); renderPanel(); },
      get changed() { return !!ed.bytes && Codec.toHex(ed.bytes) !== Codec.toHex(ed.orig); },
      get canUndo() { return ed.undo.length > 0; },
      get canRedo() { return ed.redo.length > 0; },
    };
  }
  root.createEditor = createEditor;
})(window);
