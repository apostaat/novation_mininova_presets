'use strict';
// Кодек параметров патча MiniNova (526 байт).
// Таблица параметров web/params.json взята из MininovaLiteEditor (MIT, github.com/hunterboo/MininovaLiteEditor).
(function (root) {
  const NAME_OFF = 15, NAME_LEN = 16, PATCH_LEN = 526;

  // ---- группировка: [вкладка, раздел]
  const ENV_NAMES = { 1: 'Env 1 · Amp', 2: 'Env 2 · Filter' };
  const RULES = [
    [/^voice-/, () => ['Осцилляторы', 'Voice']],
    [/^osc-(vibrato|drift|phase|fixed)/, () => ['Осцилляторы', 'Общие']],
    [/^osc-(\d)-level$/, () => ['Микшер', 'Уровни']],
    [/^osc-(\d)-/, m => ['Осцилляторы', 'Osc ' + m[1]]],
    [/^(ring-mod|noise|pre-fx|post-fx)/, () => ['Микшер', 'Уровни']],
    [/^filter-(routing|balance|freqlink|reslink)/, () => ['Фильтры', 'Маршрутизация']],
    [/^filter-(\d)-/, m => ['Фильтры', 'Filter ' + m[1]]],
    [/^env-(\d)-/, m => ['Огибающие', ENV_NAMES[m[1]] || 'Env ' + m[1]]],
    [/^lfo-(\d)-/, m => ['LFO', 'LFO ' + m[1]]],
    [/^mod-(\d+)-/, m => ['Мод-матрица', 'Slot ' + m[1]]],
    [/^tweak-/, () => ['Tweak', 'Назначения ручек Tweak']],
    [/^(fx-pan|fx-routing|fx-feedback)/, () => ['Эффекты', 'Общие']],
    [/^fx-(\d+)-/, m => ['Эффекты', 'FX слот ' + m[1]]],
    [/^eq-/, () => ['Эффекты', 'EQ']],
    [/^compres-(\d)/, m => ['Эффекты', 'Compressor ' + m[1]]],
    [/^distort-(\d)/, m => ['Эффекты', 'Distortion ' + m[1]]],
    [/^delay-(\d)/, m => ['Эффекты', 'Delay ' + m[1]]],
    [/^reverb-(\d)/, m => ['Эффекты', 'Reverb ' + m[1]]],
    [/^(chorus|chrous)-(\d)/, m => ['Эффекты', 'Chorus ' + m[2]]],
    [/^arp-/, () => ['Arp / Gator', 'Арпеджиатор']],
    [/^gator-/, () => ['Arp / Gator', 'Gator']],
    [/^vocoder-spectrum/, () => ['Вокодер', 'Спектр']],
    [/^vocoder-/, () => ['Вокодер', 'Vocoder']],
    [/^chorder-/, () => ['Вокодер', 'Chorder']],
    [/^vocal-tune/, () => ['Вокодер', 'Vocal Tune']],
  ];
  function groupOf(p) {
    for (const [re, fn] of RULES) { const m = p.id.match(re); if (m) return fn(m); }
    return ['Прочее', 'Прочее'];
  }
  function labelOf(p) {
    if (/^env-\d-decay-slope$/.test(p.id)) return 'Decay Slope';
    const g = p.id.match(/^gator-level-(\d+)$/); if (g) return 'Level ' + g[1];
    if (/^osc-\d-level$/.test(p.id)) return 'Osc ' + p.id[4] + ' Level';
    return p.label || p.id;
  }

  // ---- арпеджиатор хранит swing и length в особом виде (байты 324/325)
  const arpUnwritten = d => d[325] === 64 || d[325] === 0;

  function get(p, d) {
    if (p.kind === 'arpswing') return (d[325] === 64 || d[324] === 0) ? 50 : d[324];
    if (p.kind === 'arplen') return arpUnwritten(d) ? 8 : Math.max(2, ((d[325] >> 1) & 7) + 1);
    return ((d[p.b] >> p.sh) & p.m) + p.add;
  }

  function bounds(p) {
    let lo, hi;
    if (p.kind === 'arpswing') { lo = 1; hi = 99; }
    else if (p.kind === 'arplen') { lo = 2; hi = 8; }
    else { lo = p.add; hi = p.m + p.add; }
    if (p.enum) { lo = Math.max(lo, 0); hi = Math.min(hi, p.enum.length - 1); }
    else if (p.range) { lo = Math.max(lo, p.range[0]); hi = Math.min(hi, p.range[1]); }
    return { lo, hi };
  }

  // put записывает значение v в патч d (на месте). Возвращает true, если байты изменились.
  function put(p, d, v) {
    const b = bounds(p);
    v = Math.min(b.hi, Math.max(b.lo, Math.round(v)));
    if (get(p, d) === v) return false;
    if (p.kind === 'arpswing') {
      if (arpUnwritten(d)) d[325] = (d[325] === 64 ? 64 : 33) | 14;
      d[324] = v; return true;
    }
    if (p.kind === 'arplen') {
      if (arpUnwritten(d)) { d[325] = 33 | ((v - 1) << 1); if (d[324] === 0) d[324] = 50; return true; }
      d[325] = (d[325] & ~0x0E) | ((v - 1) << 1); return true;
    }
    const mask = (p.m << p.sh) & 0x7F;
    d[p.b] = (d[p.b] & ~mask & 0x7F) | (((v - p.add) << p.sh) & mask);
    return true;
  }

  function format(p, v) {
    if (p.enum && p.enum[v] !== undefined && p.enum[v] !== '') return p.enum[v];
    return String(v);
  }

  // ---- имя
  function nameOf(d) {
    let s = '';
    for (let i = NAME_OFF; i < NAME_OFF + NAME_LEN; i++) { const c = d[i]; s += c >= 32 && c < 127 ? String.fromCharCode(c) : ' '; }
    return s.replace(/\s+$/, '');
  }
  function setName(d, name) {
    for (let i = 0; i < NAME_LEN; i++) {
      let c = i < name.length ? name.charCodeAt(i) : 32;
      if (c < 32 || c >= 127) c = 95; // '_'
      d[NAME_OFF + i] = c;
    }
  }

  // ---- hex
  const toHex = d => Array.from(d, x => x.toString(16).padStart(2, '0')).join('');
  function fromHex(h) {
    const d = new Uint8Array(h.length / 2);
    for (let i = 0; i < d.length; i++) d[i] = parseInt(h.substr(i * 2, 2), 16);
    return d;
  }

  // ---- раскладка: вкладка → раздел → параметры (в порядке таблицы)
  function layout(params) {
    const tabs = new Map();
    for (const p of params) {
      const [tab, sec] = groupOf(p);
      if (!tabs.has(tab)) tabs.set(tab, new Map());
      const secs = tabs.get(tab);
      if (!secs.has(sec)) secs.set(sec, []);
      secs.get(sec).push(p);
    }
    return tabs;
  }

  const Codec = { NAME_OFF, NAME_LEN, PATCH_LEN, groupOf, labelOf, get, put, bounds, format, nameOf, setName, toHex, fromHex, layout };
  if (typeof module !== 'undefined' && module.exports) module.exports = Codec; else root.Codec = Codec;
})(typeof window !== 'undefined' ? window : globalThis);
