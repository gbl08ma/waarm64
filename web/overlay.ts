// Copy-on-write overlay over a read-only disk (M4 step 5), in 4 KiB blocks. The
// browser keeps it on OPFS (web/devices.ts opens the files in the device
// worker, with synchronous access handles): `data` holds the written blocks in
// the order they were first written, `map` a u32 entry per disk block (0: not
// written; n: slot n - 1 of `data`; 0xffffffff: zeros, without a slot: a block
// the guest discarded or zeroed) in two levels: leaves of 1,024 entries (4 MiB of
// disk), made at the first write into their range and appended to the file, each
// its entries then its range (its top entry), so the map grows with what is
// written, not with the disk's size; the top table (range -> leaf) is rebuilt in
// memory at opening (`readMap`). A flat map (one entry per block, from before
// leaves) is read as it is and converted at the first change (`convert`). A block
// is written to its slot before its map entry, so a crash can leak a slot but never
// map a block to garbage. Slots that no block maps (a discarded block's, a leaked
// one) are found when the overlay is opened and taken by the next first writes;
// free slots at the end of `data` are cut off, and once half of it is free the rest
// is moved down (`compact`). `meta` holds the overlay's generation (docs/machines.md §3.3):
// bumped, durably, before the first change of each opening, so "the overlay is as it was at
// generation g" is a comparison of two integers. core/tests/common's `Overlay` is the native
// (in-memory) equivalent (without discard or a generation).
import { MsgError } from './msg.ts';
import type { Disk } from './qcow2.ts';

/** The part of `FileSystemSyncAccessHandle` the overlay uses. */
export type SyncFile = {
  read(buf: Uint8Array, o: { at: number }): number;
  write(buf: Uint8Array, o: { at: number }): number;
  getSize(): number;
  truncate(size: number): void;
  flush(): void;
};

const BLOCK = 4096;
/** A map entry: the block reads as zeros and has no slot. */
const ZERO = 0xffffffff;
/** The most blocks a compaction's batch moves (its copies flushed once): 4 MiB. */
const MOVES = 1024;
/** The fewest free slots worth compacting `data` for. */
const COMPACT_MIN = 64;
/** Map entries in a leaf: a leaf covers 4 MiB of disk (a range). */
const LEAF = 1024;
/** A leaf's record in the map file, in u32s: its entries, its range + 1 (its top entry), 0. */
const REC = LEAF + 2;
const REC_BYTES = REC * 4;
/** A two-level map file's header: `MAGIC`, `VERSION` (u32s), where its records start (u64). */
const HEAD = 16;
/** As a flat map's first entry, slot 0xfffffffd: a data file of 16 TiB, which no overlay has (`MAX_RESIZE`). */
const MAGIC = 0xfffffffe;
const VERSION = 2;
/** A flat map whose conversion was interrupted ends with `TRAILER`, 0 (u32s) and its length (u64). */
const TRAILER = 0xfffffffd;
/**
 * Whether the overlay flushes between its dependent writes (docs/devices.md "blk", "Crash and refusal"), so that its
 * order holds against an OS crash or a power loss, not only a closed tab: a block's data before a map entry that points
 * at it, a slot's old entry before its new data, the entries that moved off slots before the cut that drops them.
 * Without it, the OS may write the map back before the data. A flush per first write costs nothing bench/io's suite can
 * see (bench/io/REPORT.md "Ordered flushes"); `overlay`'s `ordered` overrides it (tests).
 */
export const ORDERED = true;

export type WritableDisk = Disk & {
  /**
   * Writes `bytes` at `off` (inside the disk); false on a failed write (short or refused: the storage). Throws when the
   * base can't be read for a block it covers in part (a remote image offline).
   */
  write(off: number, bytes: Uint8Array): Promise<boolean>;
  /**
   * The guest has no use for `len` bytes at `off` (inside the disk): the whole blocks among them
   * that the overlay holds read as zeros from now on and give their slots back (the base's bytes
   * must not come back: QEMU's qcow2 does the same over a backing file). Blocks the overlay
   * doesn't hold, and blocks only partly covered, are left as they are. False on a failed write.
   */
  discard(off: number, len: number): boolean;
  /** Makes `len` bytes at `off` read as zeros: whole blocks without a slot, the partly covered ones at the ends written. False on a failed write. */
  zero(off: number, len: number): Promise<boolean>;
  flush(): void;
  /**
   * The disk blocks (4 KiB) the overlay holds, ascending: what the disk has changed (the zeroed ones too). Walked as
   * they're taken (an overlay's: its leaves), so a disk with hundreds of GiB written holds no list of them; nothing may
   * change the disk meanwhile.
   */
  written(): Iterable<number>;
  /** The overlay's own copy of block `b` (one of `written()`), 4 KiB (zeros past the disk's end); undefined on a failed read. */
  block(b: number): Uint8Array | undefined;
  /**
   * The overlay's copies of blocks `list` (each one of `written()`), 4 KiB each in `list`'s order: those in consecutive
   * slots in one read (a snapshot's save; an OPFS call costs ~0.3 ms off the record). Undefined on a failed read or a
   * block the overlay doesn't hold. An overlay's; a ramdisk's are read with `block`.
   */
  blocks?(list: ArrayLike<number>): Uint8Array | undefined;
  /** Whether block `b` is one the overlay holds as zeros, without a slot. */
  zeroed(b: number): boolean;
  /**
   * Moves the blocks in the overlay's highest slots into its free ones and cuts its file's end off, however few are
   * free (a change does it only once half of them are: after a trim the page asked for, all that was freed goes back
   * to the browser's storage). False on a failed read or write. An overlay's; a ramdisk gives memory back by itself.
   */
  compact?(): boolean;
  /** The bytes the overlay's files take (its data and map). */
  bytes?(): number;
  /** The overlay's generation, and `epoch` (both: overlays with a `meta`; a ramdisk has neither). */
  generation?(): number;
  epoch?(): void;
  /**
   * An overlay's map as it is now, read-only (web/surface.ts counts it): the arrays at the time of the call (`recs` is
   * replaced as it grows), to be read before the next change.
   */
  leaves?(): Pick<MapLeaves, 'top' | 'recs' | 'n'>;
  /** A ramdisk's chunks (1 MiB) in memory, by index (web/surface.ts). */
  chunkKeys?(): Iterable<number>;
};

/** How many blocks a walk of `written()` yields. */
export function countOf(blocks: Iterable<number>) {
  let n = 0;
  for (const _ of blocks) n++;
  return n;
}

/** A disk's `written()` as a list (a snapshot's, sent across workers): 4 bytes a block, counted first. */
export function blockList(d: Pick<WritableDisk, 'written'>): Uint32Array {
  const all = d.written();
  if (Array.isArray(all)) return Uint32Array.from(all as number[]); // a ramdisk's, scanned once
  const out = new Uint32Array(countOf(d.written()));
  let k = 0;
  for (const b of d.written()) out[k++] = b;
  return out;
}

/**
 * The numbers of this origin's storage, as `navigator.storage.estimate()` gives them (the Home page's storage line
 * has them too): what it holds and what the browser gives it; undefined where the browser says nothing. Off the record,
 * and under a quota a test lowers, the browser refuses writes before `quota`: these are what it says, not the limit met.
 */
export async function storageNumbers(): Promise<{ used: number; quota: number } | undefined> {
  const est = await globalThis.navigator?.storage?.estimate?.().catch(() => undefined);
  return est?.quota ? { used: est.usage ?? 0, quota: est.quota } : undefined;
}

/** The cause of a write the browser's storage refused (docs/machines.md "Storage"): it's full, with its numbers where the browser gives them. */
export async function storageFullError(): Promise<MsgError> {
  const n = await storageNumbers();
  return n
    ? new MsgError('disks:overlay.storageFull.numbers', { used: n.used, quota: n.quota })
    : new MsgError('disks:overlay.storageFull');
}

/**
 * Writes that make room when the storage refuses one (docs/machines.md "Storage"): `w` is tried, and refused, tried once
 * more after `makeRoom` (the remote disks' kept blocks: `makeRoom` in web/diskcache.ts) made some; once it makes none,
 * a refusal stands. Whether it landed. A write the overlay refused is safe to try again (its map is as it was).
 */
export function withRoom(makeRoom?: () => Promise<boolean>) {
  let room = !!makeRoom;
  return async (w: () => boolean | Promise<boolean>) =>
    (await w()) || (room && (room = await makeRoom!().catch(() => false)) && (await w()));
}

/**
 * An overlay's `meta` file: its generation (u64 LE at 0), for a stored disk the overlay being merged into it
 * (`merging`: its id, or empty; 24 bytes at 8), the overlay's own size (`size`, u64 LE at 32: a grown overlay's,
 * docs/machines.md §4.5; 0 for none: the base's), the fill mark (`filling`, u64 LE at 40: 1 while a bulk fill of a
 * new or emptied store or overlay runs, docs/devices.md "Crash and refusal"; 0 or absent: none), and the fill's token
 * (`token`, 16 bytes of ASCII at 48, NULs after it: a restore's, written with its fill's mark and kept when the mark is
 * cleared; the first change of any later opening clears it, so it proves that nothing but that fill wrote the overlay
 * since: docs/machines.md §5.2 "Other machines"). A meta of 32 bytes, from before sizes, has no size; one of 40, from
 * before the mark, no mark; one of 48, from before tokens, no token.
 */
