'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Codec = require('./codec.js');
const PARAMS = JSON.parse(fs.readFileSync(path.join(__dirname, 'params.json'), 'utf8'));

function patches(file) {
  const d = fs.readFileSync(file), out = [];
  let s = -1;
  for (let i = 0; i < d.length; i++) {
    if (d[i] === 0xF0) s = i;
    else if (d[i] === 0xF7 && s >= 0) { if (i - s + 1 === 526) out.push(Uint8Array.from(d.subarray(s, i + 1))); s = -1; }
  }
  return out;
}
const root = path.join(__dirname, '..');
const files = fs.readdirSync(root).filter(f => f.endsWith('.syx')).map(f => path.join(root, f));

test('таблица параметров', () => {
  assert.strictEqual(PARAMS.length, 504);
  const tabs = Codec.layout(PARAMS);
  let n = 0; for (const secs of tabs.values()) for (const ps of secs.values()) n += ps.length;
  assert.strictEqual(n, 504);
  assert.ok(!tabs.has('Прочее'), 'все параметры должны попасть в группы');
});

test('get → put того же значения ничего не меняет (на реальных патчах)', () => {
  let count = 0;
  for (const f of files) for (const d of patches(f)) {
    const before = Codec.toHex(d);
    for (const p of PARAMS) {
      const v = Codec.get(p, d), b = Codec.bounds(p);
      if (v < b.lo || v > b.hi) continue; // значения вне известной таблицы не трогаем
      Codec.put(p, d, v);
    }
    assert.strictEqual(Codec.toHex(d), before);
    count++;
  }
  assert.ok(count > 100 || files.length === 0);
});

test('put меняет только свои биты и не выходит за 7 бит', () => {
  // без паков в папке берём синтетический патч
  const d = files.length ? patches(files[0])[0] : Uint8Array.from({ length: 526 }, (_, i) => (i === 0 ? 0xF0 : i === 525 ? 0xF7 : (i * 7) % 128));
  for (const p of PARAMS) {
    const b = Codec.bounds(p), copy = Uint8Array.from(d);
    for (const v of [b.lo, b.hi]) {
      Codec.put(p, copy, v);
      assert.strictEqual(Codec.get(p, copy), v, p.id);
      for (let i = 0; i < 526; i++) {
        if (i === 0 || i === 525) continue;
        assert.ok(copy[i] <= 0x7F, p.id + ' байт ' + i);
        if (i !== p.b && !(p.kind && (i === 324 || i === 325))) assert.strictEqual(copy[i], d[i], p.id + ' задел байт ' + i);
      }
    }
  }
});

test('имя', () => {
  const d = new Uint8Array(526);
  Codec.setName(d, 'Bass Ёлка 123456789');
  assert.strictEqual(Codec.nameOf(d), 'Bass ____ 123456');
  assert.deepStrictEqual(Codec.fromHex(Codec.toHex(d)), d);
});
