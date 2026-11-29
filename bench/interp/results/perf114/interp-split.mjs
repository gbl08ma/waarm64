// PERF loop 114: the block interpreter's busy ticks in V8 `--prof` isolate logs, split by function (the pc's, and
// inclusive: a function anywhere on the stack under `jit::interpret`), with `hot`'s ticks by offset.
// node interp-split.mjs [--json out.json] [--hot N] <isolate-*.log...>
// The tick and code-event parsing is bench/boot/results/perf111/prof-attr.mjs.txt's.
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
let json = '', hotN = 0;
const files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--json') json = args[++i];
  else if (args[i] === '--hot') hotN = Number(args[++i]);
  else files.push(args[i]);
}
const short = (n) => {
  if (n === undefined) return '(unresolved)';
  if (/^0x[0-9a-f]+_pa0x/.test(n)) return '(guest code)';
  return n.replace(/Cs[0-9A-Za-z]+_12waarm64_core/g, '').slice(0, 150);
};
let busyAll = 0, interpAll = 0;
const byPc = new Map(); // pc fn under interpret
const inclUnder = new Map(); // fn on stack (under interpret) -> ticks
const hotOff = new Map(); // `${name}+off` -> ticks
const hotSize = new Map();
const isInterp = (n) => n && /3jit9interpret/.test(n);
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  const code = [], ticks = [], libs = [];
  for (const l of text.split('\n')) {
    if (l.startsWith('tick,')) {
      const p = l.split(',');
      ticks.push({ pc: Number(p[1]), ts: Number(p[2]), state: Number(p[5]), stack: p.slice(6).map(Number) });
    } else if (l.startsWith('code-creation,')) {
      const p = l.split(',');
      let name = p[6];
      if (p[1] === 'Builtin' || p[1] === 'BytecodeHandler') name = `Builtin:${name}`;
      code.push({ ts: Number(p[3]), op: 'c', addr: Number(p[4]), size: Number(p[5]), name });
    } else if (l.startsWith('code-move,')) {
      const p = l.split(',');
      code.push({ ts: -1, op: 'm', from: Number(p[1]), to: Number(p[2]) });
    } else if (l.startsWith('code-delete,')) code.push({ ts: -1, op: 'd', addr: Number(l.split(',')[1]) });
    else if (l.startsWith('shared-library,')) { const p = l.split(','); libs.push({ name: p[1], start: Number(p[2]), end: Number(p[3]) }); }
  }
  for (let i = 0; i < code.length; i++) if (code[i].ts < 0) code[i].ts = i ? code[i - 1].ts : 0;
  ticks.sort((a, b) => a.ts - b.ts);
  const live = [];
  const find = (a) => { let lo = 0, hi = live.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (live[m].start <= a) { r = m; lo = m + 1; } else hi = m - 1; } return r >= 0 && a < live[r].end ? r : -1; };
  const insert = (e) => { let lo = 0, hi = live.length; while (lo < hi) { const m = (lo + hi) >> 1; if (live[m].start < e.start) lo = m + 1; else hi = m; } let i = lo; if (i > 0 && live[i - 1].end > e.start) i--; let j = i; while (j < live.length && live[j].start < e.end) j++; live.splice(i, j - i, e); };
  const resolve = (a) => { const k = find(a); if (k >= 0) return { name: live[k].name, off: a - live[k].start, size: live[k].end - live[k].start }; const s = libs.find((s) => a >= s.start && a < s.end); return s ? { name: `native:${s.name.replace(/.*\//, '')}` } : {}; };
  let ci = 0, busy = 0, guest = 0, interp = 0;
  const lp = new Map(), li = new Map(), lh = new Map();
  for (const t of ticks) {
    while (ci < code.length && code[ci].ts <= t.ts) {
      const e = code[ci++];
      if (e.op === 'c') insert({ start: e.addr, end: e.addr + Math.max(e.size, 1), name: e.name });
      else if (e.op === 'm') { const k = find(e.from); if (k >= 0) { const o = live.splice(k, 1)[0]; insert({ ...o, start: e.to, end: e.to + (o.end - o.start) }); } }
      else { const k = find(e.addr); if (k >= 0 && live[k].start === e.addr) live.splice(k, 1); }
    }
    if (t.state === 7 || t.state === 8) continue;
    const r = resolve(t.pc);
    const frames = t.stack.map(resolve).map((s) => s.name);
    const names = [r.name, ...frames];
    if (!names.some((n) => n && /waarm64_core|_pa0x|vm_run/.test(n))) continue;
    busy++;
    if (r.name && /_pa0x/.test(r.name)) guest++;
    // Under the interpreter: jit::interpret on the stack (or the pc), and no guest code between (compiled code
    // called from the interpreter never happens; helpers under compiled code are not under interpret).
    const ii = names.findIndex(isInterp);
    if (ii < 0) continue;
    const g = names.slice(0, ii).findIndex((n) => n && /_pa0x/.test(n));
    if (g >= 0) continue;
    interp++;
    const pk = short(r.name);
    lp.set(pk, (lp.get(pk) ?? 0) + 1);
    const seen = new Set();
    for (const n of names.slice(0, ii + 1)) { const k = short(n); if (!seen.has(k)) { seen.add(k); li.set(k, (li.get(k) ?? 0) + 1); } }
    if (r.name && /5block3hot/.test(r.name)) { const k = `${pk}+${r.off}`; lh.set(k, (lh.get(k) ?? 0) + 1); hotSize.set(pk, r.size); }
  }
  if (guest < 100) continue;
  busyAll += busy; interpAll += interp;
  for (const [m, d] of [[lp, byPc], [li, inclUnder], [lh, hotOff]]) for (const [k, v] of m) d.set(k, (d.get(k) ?? 0) + v);
}
const pct = (v) => ((100 * v) / busyAll).toFixed(2).padStart(6);
console.log(`vCPU busy ticks ${busyAll}; under jit::interpret ${interpAll} (${pct(interpAll)}%)`);
console.log('\nby the pc (under interpret), % of busy:');
for (const [k, v] of [...byPc].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`${pct(v)}%  ${k}`);
console.log('\ninclusive under interpret (on the stack), % of busy:');
for (const [k, v] of [...inclUnder].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`${pct(v)}%  ${k}`);
if (hotN) {
  console.log(`\nhot's ticks by offset (top ${hotN}), % of busy; sizes ${[...hotSize].map(([k, v]) => `${k.slice(-60)} ${v}`).join('; ')}`);
  for (const [k, v] of [...hotOff].sort((a, b) => b[1] - a[1]).slice(0, hotN)) console.log(`${pct(v)}%  ${k.slice(-80)}`);
}
if (json) writeFileSync(json, JSON.stringify({ busy: busyAll, underInterpret: interpAll, byPc: Object.fromEntries([...byPc].sort((a, b) => b[1] - a[1])), inclusive: Object.fromEntries([...inclUnder].sort((a, b) => b[1] - a[1]).slice(0, 80)), hotOffsets: Object.fromEntries([...hotOff].sort((a, b) => b[1] - a[1])), hotSize: Object.fromEntries(hotSize) }, null, 1) + '\n');