export type Meta = { generation: number; merging: string; size: number; filling?: boolean; token?: string };
const META_SIZE = 64;
/** The bytes a meta of `m` needs (`writeMeta`, `patchMeta`): 40 without a mark or a token, 48 with a mark, 64 with a token. */
const metaBytes = (m: Meta) => (m.token ? 64 : m.filling ? 48 : 40);
/** A meta file's bytes (`writeMeta`'s). */
export function encodeMeta(m: Meta) {
  const b = new Uint8Array(META_SIZE);
  const v = new DataView(b.buffer);
  v.setBigUint64(0, BigInt(m.generation), true);
  b.set(new TextEncoder().encode(m.merging).subarray(0, 24), 8);
  v.setBigUint64(32, BigInt(m.size), true);
  v.setBigUint64(40, m.filling ? 1n : 0n, true);
  if (m.token) b.set(new TextEncoder().encode(m.token).subarray(0, 16), 48);
  return b;
}

/**
 * The size a disk opened over `base` has: its own `size` where that is larger. Past `base`'s end it reads as zeros (an
 * overlay grown past its base, docs/machines.md §4.5); `base` itself where it isn't larger.
 */
export function grown(base: Disk, size: number): Disk {
  if (size <= base.size) return base;
  return {
    size,
    format: base.format,
    read: async (off, len) => {
      if (off < 0 || len < 0 || off + len > size) return undefined;
      if (off + len <= base.size) return base.read(off, len);
      const out = new Uint8Array(len);
      if (off < base.size) {
        const head = await base.read(off, base.size - off);
        if (!head) return undefined;
        out.set(head);
      }
      return out;
    },
  };
}

/**
 * `f` with a write the storage refuses as a short count, as the overlay checks for: Chromium's sync handles come back
 * short past the quota in some contexts and throw `QuotaExceededError` in others. A thrown write would leave the slots
 * it took neither mapped nor free, and a later compaction would move them as block 0's (tests/overlay.test.ts).
 */
export function shortOnFull(f: SyncFile): SyncFile {
  return {
    read: (buf, o) => f.read(buf, o),
    write: (buf, o) => {
      try {
        return f.write(buf, o);
      } catch (e) {
        if ((e as DOMException)?.name === 'QuotaExceededError') return 0;
        throw e;
      }
    },
    getSize: () => f.getSize(),
    truncate: (size) => f.truncate(size),
    flush: () => f.flush(),
  };
}

/** Reads a `meta` file (an empty one is generation 0, nothing merging, no size of its own). */
export function readMeta(f: SyncFile): Meta {
  const b = new Uint8Array(META_SIZE);
  const n = f.read(b, { at: 0 });
  if (n < 8) return { generation: 0, merging: '', size: 0 };
  const v = new DataView(b.buffer);
  const merging = new TextDecoder().decode(b.subarray(8, 8 + Math.min(24, Math.max(0, n - 8)))).replace(/\0+$/, '');
  const token = n >= 64 ? new TextDecoder().decode(b.subarray(48, 64)).replace(/\0+$/, '') : '';
  return {
    generation: Number(v.getBigUint64(0, true)),
    merging,
    size: n >= 40 ? Number(v.getBigUint64(32, true)) : 0,
    ...(n >= 48 && v.getBigUint64(40, true) === 1n ? { filling: true } : {}),
    ...(token ? { token } : {}),
  };
}

/**
 * Writes a `meta` file, durably (flushed). False on a failed write: short, or refused with `QuotaExceededError` (a raw
 * sync handle's, `shortOnFull`), so a caller's `withRoom` can make room and try again.
 */
export function writeMeta(f: SyncFile, m: Meta) {
  // Without a mark or a token to write or clear, a meta of 40 bytes stays 40 (no growth to refuse on a full storage);
  // one longer is written as long, so what it had past `m`'s bytes (a mark, a token) is cleared.
  const had = f.getSize();
  const b = encodeMeta(m).subarray(0, Math.max(metaBytes(m), had > 48 ? 64 : had > 40 ? 48 : 40));
  if (shortOnFull(f).write(b, { at: 0 }) !== b.length) return false;
  f.flush();
  return true;
}

/**
 * A bulk fill's end (docs/devices.md "Crash and refusal"): its store or overlay `files` flushed by the caller already,
 * the mark it was filled under (`filling`, written before its first block) cleared, durably. False on a failed write.
 */
export function endFill(meta: SyncFile) {
  const m = readMeta(meta);
  return writeMeta(meta, { ...m, filling: false });
}

/** A {@link SyncFile} that reads `bytes` (and writes nothing). */
const bytesFile = (bytes: Uint8Array): SyncFile => ({
  read: (buf, { at }) => {
    const n = Math.max(0, Math.min(buf.length, bytes.length - at));
    buf.set(bytes.subarray(at, at + n));
    return n;
  },
  write: () => 0,
  getSize: () => bytes.length,
  truncate() {},
  flush() {},
});

/**
 * A map read from its file, in either format, as its leaves: what the overlay and a stored disk's reader
 * (web/stored.ts `blockSource`) keep in memory.
 */
export type MapLeaves = {
  /** By range (`LEAF` blocks, 4 MiB of disk, up to the disk's end): its leaf's record + 1, or 0 (none: nothing there is written). */
  top: Uint32Array;
  /** The leaves' records, `REC` u32s each (as the map file has them: entries, range + 1, 0), `n` of them. */
  recs: Uint32Array;
  n: number;
  /** Where the records start in the map file; undefined: a flat map, `flat` bytes long, not converted yet. */
  at?: number;
  flat: number;
};

/** `recs` with room for `count` u32s (doubling). */
function room(recs: Uint32Array, used: number, count: number): Uint32Array {
  if (count <= recs.length) return recs;
  const g = new Uint32Array(Math.max(count, 2 * recs.length, 16 * REC));
  g.set(recs.subarray(0, used));
  return g;
}

/**
 * Reads map file `f` for a disk of `blocks` blocks. A two-level map (its header) is its records, read whole; a flat
 * one (from before leaves) becomes leaves in memory for the ranges where an entry isn't 0 (read 1 MiB at a time),
 * the file untouched: an opening that only reads (a stored disk under its machines' overlays) never converts it. A
 * flat map with an interrupted conversion's records after it (the trailer says the flat map's length) is that length.
 * Leaves for ranges past `blocks` (an opening at a smaller size) are kept, outside `top`.
 */
export function readMap(f: SyncFile, blocks: number): MapLeaves {
  const ranges = Math.ceil(blocks / LEAF);
  const top = new Uint32Array(ranges);
  const size = f.getSize();
  // Bytes the file holds, read whole: a read that comes back short refuses the opening. A map taken as empty would
  // read as the bare base and free every slot, and the next writes would land on other blocks' data.
  const whole = (buf: Uint8Array, at: number) => {
    if (f.read(buf, { at }) !== buf.length) throw new MsgError('disks:overlay.mapUnreadable');
  };
  const head = new DataView(new ArrayBuffer(HEAD));
  if (size >= HEAD) whole(new Uint8Array(head.buffer), 0);
  if (size >= HEAD && head.getUint32(0, true) === MAGIC && head.getUint32(4, true) === VERSION) {
    const at = Number(head.getBigUint64(8, true));
    const n = Math.max(0, Math.floor((size - at) / REC_BYTES)); // a record the file doesn't hold whole was never added
    const recs = new Uint32Array(n * REC);
    for (let k = 0; k < n; k += 256)
      whole(new Uint8Array(recs.buffer, k * REC_BYTES, Math.min(256, n - k) * REC_BYTES), at + k * REC_BYTES);
    // A range's leaf is its first record. A record without a range, or a later one of a range that has one (what a
    // conversion interrupted before its last cut leaves past the records: zeros, then the records' first copy), is
    // dead: zeros in memory, so no walk (free slots, compaction's owners, `written`) sees its entries.
    const past = new Set<number>(); // ranges past `blocks` (an opening at a smaller size) that have their leaf
    for (let k = 0; k < n; k++) {
      const r = recs[k * REC + LEAF] - 1;
      if (r >= 0 && r < ranges && !top[r]) top[r] = k + 1;
      else if (r >= ranges && !past.has(r)) past.add(r);
      else recs.fill(0, k * REC, (k + 1) * REC);
    }
    return { top, recs, n, at, flat: 0 };
  }
  let flat = size;
  if (size >= 2 * HEAD) {
    const t = new DataView(new ArrayBuffer(HEAD));
    whole(new Uint8Array(t.buffer), size - HEAD);
    const len = Number(t.getBigUint64(8, true));
    if (t.getUint32(0, true) === TRAILER && t.getUint32(4, true) === 0 && len + HEAD <= size) flat = len;
  }
  let recs: Uint32Array = new Uint32Array(0);
  let n = 0;
  const chunk = new Uint32Array(256 * LEAF);
  for (let e = 0; e * 4 < flat; e += chunk.length) {
    chunk.fill(0);
    whole(new Uint8Array(chunk.buffer, 0, Math.min(chunk.length * 4, flat - e * 4)), e * 4);
    for (let i = 0; i < chunk.length; i += LEAF) {
      const leaf = chunk.subarray(i, i + LEAF);
      if (leaf.every((x) => x === 0)) continue;
      const r = (e + i) / LEAF;
      recs = room(recs, n * REC, (n + 1) * REC);
      recs.set(leaf, n * REC);
      recs[n * REC + LEAF] = r + 1;
      if (r < ranges) top[r] = n + 1;
      n++;
    }
  }
  return { top, recs, n, flat };
}

