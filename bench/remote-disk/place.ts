// The prefetch's place in its list two ways, over boots' reads (REPORT.md "PERF loop 105"): the furthest list index the
// guest has read (loop 102's) against how many blocks of the list it has read (loop 105's), replayed from each run's
// base reads (`io.trace`: time, offset, length, ms) and the image's trace. Prints JSON: per run, the lag (furthest less
// the count, in blocks) at the median, p90 and most, and when each passes EAGER_AFTER.
//   node bench/remote-disk/place.ts <prefetch.json> <run.json>...
import { readFileSync } from 'node:fs';
import { EAGER_AFTER } from '../../web/blockcache.ts';

const [manifest, ...runs] = process.argv.slice(2);
if (!manifest || !runs.length) throw new Error('usage: node bench/remote-disk/place.ts <prefetch.json> <run.json>...');
const { prefetch } = JSON.parse(readFileSync(manifest, 'utf8')) as { prefetch: { block: number; blocks: number[] } };
const order = new Map(prefetch.blocks.map((b, i) => [b, i]));
const B = prefetch.block;
const out: Record<string, unknown> = {};
for (const file of runs) {
  const trace = (JSON.parse(readFileSync(file, 'utf8')) as { io: { trace: number[] } }).io.trace;
  const read = new Set<number>();
  let furthest = -1;
  let furthestAt: number | undefined, countAt: number | undefined;
  const lags: number[] = [];
  for (let i = 0; i < trace.length; i += 4) {
    const [t, off, len] = [trace[i], trace[i + 1], trace[i + 2]];
    for (let k = Math.floor(off / B); k <= Math.floor((off + len - 1) / B); k++) {
      const at = order.get(k);
      if (at === undefined) continue;
      read.add(at);
      furthest = Math.max(furthest, at);
      lags.push(furthest - (read.size - 1));
      if (furthestAt === undefined && furthest >= EAGER_AFTER) furthestAt = t;
      if (countAt === undefined && read.size - 1 >= EAGER_AFTER) countAt = t;
    }
  }
  const sorted = [...lags].sort((a, b) => a - b);
  out[file.replace(/^.*\//, '')] = {
    listRead: read.size,
    list: order.size,
    lag: { median: sorted[Math.floor(sorted.length / 2)], p90: sorted[Math.floor(sorted.length * 0.9)], max: sorted.at(-1) },
    eagerMs: { furthest: furthestAt, count: countAt },
  };
}
console.log(JSON.stringify(out, null, 1));
