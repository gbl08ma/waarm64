import { readFileSync } from 'node:fs';
const [asmF, splitF, fnPat] = process.argv.slice(2);
const asm = readFileSync(asmF, 'utf8').split('\n');
const ins = new Map();
const jt = [];
let tableAt = -1;
for (const l of asm) {
  const m = /^0x[0-9a-f]+\s+([0-9a-f]+)\s+(.*)$/.exec(l);
  if (!m) continue;
  const o = parseInt(m[1], 16);
  const j = /jump table entry ([0-9a-f]+)/.exec(m[2]);
  if (j) { jt.push([o, parseInt(j[1], 16)]); continue; }
  ins.set(o, m[2].replace(/^[0-9a-f]{8}\s+/, ''));
}
// The micro-op dispatch's table: the first `adr x16` (the dispatch head's).
const adr = [...ins].find(([, s]) => /^adr x16/.test(s));
const base = Number(/addr (0x[0-9a-f]+)/.exec(adr[1])[1]) - Number(/^(0x[0-9a-f]+)/.exec(asm.find((l) => /^0x/.test(l)))[1]);
const KINDS = 'Generic Nop AddI64 AddI32 AddsI SubsI AddR SubsR AddX MovI Movk Mov LogI LogR Ubfm Sbfm ShiftV Csel Ccmp Madd Adr Adrp B Bl Bcond Cbz Tbz Br Blr Ld St LdO StO Ldp Stp Maddl Extr Bit1 Fp Lse Ldx Stx Dmb Zva Cas Adc Div Mulh Bfm LdLit Mrs Msr VImm Fsel Fcmp Farith FmovG VLog VAdd DupG Cvtf Fabs Fcvt'.split(' ');
const starts = new Map();
jt.filter(([o]) => o >= base).slice(0, KINDS.length).forEach(([, t], i) => { const k = KINDS[i]; starts.set(t, starts.has(t) ? `${starts.get(t)}/${k}` : k); });
console.log('table at', base.toString(16), 'entries', starts.size);
const sorted = [...starts].sort((a, b) => a[0] - b[0]);
for (const [o, k] of sorted) console.log(o.toString(16).padStart(5), k);
const split = JSON.parse(readFileSync(splitF, 'utf8'));
const re = new RegExp(fnPat);
const ticks = Object.entries(split.hotOffsets).filter(([k]) => re.test(k)).map(([k, v]) => [Number(k.split('+').pop()), v]);
console.log(JSON.stringify(ticks.slice(0, 3)));
const extra = [[0, 'prologue'], [0xb0, 'dispatch head'], [0x35c4, 'next micro-op (Nop)'], [0x36d8, 'fused compare+B.cond'], [0x3800, 'block end: chain step'], [0x3940, 'exit path, out-of-line']];
const regs = [...sorted.filter(([o]) => o !== 0x35c4 && o !== 0x3940), ...extra].sort((a, b) => a[0] - b[0]);
const busy = split.busy;
for (const d of [0, 16, 32, 48]) {
  const by = new Map();
  for (const [o, v] of ticks) { const x = o + d; let r = regs[0][1]; for (const [s, n] of regs) if (s <= x) r = n; by.set(r, (by.get(r) ?? 0) + v); }
  const tot = ticks.reduce((a, [, v]) => a + v, 0);
  console.log(`\nshift ${d}: hot's ticks ${tot} (${(100 * tot / busy).toFixed(2)}% of busy)`);
  console.log([...by].sort((a, b) => b[1] - a[1]).slice(0, 24).map(([k, v]) => `${k} ${(100 * v / busy).toFixed(2)}`).join('; '));
}
if (process.env.TOP) {
  const lo = parseInt(process.env.LO ?? '0', 16), hi = parseInt(process.env.HI ?? 'ffff', 16);
  console.log('\ntop offsets (Chrome) with the Node instruction at the same offset and 4 before:');
  for (const [o, v] of ticks.filter(([o]) => o >= lo && o < hi).sort((a, b) => b[1] - a[1]).slice(0, Number(process.env.TOP))) {
    let r = ''; for (const [s, n] of regs) if (s <= o) r = n;
    const ctx = [-8, -4, 0].map((d) => ins.get(o + d) ?? '?').join(' | ');
    console.log(`${(100 * v / busy).toFixed(2)} ${o.toString(16)} [${r}] ${ctx}`);
  }
}
{
  const hs = sorted.map(([o]) => o).filter((o) => o !== 0x3940);
  for (const w of [8, 16, 20, 32]) for (const d of [0, 16]) {
    let n = 0; for (const [o, v] of ticks) { const x = o + d; if (hs.some((h) => x >= h && x < h + w)) n += v; }
    console.log(`landing: within ${w} bytes of a handler's start (shift ${d}): ${(100 * n / busy).toFixed(2)}% of busy`);
  }
}