/**
 * The blocks map `m` has entries for, ascending, walked as they're taken: each range's leaf in turn, up to `blocks`
 * (`slotted`: only blocks with a slot, not those that read as zeros without one).
 */
export function* mapBlocks(m: Pick<MapLeaves, 'top' | 'recs' | 'n'>, blocks: number, slotted = false) {
  for (let r = 0; r < m.top.length; r++) {
    if (!m.top[r]) continue;
    const q = (m.top[r] - 1) * REC;
    for (let i = 0; i < LEAF && r * LEAF + i < blocks; i++) {
      const e = m.recs[q + i];
      if (e && !(slotted && e === ZERO)) yield r * LEAF + i;
    }
  }
}

/** Block `b`'s map entry in `m` (0: not written; n: slot n - 1; `ZERO`). */
export const mapEntry = (m: MapLeaves, b: number) => {
  const t = m.top[Math.floor(b / LEAF)];
  return t ? m.recs[(t - 1) * REC + (b % LEAF)] : 0;
};

/**
 * The overlay over `base` in `data` and `mapFile`. With `meta`, its generation is bumped before the first change
 * (a write, a discard or a zeroing) this opening makes; `generation()` says it. `epoch()` makes the next change bump it
 * again: a snapshot pins the generation it saw, so a change after it must move it (web/snapshot.ts). Its size is the
 * largest of `base`'s, its meta's own (a grown overlay's, docs/machines.md §4.5) and `size` (the guest's, as the page
 * gave it): past `base`'s end it reads as zeros until written, and its map grows as blocks there are. A flat map
 * (from before leaves) is converted at the first change (`convert`); until then it is read as it is.
 */
export function overlay(
  base: Disk,
  data: SyncFile,
  mapFile: SyncFile,
  meta?: SyncFile,
  size = 0,
  opts: { ordered?: boolean } = {},
): WritableDisk & { generation(): number; epoch(): void } {
  [data, mapFile, meta] = [shortOnFull(data), shortOnFull(mapFile), meta && shortOnFull(meta)];
  const ordered = opts.ordered ?? ORDERED;
  base = grown(base, Math.max(size, meta ? readMeta(meta).size : 0));
  const blocks = Math.ceil(base.size / BLOCK);
  const loaded = readMap(mapFile, blocks);
  const { top } = loaded;
  let { recs, n, at } = loaded;
  let slots = Math.floor(data.getSize() / BLOCK);
  const blockLen = (b: number) => Math.min(BLOCK, base.size - b * BLOCK);
  /** Block `b`'s map entry (0: not written; n: slot n - 1; `ZERO`). */
  const ent = (b: number) => {
    const t = top[Math.floor(b / LEAF)];
    return t ? recs[(t - 1) * REC + (b % LEAF)] : 0;
  };

  /**
   * Writes the leaves' entries recs[p, p + count) to the map file (`recs` has them already; they're inside one leaf
   * the file holds, so the write needs no room); `old` is what they were. A write refused all the same may have landed
   * in part, a torn entry too: `old` is written back and `recs` takes it again, so the file and memory still agree.
   * False then.
   */
  const putMap = (p: number, count: number, old: Uint32Array) => {
    const off = at! + p * 4;
    if (mapFile.write(new Uint8Array(recs.buffer, p * 4, count * 4), { at: off }) === count * 4) return true;
    recs.set(old, p);
    mapFile.write(new Uint8Array(old.buffer, old.byteOffset, old.byteLength), { at: off });
    return false;
  };
  /**
   * New leaves for ranges `rs` (ascending or not), entries `fill(k)` of the k-th, appended to the map file in one write.
   * A record is its entries, then its top entry (range + 1) after them, so a write that lands in part holds no
   * leaf whole: the opening counts only whole records. A leaf's entries map only blocks whose slots are written
   * already, or `ZERO`. Refused: the file is cut back to where it ended, and there are no new leaves.
   */
  const addLeaves = (rs: number[], fill: (k: number, entries: Uint32Array) => void) => {
    const end = at! + n * REC_BYTES;
    recs = room(recs, n * REC, (n + rs.length) * REC);
    const p = n * REC;
    rs.forEach((r, k) => {
      const q = p + k * REC;
      recs.fill(0, q, q + REC);
      fill(k, recs.subarray(q, q + LEAF));
      recs[q + LEAF] = r + 1;
    });
    if (
      mapFile.write(new Uint8Array(recs.buffer, p * 4, rs.length * REC_BYTES), { at: end }) !==
      rs.length * REC_BYTES
    ) {
      recs.fill(0, p, p + rs.length * REC);
      mapFile.truncate(end);
      return false;
    }
    rs.forEach((r) => {
      top[r] = ++n;
    });
    return true;
  };
  /**
   * Sets the map entries of blocks [b, e) (one leaf's) to `value(k, old)` (block b + k's), in memory and in the
   * file: an existing leaf's are written over (`putMap`; nothing when none changes), a range without a leaf gets
   * one (`addLeaves`; none when every entry stays 0). False when the storage refused it: memory and file as they were.
   */
  const setMap = (b: number, e: number, value: (k: number, old: number) => number) => {
    const r = Math.floor(b / LEAF);
    const i = b % LEAF;
    if (!top[r]) {
      const want = Uint32Array.from({ length: e - b }, (_, k) => value(k, 0));
      return want.every((x) => x === 0) || addLeaves([r], (_, entries) => entries.set(want, i));
    }
    const p = (top[r] - 1) * REC + i;
    const old = recs.slice(p, p + e - b);
    let changed = false;
    for (let k = 0; k < e - b; k++) {
      recs[p + k] = value(k, old[k]);
      changed ||= recs[p + k] !== old[k];
    }
    return !changed || putMap(p, e - b, old);
  };
  /** `setMap` for a write: blocks [b, e) (one leaf's) in consecutive slots, the first `slot1 - 1`. */
  const setRun = (b: number, e: number, slot1: number) => {
    const r = Math.floor(b / LEAF);
    const i = b % LEAF;
    if (!top[r])
      return addLeaves([r], (_, entries) => {
        for (let k = 0; k < e - b; k++) entries[i + k] = slot1 + k;
      });
    const p = (top[r] - 1) * REC + i;
    const old = recs.slice(p, p + e - b);
    for (let k = 0; k < e - b; k++) recs[p + k] = slot1 + k;
    return putMap(p, e - b, old);
  };
  /** Writes the map file's header (its records at `to`); refused, the 16 bytes that were there are put back. */
  const writeHead = (to: number) => {
    const h = new DataView(new ArrayBuffer(HEAD));
    h.setUint32(0, MAGIC, true);
    h.setUint32(4, VERSION, true);
    h.setBigUint64(8, BigInt(to), true);
    const old = new Uint8Array(HEAD);
    mapFile.read(old, { at: 0 });
    if (mapFile.write(new Uint8Array(h.buffer), { at: 0 }) === HEAD) return true;
    mapFile.write(old, { at: 0 });
    return false;
  };
  /**
   * Before the first change: a flat map (from before leaves) becomes a two-level one, in its own file. A new map is
   * its header alone. Otherwise: a trailer goes after where the records will end (from then on, and until the
   * header, the file reads as the flat map of its old length: `readMap`), the records into the room before it, and
   * the header over the flat map's first entries is the switch (inside the file: it needs no room). Then, where the
   * records fit in the flat map's room, they're copied down and the header moved to them, and the file is cut after
   * them. Refused: the file is the flat map again (cut back), and the change that asked fails.
   */
  let trimmed = false;
  const convert = () => {
    if (at !== undefined) {
      // Once: dead records at the file's end (`readMap`: an interrupted conversion's) and a torn one are cut off before
      // a leaf is appended after them. Dead in memory, they're dead at every reading, so the cut needs no order.
      if (!trimmed) {
        trimmed = true;
        let k = n;
        while (k > 0 && !recs[(k - 1) * REC + LEAF]) k--;
        if (k < n || mapFile.getSize() > at + n * REC_BYTES) {
          mapFile.truncate(at + k * REC_BYTES);
          n = k;
        }
      }
      return true;
    }
    trimmed = true;
    const flat = loaded.flat;
    const undo = () => {
      mapFile.truncate(flat);
      return false;
    };
    if (mapFile.getSize() > flat) mapFile.truncate(flat); // what an interrupted conversion left
    if (n === 0) {
      // Nothing written (an empty file, or entries all 0): the header alone.
      mapFile.truncate(0);
      if (!writeHead(HEAD)) {
        mapFile.truncate(0);
        return false;
      }
      mapFile.flush();
      at = HEAD;
      return true;
    }
    // Where the records go first: after the flat map, a whole number of records past the header (so their copy-down
    // to 16 leaves them where records are read from there: below).
    const from = HEAD + Math.ceil(Math.max(0, flat - HEAD) / REC_BYTES) * REC_BYTES;
    const end = from + n * REC_BYTES;
    const t = new DataView(new ArrayBuffer(HEAD));
    t.setUint32(0, TRAILER, true);
    t.setBigUint64(8, BigInt(flat), true);
    if (mapFile.write(new Uint8Array(t.buffer), { at: end }) !== HEAD) return undo();
    const CHUNK = 256 * REC;
    for (let p = 0; p < n * REC; p += CHUNK) {
      const len = Math.min(CHUNK, n * REC - p) * 4;
      if (mapFile.write(new Uint8Array(recs.buffer, p * 4, len), { at: from + p * 4 }) !== len) return undo();
    }
    mapFile.flush();
    if (!writeHead(from)) return undo();
    mapFile.flush();
    at = from;
    mapFile.truncate(end);
    // The copy-down. Until the last cut, a reading from 16 sees the records, then the room after them, then the records'
    // first copy (from `from`, a whole number of records on): the room is zeroed before the switch, so it reads as dead
    // records, and so does the first copy (each a range's second record: `readMap`).
    const zeroRoom = () => {
      const zeros = new Uint8Array(Math.min(1 << 20, from - HEAD - n * REC_BYTES));
      for (let p = HEAD + n * REC_BYTES; p < from; p += zeros.length) {
        const len = Math.min(zeros.length, from - p);
        if (mapFile.write(zeros.subarray(0, len), { at: p }) !== len) return false;
      }
      return true;
    };
    if (
      from > HEAD &&
      n * REC_BYTES <= from - HEAD &&
      mapFile.write(new Uint8Array(recs.buffer, 0, n * REC_BYTES), { at: HEAD }) === n * REC_BYTES &&
      zeroRoom()
    ) {
      mapFile.flush();
      if (writeHead(HEAD)) {
        mapFile.flush();
        at = HEAD;
        mapFile.truncate(HEAD + n * REC_BYTES);
      }
    }
    return true;
  };

  // The slots no block maps. `free` may also hold slots that were cut off or taken since: `isFree` decides.
  const isFree = new Set<number>();
  const free: number[] = [];
  const release = (slot: number) => {
    isFree.add(slot);
    free.push(slot);
  };
  /** Whether a slot was freed by a map change the map file may not hold durably yet (`ordered`: `settle` first). */
  let unsettled = false;
  const settle = () => {
    if (!unsettled) return;
    mapFile.flush();
    unsettled = false;
  };
  /** A free slot (the lowest of those freed last), or a new one at the end; `reused` says which. */
  const take = () => {
    for (let s = free.pop(); s !== undefined; s = free.pop()) if (isFree.delete(s)) return { slot: s, reused: true };
    return { slot: slots++, reused: false };
  };
  /** Cuts the free slots off the end of `data` (`ordered`: once the map entries that left them are durable). */
  const shrink = () => {
    const was = slots;
    while (slots > 0 && isFree.delete(slots - 1)) slots--;
    if (slots < was || data.getSize() > slots * BLOCK) {
      if (ordered) settle();
      data.truncate(slots * BLOCK);
    }
  };
  /**
   * Once half of `data` is free slots, the blocks in its highest slots move into the free ones
   * below them and the end is cut off: what the guest trimmed goes back to the browser's storage
   * (the moves are at most as many as the slots freed since the last time); with `force`, however
   * few are free. Blocks are copied (`MOVES` at a time, a contiguous run in one read and one write) before their map entries point to the copies
   * (`ordered`: the holes' old entries durable before, the copies durable after). False on a failed
   * read or write: the moves made stay, the slots they freed free.
   */
  const compact = (force = false) => {
    shrink();
    if (!force && (isFree.size < COMPACT_MIN || isFree.size * 2 < slots)) return true;
    if (!isFree.size) return true;
    if (!convert()) return false;
    // Each slot's entry, as its place in `recs` + 1: the leaves' entries, every leaf's.
    const owner = new Uint32Array(slots);
    for (let q = 0; q < n * REC; q += REC) {
      for (let i = q; i < q + LEAF; i++)
        if (recs[i] && recs[i] !== ZERO && recs[i] <= slots) owner[recs[i] - 1] = i + 1;
    }
    if (ordered) settle();
    const holes = [...isFree].sort((x, y) => x - y);
    let hi = slots - 1;
    let ok = true;
    let buf = new Uint8Array(0);
    for (let h = 0; ok && h < holes.length;) {
      // A batch of moves, from the highest slots a block has into the lowest free ones, as runs: sources and holes
      // each contiguous, paired in ascending order (every hole is below every source), one read and one write a run.
      // Each storage call costs ~0.2 ms in Chromium's OPFS whatever its size: a block at a time, 1 GiB's full
      // compaction took 52 s (bench/io/compact.ts, #263).
      const runs: { from: number; to: number; n: number }[] = [];
      for (let count = 0; h < holes.length && count < MOVES; h++, count++) {
        const hole = holes[h];
        while (hi > hole && isFree.has(hi)) hi--;
        if (hi <= hole) {
          h = holes.length;
          break;
        }
        if (!owner[hi]) {
          ok = false;
          break;
        } // a slot neither free nor a block's: none is
        const last = runs.at(-1);
        if (last?.from === hi + 1 && last.to + last.n === hole) {
          last.from = hi;
          last.n++;
        } else runs.push({ from: hi, to: hole, n: 1 });
        hi--;
      }
      let copied = 0;
      for (const r of runs) {
        const len = r.n * BLOCK;
        if (buf.length < len) buf = new Uint8Array(len);
        const b = buf.subarray(0, len);
        if (data.read(b, { at: r.from * BLOCK }) !== len || data.write(b, { at: r.to * BLOCK }) !== len) break;
        copied++;
      }
      if (copied < runs.length) ok = false;
      if (ordered && copied) data.flush();
      // The copies' map entries, by their place in `recs`: a run of adjacent ones in one write (a record's top entry
      // sits between two leaves' entries, so a run stays in one leaf).
      const moves: { from: number; to: number; p: number }[] = [];
      for (const r of runs.slice(0, copied))
        for (let j = 0; j < r.n; j++) moves.push({ from: r.from + j, to: r.to + j, p: owner[r.from + j] - 1 });
      moves.sort((x, y) => x.p - y.p);
      for (let k = 0; k < moves.length;) {
        let e = k + 1;
        while (e < moves.length && moves[e].p === moves[e - 1].p + 1) e++;
        const p = moves[k].p;
        const old = recs.slice(p, p + (e - k));
        for (let j = k; j < e; j++) recs[moves[j].p] = moves[j].to + 1;
        if (!putMap(p, e - k, old)) {
          ok = false;
          break;
        }
        for (let j = k; j < e; j++) {
          isFree.delete(moves[j].to);
          isFree.add(moves[j].from);
        }
        unsettled = true;
        k = e;
      }
    }
    // Failed or not: the end cut off, and every free slot (the moved blocks' old ones too) in `free` for `take`.
    shrink();
    free.length = 0;
    for (const s of isFree) free.push(s);
    return ok;
  };
  {
    const used = new Uint8Array(slots);
    for (let q = 0; q < n * REC; q += REC) {
      for (let i = q; i < q + LEAF; i++) if (recs[i] && recs[i] !== ZERO && recs[i] <= slots) used[recs[i] - 1] = 1;
    }
    for (let s = slots - 1; s >= 0; s--) if (!used[s]) release(s); // the lowest are taken first
  }

  const held = (b: number) => {
    const e = ent(b);
    return e !== 0 && e !== ZERO;
  };

  let gen = meta ? readMeta(meta) : { generation: 0, merging: '', size: 0 };
  let bumped = false;
  /**
   * Before the first change: the map converted (`convert`), and the generation moves on, on disk, so a snapshot pinning
   * the old one knows; a restore's fill token cleared with it (this opening's changes aren't the fill's).
   */
  const bump = () => {
    if (!convert()) return false;
    if (bumped || !meta) return true;
    const { token: _, ...was } = readMeta(meta);
    const next = { ...was, generation: gen.generation + 1 };
    if (!writeMeta(meta, next)) return false;
    gen = next;
    return (bumped = true);
  };

  const read = async (off: number, len: number) => {
    if (off < 0 || off + len > base.size) return undefined;
    let out: Uint8Array | undefined; // made at the first part the base's read isn't the whole of
    const stop = off + len;
    for (let pos = off; pos < stop;) {
      const b = Math.floor(pos / BLOCK);
      let end = Math.min((b + 1) * BLOCK, stop);
      const e = ent(b);
      if (e === ZERO) {
        // `out` is zeros there already.
      } else if (e) {
        // Blocks in consecutive slots are one read (an OPFS call costs the same whatever its size).
        for (let c = b, x = e; end < stop && held(c + 1) && ent(c + 1) === x + 1; c++, x++)
          end = Math.min(end + BLOCK, stop);
        out ??= new Uint8Array(len);
        if (data.read(out.subarray(pos - off, end - off), { at: (e - 1) * BLOCK + (pos - b * BLOCK) }) !== end - pos)
          return undefined;
      } else {
        // Runs of blocks that aren't in the overlay go to the base in one read: the whole request's, its bytes as they are.
        while (end < stop && !ent(end / BLOCK)) end = Math.min(end + BLOCK, stop);
        if (pos === off && end === stop) return base.read(off, len);
        const bytes = await base.read(pos, end - pos);
        if (!bytes) return undefined;
        (out ??= new Uint8Array(len)).set(bytes, pos - off);
      }
      pos = end;
    }
    return out ?? new Uint8Array(len);
  };

  /**
   * Writes in as few OPFS calls as it can (each costs ~0.3 ms whatever its size): blocks the overlay holds in
   * consecutive slots are one write, and whole blocks it doesn't hold get consecutive slots where `take` has
   * them and are written from `bytes` as they are, their map entries in one write after their data (one per leaf
   * the run crosses; a range's first is its leaf's making). Only the (at most two) blocks a write covers in part are
   * read-modify-write.
   */
  const write = async (off: number, bytes: Uint8Array) => {
    if (off < 0 || off + bytes.length > base.size) return false;
    if (bytes.length === 0) return true;
    if (!bump()) return false;
    const stop = off + bytes.length;
    const last = Math.floor((stop - 1) / BLOCK);
    const full = (b: number) => off <= b * BLOCK && stop >= (b + 1) * BLOCK; // all BLOCK bytes of block b are in the request
    for (let b = Math.floor(off / BLOCK); b <= last;) {
      const pos = Math.max(off, b * BLOCK);
      if (held(b)) {
        let c = b;
        while (c < last && held(c + 1) && ent(c + 1) === ent(c) + 1) c++;
        const end = Math.min(stop, (c + 1) * BLOCK);
        if (
          data.write(bytes.subarray(pos - off, end - off), { at: (ent(b) - 1) * BLOCK + (pos - b * BLOCK) }) !==
          end - pos
        )
          return false;
        b = c + 1;
      } else if (!full(b)) {
        // First write to a block it covers in part: its slot starts as the base's contents (or as the zeros it was).
        const block = new Uint8Array(BLOCK);
        if (!ent(b)) {
          const old = await base.read(b * BLOCK, blockLen(b));
          // A failed read, not a refused write (a remote base offline): thrown, so no one takes it for the storage full.
          if (!old) throw new Error(`the base's block ${b} unreadable`);
          block.set(old);
        }
        const end = Math.min(stop, (b + 1) * BLOCK);
        block.set(bytes.subarray(pos - off, end - off), pos - b * BLOCK);
        const { slot, reused } = take();
        if (ordered && reused) settle();
        if (data.write(block, { at: slot * BLOCK }) !== BLOCK) {
          release(slot);
          shrink();
          return false;
        }
        if (ordered) data.flush();
        if (!setRun(b, b + 1, slot + 1)) {
          release(slot);
          shrink();
          return false;
        }
        b++;
      } else {
        // A run of whole blocks the overlay doesn't hold: their data (a write per run of consecutive slots), then
        // their map entries.
        let c = b;
        while (c < last && !held(c + 1) && full(c + 1)) c++;
        const taken: number[] = [];
        let reused = false;
        for (let k = b; k <= c; k++) {
          const t = take();
          taken.push(t.slot);
          reused ||= t.reused;
        }
        if (ordered && reused) settle();
        const groups: [number, number][] = [];
        for (let i = 0; i < taken.length;) {
          let j = i;
          while (j + 1 < taken.length && taken[j + 1] === taken[j] + 1) j++;
          const [from, to] = [(b + i) * BLOCK - off, (b + j + 1) * BLOCK - off];
          if (data.write(bytes.subarray(from, to), { at: taken[i] * BLOCK }) !== to - from) {
            for (const s of taken) release(s);
            shrink();
            return false;
          }
          groups.push([i, j]);
          i = j + 1;
        }
        if (ordered) data.flush();
        // Their map entries (consecutive slots), a leaf at a time.
        for (const [i, j] of groups) {
          for (let s = i; s <= j;) {
            const e = Math.min(j + 1, (Math.floor((b + s) / LEAF) + 1) * LEAF - b);
            if (!setRun(b + s, b + e, taken[s] + 1)) {
              for (const x of taken.slice(s)) release(x);
              shrink();
              return false;
            }
            s = e;
          }
        }
        b = c + 1;
      }
    }
    return true;
  };

  /** The whole blocks of [off, off + len) (the disk's last block is whole when the range ends with the disk). */
  const whole = (off: number, len: number) => [
    Math.ceil(off / BLOCK),
    off + len === base.size ? blocks : Math.floor((off + len) / BLOCK),
  ];
  /**
   * Blocks [first, end) become zeros without slots (`heldOnly`: only those the overlay holds), a leaf at a time, each
   * leaf's entries to its file before its slots are free; whole ranges without a leaf get theirs in one write (up to
   * 256: 1 MiB). Refused, what landed before stays (its slots free) and the rest is as it was.
   */
  const unmap = (first: number, end: number, heldOnly: boolean) => {
    for (let s = first; s < end;) {
      const r = Math.floor(s / LEAF);
      const e = Math.min(end, (r + 1) * LEAF);
      if (!top[r] && heldOnly) {
        s = e;
        continue;
      }
      if (!top[r] && s === r * LEAF && e === (r + 1) * LEAF) {
        const rs = [r];
        while (rs.length < 256 && (r + rs.length + 1) * LEAF <= end && !top[r + rs.length]) rs.push(r + rs.length);
        if (!addLeaves(rs, (_, entries) => entries.fill(ZERO))) return false;
        s = (r + rs.length) * LEAF;
        continue;
      }
      const back: number[] = [];
      const ok = setMap(s, e, (_, old) => {
        if (heldOnly && !old) return 0;
        if (old && old !== ZERO) back.push(old - 1);
        return ZERO;
      });
      if (!ok) return false; // the blocks keep their slots
      for (const x of back) release(x);
      if (back.length) unsettled = true;
      s = e;
    }
    return compact();
  };
  const inside = (off: number, len: number) => off >= 0 && len >= 0 && off + len <= base.size;
  const discard = (off: number, len: number) => {
    if (!inside(off, len) || !bump()) return false;
    const [first, end] = whole(off, len);
    return unmap(first, end, true);
  };
  const zero = async (off: number, len: number) => {
    if (!inside(off, len) || !bump()) return false;
    const [first, end] = whole(off, len);
    if (end <= first) return write(off, new Uint8Array(len));
    const tail = off + len - end * BLOCK; // none when the range ends with the disk
    return (
      (await write(off, new Uint8Array(first * BLOCK - off))) &&
      unmap(first, end, false) &&
      (tail <= 0 || (await write(end * BLOCK, new Uint8Array(tail))))
    );
  };

  /** The blocks written, ascending, as they're walked: the leaves' entries, the leaves in their ranges' order. */
  const written = () => mapBlocks({ top, recs, n }, blocks);

  const block = (b: number) => {
    const e = ent(b);
    if (!e) return undefined;
    const out = new Uint8Array(BLOCK);
    if (e === ZERO) return out;
    return data.read(out, { at: (e - 1) * BLOCK }) === BLOCK ? out : undefined;
  };

  const blocksOf = (list: ArrayLike<number>) => {
    const out = new Uint8Array(list.length * BLOCK);
    for (let k = 0; k < list.length;) {
      const e = ent(list[k]);
      if (!e) return undefined;
      if (e === ZERO) {
        k++;
        continue;
      } // `out` is zeros there already
      let j = k + 1;
      while (j < list.length && ent(list[j]) === e + (j - k)) j++;
      if (data.read(out.subarray(k * BLOCK, j * BLOCK), { at: (e - 1) * BLOCK }) !== (j - k) * BLOCK) return undefined;
      k = j;
    }
    return out;
  };

  return {
    size: base.size,
    format: base.format,
    read,
    write,
    discard,
    zero,
    written,
    block,
    blocks: blocksOf,
    zeroed: (b) => ent(b) === ZERO,
    compact: () => compact(true),
    bytes: () => data.getSize() + mapFile.getSize(),
    flush: () => {
      data.flush();
      mapFile.flush();
      unsettled = false;
    },
    generation: () => gen.generation,
    epoch: () => {
      bumped = false;
    },
    leaves: () => ({ top, recs, n }),
  };
}

/**
 * An overlay's OPFS files, open: sync access handles (so the backend stays
 * synchronous), which lock the files, under the overlay's Web Lock. `close`
 * closes the handles, then releases the lock.
 */
export type OverlayFiles = { data: SyncFile; map: SyncFile; meta: SyncFile; close(): void };

/** A {@link SyncFile} in memory (its capacity doubles as it grows). */
export function memFile(): SyncFile & { bytes: () => Uint8Array } {
  let b = new Uint8Array(0);
  let size = 0;
  return {
    read: (buf, { at }) => {
      const n = Math.max(0, Math.min(buf.length, size - at));
      buf.set(b.subarray(at, at + n));
      return n;
    },
    write: (buf, { at }) => {
      if (at + buf.length > b.length) {
        const g = new Uint8Array(Math.max(at + buf.length, 2 * b.length));
        g.set(b);
        b = g;
      }
      b.set(buf, at);
      size = Math.max(size, at + buf.length);
      return buf.length;
    },
    getSize: () => size,
    truncate: (n) => {
      if (n > b.length) {
        const g = new Uint8Array(n);
        g.set(b);
        b = g;
      } else b.fill(0, n, size);
      size = n;
    },
    flush: () => {},
    bytes: () => b.subarray(0, size),
  };
}

let opfs: Promise<boolean> | undefined;
/**
 * Whether this context has OPFS: not in Node, and not in Firefox's private windows, where `getDirectory` throws a
 * SecurityError. Without it, overlays, firmware variables and suspended machines live in this context's memory (as in
 * Node), and the page's store in the page's (`Store.open`): a machine runs, and nothing outlives the tab.
 */
export function hasOpfs(): Promise<boolean> {
  return (opfs ??=
    typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function'
      ? Promise.resolve(false)
      : navigator.storage.getDirectory().then(
          () => true,
          () => false,
        ));
}

/**
 * The OPFS directory at `path` (`/`-separated: `overlays/<id>`, or a single name), made with its
 * parents when `create`; a missing one throws NotFoundError.
 */
export async function opfsDir(path: string, create = false): Promise<FileSystemDirectoryHandle> {
  let d = await navigator.storage.getDirectory();
  for (const p of path.split('/').filter(Boolean)) d = await d.getDirectoryHandle(p, { create });
  return d;
}

/** Node has no OPFS: there an overlay lives in memory for the process's life (tests), by name. */
const inMemory = new Map<string, { data: SyncFile; map: SyncFile; meta: SyncFile; base: string }>();

type LockMode = 'exclusive' | 'shared';

/** The Web Lock whoever opens overlay (or stored disk) `name`'s files holds (`lockOverlay`). */
/** The OPFS file at `path` (its directory's, which must exist). */
export async function opfsFile(path: string) {
  const parts = path.split('/');
  const name = parts.pop() ?? '';
  return (await opfsDir(parts.join('/'))).getFileHandle(name);
}

export const overlayLock = (name: string) => `waarm64-overlay:${name}`;

/** How long an opener waits for the overlay's previous holder (another machine, closing or in another tab). */
export const OVERLAY_WAIT_MS = 10_000;

/**
 * The lock a disk surface job holds (shared) for as long as it holds files' locks (web/app/surface-job.ts, in a worker
 * of its own): a client that holds it only reads a map, for moments, and is no machine. `locksInUse` leaves its holds
 * out; a machine's device worker never takes it, so none of a machine's is.
 */
export const SURFACE_READER_LOCK = 'waarm64-surface-reader';

/**
 * The lock a merge into stored disk `disk` (`disks/<id>`) holds from its first check to its end (web/app/merge.ts
 * `mergeIntoDisk`): the disk surface's jobs wait for it rather than read the disk half merged.
 */
export const mergeLock = (disk: string) => `waarm64-merge:${disk}`;

/**
 * The Web Locks held or asked for now in every tab and worker, by name (none where there are no Web Locks), but those
 * of the clients that hold `SURFACE_READER_LOCK`: what tells whether a machine (or a disk job) has a disk's files open.
 * A lock whose client isn't named counts.
 */
export async function locksInUse(): Promise<Set<string>> {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a probe: no Web Locks in some contexts
  if (typeof navigator === 'undefined' || !navigator.locks) return new Set();
  const q = await navigator.locks.query();
  const held = q.held ?? [];
  const readers = new Set(held.flatMap((l) => (l.name === SURFACE_READER_LOCK && l.clientId ? [l.clientId] : [])));
  return new Set(
    [...held, ...(q.pending ?? [])].flatMap((l) =>
      l.name && l.name !== SURFACE_READER_LOCK && !(l.clientId && readers.has(l.clientId)) ? [l.name] : [],
    ),
  );
}

/**
 * Takes the Web Lock `waarm64-overlay:<name>` (exclusive, per origin: every tab
 * and worker), which whoever opens the overlay's files holds until they're
 * closed; resolves to its release. A context that ends (a terminated worker, a
 * closed tab) drops its locks with its files. Waits up to `ms` for the
 * previous holder, then rejects with "overlay <name> is in use" (a developer's words: its `problem` is
 * `'overlay-in-use'`, for the page to say it).
 */
export async function lockOverlay(
  name: string,
  ms = OVERLAY_WAIT_MS,
  mode: LockMode = 'exclusive',
): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await new Promise<void>((granted, reject) => {
      navigator.locks
        .request(overlayLock(name), { mode, signal: AbortSignal.timeout(ms) }, () => {
          granted();
          return held;
        })
        .catch(reject);
    });
  } catch (e) {
    if ((e as DOMException).name !== 'TimeoutError') throw e;
    throw Object.assign(new Error(`overlay ${name} is in use: another machine held it for ${ms / 1000} s`), {
      problem: 'overlay-in-use',
    });
  }
  return release;
}

/**
 * Opens (or creates) the overlay directory `name` for the image identified by `want`,
 * once its previous holder has closed it (`lockOverlay`: the hand-over between
 * machines, docs/frontend.md "Overlay hand-over"). Its `base` file records the
 * image's identity `want` (`diskIdentity` in web/devices.ts: a URL's path and the size, or a chosen file's name, size and modification time): an overlay only makes sense over the bytes it was
 * written against, so a mismatch is an error (`want` undefined: not checked, as a merge does). `readOnly`: an
 * existing directory, opened with read-only handles under a shared lock (several readers: a stored disk under
 * its machines' overlays, docs/machines.md §4.4; a writer waits for them all). `fresh`: the overlay is emptied first
 * under the same lock, for a bulk fill (no other opener can come between): its meta written first, durably, its
 * generation one past what it was, its own size `size`, marked as filling and with the fill's `token` (a restore's), so
 * a fill cut off at any point after is read as empty and never at a generation it had before (a snapshot's pin);
 * then everything else of it deleted (its files, firmware variables and suspended machine, as `removeOverlay` does).
 * The meta's write goes through `lands` (`withRoom`: the storage full, room made and tried once more); refused, nothing
 * was touched. A failure after it carries `marked: true` (the overlay reads as empty). An overlay a fill was cut off in (its meta's `filling` mark, found under
 * the lock: no fill runs now) is never read as written: a writer's opening empties it in place, its generation moved
 * on (so no snapshot's pin or fork record matches it again), and a reader's sees it empty (docs/devices.md "Crash and
 * refusal"). `held`: the caller took the lock already (`lockOverlay`, the mode this opening's): its release, which the
 * opening's close calls, as it does on a failure (a restore takes all its disks' before it empties any). Dedicated
 * workers only (sync access handles).
 */
// ponytail: the image is identified by path (or file name) and size, not content; add a hash if images get replaced in place
// (https://github.com/gbl08ma/waarm64/issues/32).
export async function openOverlay(
  name: string,
  want: string | undefined,
  waitMs = OVERLAY_WAIT_MS,
  opts: { readOnly?: boolean; fresh?: Fill; held?: () => void } = {},
): Promise<OverlayFiles> {
  const release = opts.held ?? (await lockOverlay(name, waitMs, opts.readOnly ? 'shared' : 'exclusive'));
  const handles: FileSystemSyncAccessHandle[] = [];
  const done = () => {
    for (const h of handles) h.close();
    release();
  };
  let marked = false;
  try {
    if (opts.fresh && !opts.readOnly) {
      const { size, token, lands = async (w) => w() } = opts.fresh;
      const mark = (was: Meta): Meta => ({
        generation: was.generation + 1,
        merging: '',
        size,
        filling: true,
        ...(token ? { token } : {}),
      });
      if (!(await lands(() => tryPatchMeta(name, mark)))) throw await storageFullError();
      marked = true;
      await removeFiles(name, 'meta');
    }
    if (!(await hasOpfs())) {
      if (opts.readOnly && !inMemory.has(name)) throw new DOMException(`no overlay ${name}`, 'NotFoundError');
      const o = inMemory.get(name) ?? { data: memFile(), map: memFile(), meta: memFile(), base: want ?? '' };
      if (o.base === '' && want !== undefined && !opts.readOnly) o.base = want;
      if (want !== undefined && o.base !== want)
        throw Object.assign(new Error(`overlay ${name} belongs to ${o.base}, not ${want}`), {
          problem: 'overlay-mismatch',
        });
      inMemory.set(name, o);
      const files = { data: o.data, map: o.map, meta: o.meta, close: done };
      return marked ? files : ((await cutFill(files, !!opts.readOnly)) ?? files); // a fill's own mark is no cut-off fill
    }
    const dir = await opfsDir(name, !opts.readOnly);
    const open = async (f: string) => {
      // Read-only handles may be open in several workers at once (machines reading a stored disk under their overlays).
      const file = await dir.getFileHandle(f, { create: !opts.readOnly });
      const h = await (opts.readOnly
        ? (file.createSyncAccessHandle as (o: object) => Promise<FileSystemSyncAccessHandle>).call(file, {
            mode: 'read-only',
          })
        : file.createSyncAccessHandle());
      handles.push(h);
      return h;
    };
    const [data, map, meta, base] = [await open('data'), await open('map'), await open('meta'), await open('base')];
    if (base.getSize() === 0 && want !== undefined && !opts.readOnly) {
      // A new overlay records its image. Refused (the storage full), none is recorded, so the next opening records it
      // (a part of one would be another image's, and every opening after would be refused as a mismatch).
      const id = new TextEncoder().encode(want);
      if (shortOnFull(base).write(id, { at: 0 }) !== id.length) {
        base.truncate(0);
        throw await storageFullError();
      }
      base.flush();
    }
    const bytes = new Uint8Array(base.getSize());
    base.read(bytes, { at: 0 });
    const got = new TextDecoder().decode(bytes);
    if (want !== undefined && got !== want)
      throw Object.assign(new Error(`overlay ${name} belongs to ${got}, not ${want}`), { problem: 'overlay-mismatch' });
    base.close();
    handles.pop();
    const files = { data, map, meta, close: done };
    return marked ? files : ((await cutFill(files, !!opts.readOnly)) ?? files); // a fill's own mark is no cut-off fill
  } catch (e) {
    done();
    // Making its directory or files refused (the storage full): said as a write is. What was made is empty, and the
    // next opening goes on from it.
    const out = (e as DOMException | null)?.name === 'QuotaExceededError' ? await storageFullError() : e;
    if (marked && out && typeof out === 'object') Object.assign(out, { marked: true });
    throw out;
  }
}

/** A bulk fill's opening (`openOverlay`'s `fresh`): the overlay's own size, the fill's token, how a meta write gets room. */
export type Fill = { size: number; token?: string; lands?: (w: () => boolean | Promise<boolean>) => Promise<boolean> };

/**
 * The files of an overlay a fill was cut off in (`files`, opened under its lock, its meta marked `filling`), as an
 * empty overlay: a writer's emptied in place (`map`, then `data`, then the mark cleared with the generation moved on: cut
 * off again, the mark stays and the next opening does it again), a reader's in memory. Undefined for one not marked.
 */
async function cutFill(files: OverlayFiles, readOnly: boolean): Promise<OverlayFiles | undefined> {
  const m = readMeta(files.meta);
  if (!m.filling) return undefined;
  if (readOnly) return { ...files, data: memFile(), map: memFile() };
  for (const f of [files.map, files.data]) {
    f.truncate(0);
    f.flush();
  }
  if (!writeMeta(files.meta, { generation: m.generation + 1, merging: '', size: m.size }))
    throw await storageFullError();
  return files;
}

/** Overlay `name`'s files deleted (its directory, or Node's memory), the caller holding its lock; `keep`: but that file. */
async function removeFiles(name: string, keep?: 'meta') {
  try {
    if (!(await hasOpfs())) {
      const meta = keep && inMemory.get(name)?.meta;
      inMemory.delete(name);
      if (meta) inMemory.set(name, { data: memFile(), map: memFile(), meta, base: '' });
      inMemoryFlash.delete(name);
      inMemoryFiles.delete(`${name}/${SUSPEND}`);
      return;
    }
    if (keep) {
      const dir = await opfsDir(name);
      const names: string[] = [];
      for await (const k of dir.keys()) if (k !== keep) names.push(k);
      for (const k of names) await dir.removeEntry(k, { recursive: true });
      return;
    }
    const parts = name.split('/');
    await (await opfsDir(parts.slice(0, -1).join('/'))).removeEntry(parts.at(-1)!, { recursive: true });
  } catch (e) {
    if ((e as DOMException).name !== 'NotFoundError') throw e;
  }
}

/**
 * Deletes the OPFS overlay `name` (M8's "reset disk"): the disk goes back to
 * the image's bytes. Waits for a machine that has it open to close it
 * (`lockOverlay`), or fails as it does. A missing overlay is not an error.
 * Works on a page or in a worker.
 */
export async function removeOverlay(name: string) {
  const release = await lockOverlay(name); // after the machine that had it closed it
  try {
    await removeFiles(name);
  } finally {
    release();
  }
}

/**
 * Store or overlay `name`'s meta, read under its lock taken only if free (a fill, or a machine or job that has it open,
 * holds it). Undefined where it's held or there are no Web Locks. From a page or a worker.
 */
export async function metaIfFree(name: string): Promise<Meta | undefined> {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a probe: no Web Locks in some contexts
  if (typeof navigator === 'undefined' || !navigator.locks) return undefined;
  return navigator.locks.request(overlayLock(name), { ifAvailable: true }, async (lock) =>
    lock ? overlayMeta(name) : undefined,
  );
}

/**
 * Whether a fill was cut off in store or overlay `name`: its meta marked `filling`, read under its lock, taken only if
 * free (a fill holds it while it runs, and clears the mark before it lets go, so a mark found under it is one cut off).
 * False where it's held (in use) or there are no Web Locks. From a page or a worker.
 */
export async function fillCutOff(name: string) {
  return !!(await metaIfFree(name))?.filling;
}

/**
 * Deletes store or overlay `name` if a fill was cut off in it (its meta marked `filling`) and `unowned()` says no record
 * names it, both checked under its lock, taken only if free (a fill holds it while it runs, and clears the mark before
 * it lets go, so a mark found under it is one cut off). Whether it was deleted. From a page (the store's
 * `dropCutFills`). Both are read first without the lock, which is taken only for a marked one no record names: a hold
 * of a machine's overlay, even for moments, reads as "open" to what checks for use then (a restore's undo at a boot,
 * a merge, a resize, in any tab), and a restore's fork cut off by a closed tab is marked and has its record.
 */
export async function dropCutFill(name: string, unowned: () => Promise<boolean>) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a probe: no Web Locks in some contexts
  if (typeof navigator === 'undefined' || !navigator.locks) return false;
  const marked = await overlayMeta(name).then(
    (m) => !!m.filling,
    () => true, // unread (a writer's moment): told under the lock
  );
  if (!marked || !(await unowned())) return false;
  return navigator.locks.request(overlayLock(name), { ifAvailable: true }, async (lock) => {
    if (!lock || !(await overlayMeta(name)).filling || !(await unowned())) return false;
    await removeFiles(name);
    return true;
  });
}

/** Runs `f` holding overlay (or stored disk) `name`'s lock if it is free (no machine or job has it open), else nothing. */
export async function ifOverlayFree(name: string, f: () => Promise<void>) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a probe: no Web Locks in some contexts
  if (typeof navigator === 'undefined' || !navigator.locks) return f();
  await navigator.locks.request(overlayLock(name), { ifAvailable: true }, (lock) => (lock ? f() : undefined));
}

/** Node has no OPFS: files written by `fileWriter` (suspended machines) live in memory there, by path. */
const inMemoryFiles = new Map<string, Uint8Array[]>();
const SUSPEND = 'suspend';

/**
 * A suspended machine (docs/frontend.md "Suspend"): its snapshot without the overlays' blocks (they stay in OPFS), in
 * the `suspend` file of the machine's directory `name` (a stored machine's `machines/<id>`, a transient one's overlay).
 * It pins each overlay's generation (docs/machines.md §5.3): a start resumes it only while every pin matches, and
 * drops it (`dropSuspend`) before the machine runs, resumed or booted. This writes it (`fileWriter`, `makeRoom` as there).
 */
export const suspendWriter = (name: string, makeRoom?: () => Promise<boolean>) =>
  fileWriter(`${name}/${SUSPEND}`, makeRoom);

/**
 * Writes the OPFS file at `path` (made with its directories; a kept snapshot's, a suspended machine's): a sink for the
 * bytes, in order, then `close` (a file that never got there has no end marker, and a snapshot's is refused as
 * truncated) or `abort` (the file is removed). A write the storage refuses (short, or `QuotaExceededError`) asks
 * `makeRoom` for room (the remote disks' kept blocks: `makeRoom` in web/diskcache.ts) and is tried again if it made
 * some; still refused, it throws `storageFullError()`. Dedicated workers only in a browser (a sync access handle).
 */
export async function fileWriter(
  path: string,
  makeRoom?: () => Promise<boolean>,
): Promise<{ write(bytes: Uint8Array): void | Promise<void>; close(): void; abort(): Promise<void> }> {
  if (!(await hasOpfs())) {
    const parts: Uint8Array[] = [];
    inMemoryFiles.delete(path);
    return {
      write: (b) => {
        parts.push(b.slice());
      },
      close: () => {
        inMemoryFiles.set(path, parts);
      },
      abort: async () => {
        inMemoryFiles.delete(path);
      },
    };
  }
  const parts = path.split('/');
  const file = parts.pop()!;
  const dir = await opfsDir(parts.join('/'), true);
  const h = await (await dir.getFileHandle(file, { create: true })).createSyncAccessHandle();
  h.truncate(0);
  const f = shortOnFull(h);
  let at = 0;
  const put = (b: Uint8Array) => f.write(b, { at }) === b.length;
  return {
    async write(b) {
      if (!put(b) && !(makeRoom && (await makeRoom()) && put(b))) throw await storageFullError();
      at += b.length;
    },
    close() {
      h.flush();
      h.close();
    },
    async abort() {
      h.close();
      await dir.removeEntry(file).catch(() => {});
    },
  };
}

/** The suspended machine kept beside overlay `name`, if there is one. */
export async function suspended(name: string): Promise<Blob | undefined> {
  if (!(await hasOpfs())) {
    const parts = inMemoryFiles.get(`${name}/${SUSPEND}`);
    return parts && new Blob(parts as BlobPart[]);
  }
  try {
    const dir = await opfsDir(name);
    const file = await (await dir.getFileHandle(SUSPEND)).getFile();
    return file.size ? file : undefined;
  } catch (e) {
    if ((e as DOMException).name !== 'NotFoundError') throw e;
    return undefined;
  }
}

/** Drops the suspended machine beside overlay `name` (none is fine): before a machine runs on the overlay. */
export async function dropSuspend(name: string) {
  if (!(await hasOpfs())) return void inMemoryFiles.delete(`${name}/${SUSPEND}`);
  try {
    const dir = await opfsDir(name);
    await dir.removeEntry(SUSPEND);
  } catch (e) {
    if ((e as DOMException).name !== 'NotFoundError') throw e;
  }
}

/** Overlay `name`'s meta (generation, merging, own size), read from a page or a worker without opening it; zeros without one. */
export async function overlayMeta(name: string): Promise<Meta> {
  if (!(await hasOpfs())) {
    const o = inMemory.get(name);
    return o ? readMeta(o.meta) : { generation: 0, merging: '', size: 0 };
  }
  try {
    const file = await (await (await opfsDir(name)).getFileHandle('meta')).getFile();
    return readMeta(bytesFile(new Uint8Array(await file.arrayBuffer())));
  } catch (e) {
    if ((e as DOMException).name !== 'NotFoundError') throw e;
    return { generation: 0, merging: '', size: 0 };
  }
}

/**
 * Gives overlay `name` its own size `size` (docs/machines.md §4.5: a grown overlay; its generation and the rest of its
 * meta as they were), made with its directory if it has none yet. The caller holds the overlay's lock (`lockOverlay`:
 * no machine has it open). From a page or a worker (a writable stream, not a sync handle).
 */
export async function writeOwnSize(name: string, size: number) {
  await patchMeta(name, (was) => ({ ...was, size }));
}

/** Overlay `name`'s meta as `f` makes it of what it was (made with its directory if it has none); the caller holds its lock. */
async function patchMeta(name: string, f: (was: Meta) => Meta) {
  if (!(await tryPatchMeta(name, f))) throw await storageFullError();
}

/** `patchMeta`, false where the storage refused it (nothing changed: `withRoom` can make room and try again). */
async function tryPatchMeta(name: string, f: (was: Meta) => Meta): Promise<boolean> {
  if (!(await hasOpfs())) {
    const o = inMemory.get(name) ?? { data: memFile(), map: memFile(), meta: memFile(), base: '' };
    inMemory.set(name, o);
    return writeMeta(o.meta, f(readMeta(o.meta)));
  }
  try {
    const handle = await (await opfsDir(name, true)).getFileHandle('meta', { create: true });
    const next = f(readMeta(bytesFile(new Uint8Array(await (await handle.getFile()).arrayBuffer()))));
    const out = await handle.createWritable();
    try {
      await out.write(encodeMeta(next).subarray(0, metaBytes(next))); // as short as it can be, as `writeMeta` keeps it
      await out.close();
    } catch (e) {
      await out.abort().catch(() => undefined); // the failure thrown is the one to report
      throw e;
    }
    return true;
  } catch (e) {
    if ((e as DOMException)?.name === 'QuotaExceededError') return false;
    throw e;
  }
}

/**
 * Marks overlay `name` as a fill cut off in it (`filling`) where its meta carries fill token `token` (`openOverlay`'s
 * `fresh`), under its lock taken only if free: its next opening reads it as empty and moves its generation on
 * (`cutFill`), as after a fill the tab closed in. For a restore that wrote into it and never loaded
 * (web/app/snapshot-undo.ts), `token` its commit's: the token says that fill opened it and nothing wrote it since (any
 * opening's first change clears it), so what it holds is the snapshot's blocks, no run's; without it (the fill never
 * opened it, another machine wrote it since, a meta from before tokens, a step without one) it is left as it is, also
 * while it's open elsewhere (read first without the lock: what an opener writes there never adds the token). False
 * where it carries the token and is held (in use), or there are no Web Locks. From a page or a worker.
 */
export async function markCutFill(name: string, token: string | undefined) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a probe: no Web Locks in some contexts
  if (typeof navigator === 'undefined' || !navigator.locks) return false;
  const was = await overlayMeta(name);
  if (!token || was.token !== token || was.filling) return true; // nothing of the fill's left to mark
  return navigator.locks.request(overlayLock(name), { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    const m = await overlayMeta(name);
    if (token && m.token === token && !m.filling) await patchMeta(name, (was) => ({ ...was, filling: true }));
    return true;
  });
}

/** Bytes the overlay `name` holds on OPFS (its written blocks and map), or 0 without one. */
export async function overlayBytes(name: string) {
  let dir: FileSystemDirectoryHandle;
  try {
    dir = await opfsDir(name);
  } catch {
    return 0;
  }
  let n = 0;
  for (const f of ['data', 'map'])
    n += await dir
      .getFileHandle(f)
      .then((h) => h.getFile())
      .then(
        (file) => file.size,
        () => 0,
      );
  return n;
}

/** Node has no OPFS: the firmware's variable stores live in memory there, by overlay name. */
const inMemoryFlash = new Map<string, Uint8Array>();

/**
 * The firmware's variable store (the flash bank, `VmConfig.firmware`) saved beside overlay `name`,
 * in a file of its directory: it belongs to the disk the overlay makes writable, and goes with it
 * when the disk is reset (`removeOverlay`). Undefined when none was saved. No lock: one machine
 * at a time runs on the overlay (`lockOverlay`), and it is that machine's worker that saves.
 */
export async function loadFlash(name: string): Promise<Uint8Array | undefined> {
  if (!(await hasOpfs())) return inMemoryFlash.get(name);
  try {
    const dir = await opfsDir(name);
    const bytes = new Uint8Array(await (await (await dir.getFileHandle('flash')).getFile()).arrayBuffer());
    return bytes.length ? bytes : undefined;
  } catch (e) {
    if ((e as DOMException).name !== 'NotFoundError') throw e;
    return undefined;
  }
}

/** Saves the variable store beside overlay `name` (a dedicated worker: sync access handle, which is exclusive). */
export async function saveFlash(name: string, bytes: Uint8Array) {
  if (!(await hasOpfs())) {
    inMemoryFlash.set(name, bytes.slice());
    return;
  }
  const dir = await opfsDir(name, true);
  const h = await (await dir.getFileHandle('flash', { create: true })).createSyncAccessHandle();
  try {
    writeWhole(h, bytes);
  } finally {
    h.close();
  }
}

/**
 * `bytes` as file `f`'s whole content: written over the old in place (the variable store keeps its size: no room to
 * find, nothing released first), then cut to its length. A write the storage refuses, cuts short or fails throws, the
 * file put back as it was: the old bytes the write covers are read first (the store is 1 MiB, saved when it changes)
 * and written back in place, so a full storage keeps the last store whole, not half new and half old (an empty one
 * stays empty).
 */
export function writeWhole(f: SyncFile, bytes: Uint8Array) {
  const was = f.getSize();
  const old = new Uint8Array(Math.min(was, bytes.length));
  if (old.length) f.read(old, { at: 0 });
  const g = shortOnFull(f);
  const restore = () => {
    if (old.length) g.write(old, { at: 0 }); // within the old length: no room needed
    f.truncate(was);
  };
  let n: number;
  try {
    n = g.write(bytes, { at: 0 });
  } catch (e) {
    restore();
    throw e;
  }
  if (n !== bytes.length) {
    restore();
    throw new Error(`the file took ${n} of ${bytes.length} bytes (the storage is full)`);
  }
  f.truncate(bytes.length);
  f.flush();
}
