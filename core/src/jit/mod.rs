//! Tier-1 JIT: guest A64 blocks → WebAssembly (docs/jit.md).
//!
//! Generated modules import the core's memory, its function table and its
//! helper exports. The host compiles each module synchronously in the vCPU
//! worker and puts its functions into the core's table (`env.jit_install`), so
//! the run loop calls a block through a function pointer, which on wasm32 is a
//! table index. A VM's vCPUs share one [`Cache`]; each thread's table installs
//! its modules, the same bytes in the same slots, so V8 compiles each once
//! (docs/jit.md "Sharing"). Natively there's no wasm engine: [`install`] fails
//! and everything runs in the interpreter.

pub mod block;
pub mod emit;
pub mod wasm;

use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, MutexGuard};

use crate::cpu::{DISPATCH_INTERP, DISPATCH_MMU, INTERP_DEBUG, sctlr};
use crate::interp::{self, Exit};
use crate::mem::Mem;
use crate::mmu::{Flat, Mmu, Vcpu};
use crate::vm::Lock;

/// A compiled block: `f(vcpu, acc, left, depth) -> acc + retired`,
/// equivalent to `interp::steps` for its length and the blocks it chains to
/// within `left` steps (docs/jit.md): if fewer than all their instructions
/// retired, the one that didn't left its exit in [`State::exit`] and the PC
/// on it. The dispatcher calls it at depth 0 (`emit::DEPTH`), where a result
/// never has `emit::RETURNED`.
pub type Block = unsafe extern "C" fn(*mut Vcpu, u32, u32, u32) -> u32;

/// Per-vCPU JIT state, before the TLB in [`Vcpu`]. The helpers use the first
/// two fields; the cache exists only while the JIT is on.
#[repr(C)]
#[derive(Default)]
pub struct State {
    /// Guest RAM; the run loop sets it before it enters a block.
    pub mem: *const Mem,
    /// Parallel SMP's stop word (`Config::polled`; docs/jit.md "Preemption"):
    /// polled code stops at a poll once `acc` (the steps since the dispatcher
    /// called it) reaches it, and the dispatcher once its steps do. The run
    /// loop stores the chunk's steps before it looks for work; whatever has
    /// news for the vCPU (another thread: `vm::parallel`, the host through
    /// `vm_cpu_stop`) stores 0 after making it. After `mem`, in what was padding: every other field keeps its
    /// offset, so counted code's bytes didn't change.
    ///
    /// **An exception to Rust's aliasing rules, on purpose:** the other threads store here while the vCPU's thread
    /// holds `&mut Vcpu` (the parallel run loop, `steps`), which strictly asserts that nothing else touches any of
    /// it, atomics included. Every access in Rust is atomic: the run loop's and the dispatcher's (`Ordering::SeqCst`
    /// stores and loads, with the fences of `vm::parallel`), the setters' through the raw pointer `CpuPar::stop` or the
    /// host's `vm_cpu_stop`; no reference to the field outlives one access. Compiled code's reads are wasm (an atomic
    /// or plain `i32.load` at `emit::STOP`: a racy plain read is defined there), which the core's compiler never sees. A compiler can't drop or reorder those
    /// atomic accesses in practice, `noalias` or not. Kept here because polled code reads it at a fixed `Vcpu`
    /// offset: in `Shared` (`CpuPar`, where the other cross-thread words live) every poll would load a pointer first,
    /// and a run loop on a raw `*mut Vcpu` with short borrows would be a rewrite of `vm::parallel` and `steps` for
    /// no behavior (PERF loop 35, the final review's finding 2). Never access it non-atomically.
    pub stop: AtomicU32,
    /// Why the last block stopped early (the instruction that didn't retire).
    pub exit: Option<Exit>,
    /// Instructions the helpers retired (so JIT steps minus these ran inline).
    pub helper_steps: u64,
    /// The jump cache and the hot words of the table the vCPU runs on (blocks
    /// read them through these: `emit::JC_PTR`, `emit::HOT_PTR`), set by
    /// [`steps`].
    pub jc: *mut Jc,
    pub hot: *mut u32,
    pub cache: Option<Box<Jit>>,
    /// Fast completions, set by the run loop before each chunk: parallel SMP's
    /// (`vm::parallel`) and deterministic round-robin's (`vm::rr_fast`, PERF loop
    /// 88); `None` elsewhere. An exit a helper call raised that the run loop
    /// would do nothing more with is finished in place, and the block goes on;
    /// round-robin's also finishes some that the dispatcher would return
    /// ([`DISPATCHER`]), which then dispatches on.
    pub fast: Option<Fast>,
    /// The counter as compiled code reads it (`emit::mrs`): set by parallel
    /// SMP's realtime run loop before each chunk, zero (`last` 0) elsewhere.
    pub counter: Counter,
    /// Whether an MSR that unmasks IRQs may retire inline (`emit::msr`), set
    /// by the run loop before each chunk; zero (the helper's) elsewhere but
    /// through `jit_unmask` (the differential test's).
    pub unmask: Unmask,
    /// A device access parallel SMP's `fast` ran through `vm::Io` but couldn't
    /// finish in place (a `DEVICE` exit, a full TX ring, a fault, an IRQ to
    /// take): its outcome, which the run loop takes instead of running it again.
    pub io: Option<crate::vm::IoOut>,
    /// The deterministic counter as counted code reads it (`emit::mrs`): set by
    /// round-robin's run loop before each chunk, zero elsewhere. Last, so the
    /// fields before it kept their offsets (and the code that reads them its bytes).
    pub ticks: StepClock,
}

/// [`State::ticks`]: in deterministic time with a tick a step, a counter
/// read at a point of a chunk where `left` of its steps are still to retire
/// (the instruction itself one of them) reads `end - left` (`Vm::now`: the
/// VM's steps plus the ticks WFI skipped, at the chunk's end). `end` 0: the
/// helper's exit instead (realtime mode, another `ticks_per_insn`, or the xHCI
/// with an event due, which the chunk's end fires and the exit would bring
/// forward). A host signal arriving mid-chunk waits for the chunk's end, as
/// it does for code that doesn't exit.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct StepClock {
    pub end: u64,
    /// Set by a timer register write that stayed in the block (`emit::timer_msr`,
    /// PERF loop 49): the run loop drives the vCPU's timer lines into the GIC
    /// when the chunk returns, as the write's exit would have before anything
    /// looked at them.
    pub wrote: u32,
}

/// [`State::unmask`]: an MSR that unmasks IRQs stays in the block (no
/// `Exit::Resync`) while `ok` is nonzero and the byte at `irq` (a wasm
/// address; 0 reads the memory's first byte, harmless while `ok` is 0) and,
/// in parallel SMP, the one at `pending` are zero. Deterministic round-robin
/// SMP sets `ok` when the GIC signals no IRQ to the vCPU (nothing changes that
/// within a chunk but an exit: deadlines cut the chunk) and the xHCI has no
/// event due (`Vm::xhci_tick` runs between chunks), and `irq` to the VM's
/// signal word, whose low byte holds its bits: a host signal (a completion,
/// console input, a stop) arriving mid-chunk sends the unmask to its exit,
/// which brings the run loop's signal checks forward; realtime round-robin
/// never sets `ok` (a timer comes due, and devices signal, mid-chunk, and the
/// unmask's exit is what takes their IRQ at once). Parallel SMP sets `ok` when
/// the chunk has fast completions (`State::fast`), `irq` and `pending` to the
/// vCPU's IRQ line `CpuPar::irq` and `CpuPar::pending` (its queue of other
/// vCPUs' maintenance): the inline unmask is then what `fast` would do with
/// its `Exit::Resync` (no IRQ on the line, nothing queued to drain; it doesn't
/// look at the published ASID, which a DAIF write doesn't change: a write
/// that does republishes it, `mmu::Tlb::republish`).
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Unmask {
    pub ok: u32,
    pub irq: u32,
    pub pending: u32,
}

/// [`State::counter`]: CNTVCT = `base` + the host clock's ms since `t0`
/// times `scale`, made at least what any vCPU last read through `last` (the
/// wasm address of `Vm::last`; 0: a helper call reads it instead). `Vm::now`
/// computes it the same way, so both agree to the tick.
#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Counter {
    pub t0: f64,
    pub scale: f64,
    pub base: u64,
    pub last: u32,
}

/// [`State::fast`]: `f(ctx, cpu, vcpu, insn, exit)` finishes `exit`, which
/// the helper raised for `insn` (its PC is the interpreter's: on the
/// instruction unless the exit retired it; `insn` [`DISPATCHER`]: the
/// dispatcher returned it), and returns true, or returns false
/// and changes nothing, but a device access's, which may have retired, its
/// outcome left in [`State::io`] (the emitter's failure arms reload the
/// registers it writes: `emit::fallback_arm`).
#[derive(Clone, Copy)]
pub struct Fast {
    pub f: unsafe fn(*const (), usize, &mut Vcpu, u32, Exit) -> bool,
    pub ctx: *const (),
    pub cpu: usize,
}

/// Compile policy (the knobs docs/jit.md "Compile policy" describes).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Config {
    /// Dispatches of a block key before it joins the pending batch (0: on first
    /// sight), while the code cache has room: [`Cache::retune`] raises it
    /// up to `threshold_max` as the cache fills and after flushes (equal or
    /// below: fixed).
    pub threshold: u32,
    pub threshold_max: u32,
    /// Blocks per module.
    pub batch: u32,
    /// Code cache size in blocks (= table slots); everything is flushed when it's full.
    pub capacity: u32,
    /// The wasm bytes of the modules installed since the last flush at which the
    /// cache flushes too (V8 spends ~10× a module's bytes on its code and
    /// metadata, docs/jit.md "Memory").
    pub max_bytes: u64,
    /// The stale-code checker: hash each block's words when it's compiled and
    /// again at every entry, and panic on a mismatch (code changed without an
    /// `IC` invalidating it).
    pub check: bool,
    /// Entries of a loop head, compiled alone, before its loop region is
    /// (step 8.3; 0: the region at once).
    pub region_after: u32,
    /// The wasm memory's fixed size in pages (`VmConfig.mem_pages`), which
    /// modules import as exact limits: V8 then loads its size once per
    /// function, not after every call (docs/v8.md "Bounds checks"). 0: growable.
    pub pages: u32,
    /// The spill memories' sizes in pages, memory 1 first (`VmConfig.spill`;
    /// 0 ends the list): the first [`INLINE_SPILL`] of them, which modules
    /// import with exact limits, get an inline arm in loads and stores.
    pub spill: [u32; crate::mem::MAX_SPILL],
    /// Micro-ops each table's decoded blocks hold (`interp::block::BUDGET`
    /// shared out among a VM's tables).
    pub decoded: u32,
    /// A forward region also takes a successor in reach that has run this
    /// many dispatches but isn't compiled or in the batch (0: the batch's
    /// blocks only), so the edge into it stays in the function instead of a
    /// jump-cache probe and an indirect call (docs/jit.md "Compile policy").
    pub warm: u32,
    /// The host's relaxed-SIMD `madd` fuses (`VmConfig.fma`): the FMA forms use it, not their emulation.
    pub fma: bool,
    /// Parallel SMP: compiled code counts no step budget and polls the vCPU's
    /// stop word where a cycle can close (`State::stop`, `emit::poll`); the
    /// dispatcher stops when its steps reach the word. Round-robin's and
    /// user mode's code is counted (`left`), its chunks exact.
    pub polled: bool,
}

impl Config {
    pub const DEFAULT: Config = Config {
        // Raised with the cache's pressure (docs/jit.md "Compile policy");
        // 1000 since the block interpreter's hot loop (M8-INTERP loop 6 and
        // its second round), up to 2000 past the knee (loop 11).
        threshold: 1000,
        threshold_max: 2000,
        batch: 512,
        capacity: 262_144,
        max_bytes: MAX_BYTES,
        check: false,
        region_after: REGION_AFTER,
        pages: 0,
        spill: [0; crate::mem::MAX_SPILL],
        decoded: interp::block::MAX_BUDGET as u32,
        warm: WARM,
        fma: false,
        polled: false,
    };
    /// Compile everything on first sight, one block per module, and flush
    /// constantly: room for 4 regions besides the miss functions.
    pub const STRESS: Config = Config {
        threshold: 0,
        threshold_max: 0,
        batch: 1,
        capacity: 4 + MISS_SLOTS,
        max_bytes: u64::MAX,
        check: true,
        region_after: 1,
        pages: 0,
        spill: [0; crate::mem::MAX_SPILL],
        decoded: interp::block::MAX_BUDGET as u32,
        warm: 0,
        fma: false,
        polled: false,
    };
    /// JIT-check: compile everything on first sight into a full-size cache,
    /// with the stale-code checker. JIT-stress's 4-region cache evicts most
    /// blocks before they're entered again, which hides stale ones (M7 loop 4:
    /// code rewritten by another vCPU).
    pub const CHECK: Config = Config {
        threshold: 0,
        threshold_max: 0,
        batch: 1,
        max_bytes: u64::MAX,
        check: true,
        region_after: 0,
        warm: 0,
        ..Config::DEFAULT
    };
    /// The dispatcher without compiling: everything in the block interpreter
    /// (`VmConfig.jit` 4, ABI 33; what the dispatcher does natively, where
    /// there's no wasm engine).
    pub const INTERP: Config = Config {
        threshold: u32::MAX,
        threshold_max: u32::MAX,
        ..Config::DEFAULT
    };

    /// How many spill memories modules import and loads and stores reach
    /// inline: the first [`INLINE_SPILL`] the machine has.
    pub fn inline_spill(&self) -> u32 {
        self.spill
            .iter()
            .take(INLINE_SPILL)
            .take_while(|&&p| p != 0)
            .count() as u32
    }
}

/// The spill memories a load or store has an inline arm for, memory 1 first
/// (docs/spill-memories.md "The JIT's spill arm"); the rest leave for the
/// helper.
pub const INLINE_SPILL: usize = 1;

/// [`Config::DEFAULT`]'s `max_bytes`: the wasm bytes V8 may hold for a whole VM
/// (~6-10× that in memory once full: ~2-3 GiB), whose vCPUs share the code.
/// Twice the 160 MiB it was: Firefox's page loads fit without a flush
/// (docs/jit.md "Memory"; `bench/boot/REPORT.md` "M8: the carry timed, and a
/// larger code cache").
pub const MAX_BYTES: u64 = 320 << 20;

/// The eighths of `Config::max_bytes` the live modules fill before the compile
/// threshold starts to rise ([`Cache::retune`]).
pub const PRESSURE_KNEE: u64 = 2;

/// [`Config::DEFAULT`]'s `region_after`.
pub const REGION_AFTER: u32 = 1000;

/// What the JIT did (`vm::Counters` publishes them).
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    pub blocks: u64,
    pub modules: u64,
    pub bytes: u64,
    pub compile_ns: u64,
    /// Instructions retired in JIT code.
    pub steps: u64,
    /// Block calls from the run loop.
    pub dispatches: u64,
    pub invalidations: u64,
    pub flushes: u64,
    /// Instructions compiled inline, and as helper calls (ABI 12).
    pub inline: u64,
    pub helpers: u64,
    /// Inline instructions run (step 7: the steps in JIT code that no helper retired).
    pub inline_steps: u64,
    /// Static flag counts over the compiled code (ABI 13, `emit::Counts`):
    /// lazy flag setters whose NZCV is stored somewhere, and never; conditions
    /// computed directly from a lazy setter's operands, from NZCV computed in
    /// registers, and from NZCV in memory.
    pub flags_stored: u64,
    pub flags_elided: u64,
    pub cond_direct: u64,
    pub cond_computed: u64,
    pub cond_memory: u64,
    /// Blocks in the compiled regions (ABI 15, step 8: `blocks` counts
    /// regions, one function each).
    pub region_blocks: u64,
    /// Edges back to a region's head, compiled as wasm loop branches (ABI 16, static).
    pub back_edges: u64,
    /// Loop regions compiled for a hot head that was compiled alone (ABI 17).
    pub tier_ups: u64,
    /// Stale blocks the checker found in a tolerant cache (ABI 25: parallel
    /// SMP, where another vCPU may rewrite code before its IC reaches this one).
    pub stale: u64,
    /// Instructions the block interpreter ran (`interp::block`, ABI 33), the
    /// blocks it decoded, and the times its cache started over (full).
    pub dec_steps: u64,
    pub decoded: u64,
    pub dec_clears: u64,
    /// Modules installed once the compile worker had compiled them, and
    /// ones compiled here after [`OVERDUE_NS`] without it (ABI 36).
    pub worker_installs: u64,
    pub overdue: u64,
    /// Modules the worker had compiled that the host didn't have yet (its
    /// copy of the compiled module still on the way), and runs ended early
    /// so that it arrives (ABI 37, [`Table::parked`]).
    pub parks: u64,
    pub park_exits: u64,
    /// The cache's lock (ABI 46): acquisitions, those that found it held and
    /// the ns they waited; ns spent emitting modules (`block::module`), and
    /// of those under the lock; ns forming batches into regions (under it).
    pub locks: u64,
    pub lock_contended: u64,
    pub lock_wait_ns: u64,
    pub emit_ns: u64,
    pub emit_locked_ns: u64,
    pub plan_ns: u64,
    /// The core's heap (ABI 47): the block map's prunes ([`MAP_KEYS`]);
    /// times a map had no room in the heap to grow and freed its memory (the
    /// block map's, with a flush: [`Cache::rescue`]; a table's decoded blocks
    /// or its known ones, which start over without one); and flushes because
    /// a table lacked modules whose bytes were dropped ([`HELD_MAX`]).
    pub prunes: u64,
    pub rescues: u64,
    pub lag_flushes: u64,
    /// The heap bytes the table's decoded blocks (arena, map, page index)
    /// and its known blocks take, estimated ([`Table::stats`]).
    pub dec_bytes: u64,
    pub known_bytes: u64,
    /// Jump-cache misses that found the lock held and ran their block
    /// interpreted instead of waiting (ABI 48, [`Jit::miss`]).
    pub lock_skipped: u64,
    /// The ns the block map's prunes took, under the cache's lock (ABI 50;
    /// 0 natively, which has no clock here).
    pub prune_ns: u64,
    /// The block map's rescues alone, of `rescues` (ABI 72).
    pub map_rescues: u64,
}

/// Multiply-shift over the block key: std's SipHash costs too much on every dispatch.
#[derive(Default)]
pub(crate) struct KeyHasher(u64);

/// Maps keyed by block key.
pub(crate) type KeyBuild = BuildHasherDefault<KeyHasher>;

impl Hasher for KeyHasher {
    fn write(&mut self, _: &[u8]) {
        unreachable!("block keys are u64s");
    }
    fn write_u64(&mut self, k: u64) {
        let h = k.wrapping_mul(0x9e37_79b9_7f4a_7c15);
        self.0 = h ^ (h >> 32);
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

/// A block key's state: 16 bytes, so 25 a bucket of the map with its key
/// and control byte (docs/jit.md "Memory": the map holds every key
/// dispatched since the last prune).
#[derive(Clone, Copy, Debug, Default)]
struct Info {
    /// Dispatches while not compiled (saturating: a threshold at or past
    /// `u16::MAX` compiles nothing, as `Config::INTERP`'s).
    hits: u16,
    /// Table index once compiled (0 is never a JIT block: the table's null entry).
    idx: u32,
    /// A loop head compiled alone: its hot word's index + 1 (step 8.3).
    word: u32,
    /// The block's length (0: it would have none, so it's never compiled;
    /// at most `block::CAP`).
    len: u8,
    /// In the pending batch.
    queued: bool,
    /// A loop head whose region waits in `Cache::tierq` for the next batch.
    tiering: bool,
    /// A loop head that a region tiered up with it runs the loop of: it
    /// doesn't tier up itself.
    covered: bool,
    /// The cache's tick ([`Cache::tick`]) at its last report, or at most
    /// [`WARM_TICKS`] before the last prune's (which kept it).
    age: u16,
}

impl Info {
    /// Whether the cache needs it whatever its count: compiled (the jump
    /// caches, the links and the stale-code checker name it), or in a batch
    /// or a tier-up on the way. A prune keeps it.
    fn needed(&self) -> bool {
        self.idx != 0 || self.queued || self.tiering || self.covered || self.word != 0
    }
}

/// Keys the block map holds, compiled or not, before a prune drops the cold
/// ones ([`Cache::prune`]); it prunes too when its full table would double
/// past the [`MAP_BUCKETS`] that hold them ([`grows_past`]: the keys an IC
/// removed leave tombstones, which fill it until it's rebuilt). It held a
/// whole session's keys before, and the desktop guest's doubling from 2^22
/// buckets ran the core's 1 GiB heap out (2026-10-21). 1.5 M (2^21 buckets)
/// before PERF loop 41: this bound left the heap 27 MiB lower in Firefox's
/// pages session and the run-once churn at the same speed (docs/jit.md "The
/// core's heap").
pub const MAP_KEYS: usize = 900_000;
/// The buckets the block map's table has at most: 917,504 keys, 25 MiB at 25
/// B a bucket.
pub const MAP_BUCKETS: usize = 1 << 20;
const _: () = assert!(MAP_KEYS <= MAP_BUCKETS / 8 * 7 && MAP_KEYS > MAP_BUCKETS / 16 * 7);
const _: () = assert!(block::CAP <= u8::MAX as usize, "Info::len");

/// The dispatches that keep an uncompiled key reported in the last
/// [`WARM_TICKS`] through a prune with its count ([`Cache::prune`]): one that
/// ran this often is on its way to the threshold, and the cold ones (run
/// once: JavaScript engines' code, start-up code) lose a few counts.
pub const KEEP_HITS: u16 = 16;

/// The block map's clock ([`Cache::tick`]): a tick every 2^`TICK_SHIFT` keys
/// added to it. A prune keeps every key reported in the last [`RECENT_TICKS`]
/// (262,144 keys added: the code running now, which a page's load would
/// otherwise count again from zero), and the warm ones reported in the last
/// [`WARM_TICKS`] (2 M keys added). Prunes can be any number of keys apart
/// (under `IC IVAU` churn the table rehashes in place instead): the clock is
/// a u16, which wraps at 2^30 keys added, and a prune brings the ages it
/// keeps to at most `WARM_TICKS` old, so only 2^30 keys added with no prune
/// at all could make an old key read as recent. With the table at
/// [`MAP_BUCKETS`] the recent keys alone are more than half of [`MAP_KEYS`]
/// in a browser's sessions, and the prune keeps only the needed ones (PERF
/// loop 41: no slower for it).
pub const TICK_SHIFT: u32 = 14;
pub const RECENT_TICKS: u16 = 16;
pub const WARM_TICKS: u16 = 128;

/// Module bytes the cache holds for tables that haven't taken them yet
/// (`Cache::held`): past it the oldest go, and a table that still lacked
/// them flushes the cache at its next dispatch (`Table::lagging`). A vCPU
/// that never ran (offline, or asleep in WFI) held every module of the
/// epoch, up to the whole byte budget.
pub const HELD_MAX: u64 = 64 << 20;

/// A jump cache entry: the compiled block for a key. Blocks read it too
/// (indirect branches, step 7: `emit::indirect`), so its layout is fixed.
/// Each table has its own: an entry names a slot of that table.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Jc {
    key: u64,
    idx: u32,
    len: u32,
}

/// A compiled block's word (`Info::idx`, a jump or transfer cache entry's):
/// its function's table index, and above this bit the entry it's at in that
/// function (0: its head; else the member's number among the entries:
/// [`block::Region::entries`], docs/jit.md "Calls").
pub const ENTRY_SHIFT: u32 = 24;
pub const IDX_MASK: u32 = (1 << ENTRY_SHIFT) - 1;

/// Direct-mapped jump cache in front of the map (as QEMU's `tb_jmp_cache`).
pub const JC: usize = 65536;
const JC_EMPTY: Jc = Jc {
    key: u64::MAX,
    idx: 0,
    len: 0,
};

fn jc_index(key: u64) -> usize {
    (key >> 2) as usize & (JC - 1)
}

/// The invalidated pages the cache keeps for tables to catch up with
/// (`Cache::ival_log`): Chromium in Debian issues ~4,000 ICs a second warm
/// and ~68,000 in a cold render (bench/apps/REPORT.md), and a
/// vCPU waiting in WFI doesn't catch up (4,096 entries cleared the tables'
/// decoded blocks ~35 times a render).
const IVAL_LOG: usize = 1 << 16;

/// The slots of the transfer cache's miss functions.
const MISS_SLOTS: u32 = 2;

/// Steps the pending batch's blocks have run in the interpreter since they
/// joined it at which it's emitted: blocks that run often get compiled soon,
/// and lukewarm ones wait for company, so the modules are fewer and larger
/// (V8 spends ~16 KB on a module besides its functions: docs/jit.md "Memory").
pub const BATCH_STEPS: u64 = 50_000;

/// Steps after the first block joins a pending batch before it's emitted
/// anyway, so a lukewarm block doesn't wait forever.
pub const BATCH_TIMEOUT: u64 = 64_000_000;

/// [`Config::DEFAULT`]'s `warm`.
pub const WARM: u32 = 16;

/// What a tier-up waiting for the next batch adds to the pending batch's
/// steps ([`BATCH_STEPS`]): how much sooner it brings the batch.
pub const TIER_STEPS: u64 = 1_562;

/// The entries a hot word counts again while its head's region waits for a
/// batch ([`Cache::tier_up`]).
const REARM: u32 = 64;

/// The code cache a VM's vCPUs share (docs/jit.md "Sharing"): the blocks, the
/// pending batch, the slot allocator, and the modules installed since the
/// last flush, which every [`Table`] installs in the same slots, in order.
/// Behind a lock ([`Jit`]); a module's bytes are the same in every table, so
/// V8 compiles it once and the tables share its code.
pub struct Cache {
    pub cfg: Config,
    /// The vCPUs' `Cpu::features`, which the emitted code may assume (a VM
    /// sets it from its config; user-mode vCPUs have them all).
    pub features: u64,
    map: Map<Info>,
    /// The keys in `map` by physical page, for `IC IVAU`.
    pages: PageIndex,
    /// The compiled blocks that chain to a key (step 7), dropped with it.
    linkers: Map<Vec<u64>>,
    /// The stale-code checker's words for each key compiled code is entered
    /// at: those of every function filed under it since it was last dropped
    /// (a region's head, a tier-up's region over its head compiled alone, an
    /// entry of several regions: each may still be entered as the key, and
    /// the check passes only if all match). With `Config::check` only.
    spans: Map<Vec<Words>>,
    /// The entries the map had no room for ([`Cache::entry`]), by the head
    /// of the region whose words they hold in `spans`: they go with it.
    orphans: Map<Vec<u64>>,
    /// The keys a vCPU copied what its check found for ([`Jit::checked`]:
    /// their words, or that they were dropped or stale) since the last IC,
    /// flush or `refiled`: filing words for one moves `refiled`.
    copied: Map<()>,
    /// How many times `spans` gained words for a key a vCPU had a copy of:
    /// read without the lock, like `drops` and `ivals`. Every copy goes at
    /// the next check, so only a copied key moves it.
    refiled: Arc<AtomicU64>,
    /// The loop regions compiled for heads compiled alone ([`Cache::tier_up`]),
    /// by head: when the head gets hot in another table, it redirects there.
    tiers: Map<Tier>,
    /// (key, VA) of blocks waiting to be compiled.
    pending: Vec<(u64, u64)>,
    /// (key, VA) of loop heads compiled alone that got hot, whose regions
    /// wait for the next batch ([`Cache::tier_up`]).
    tierq: Vec<(u64, u64)>,
    /// Steps the pending blocks have been dispatched for since they joined it
    /// ([`BATCH_STEPS`]).
    pending_steps: u64,
    /// Pending batches emitted or dropped so far: a table times the wait of
    /// the one pending from when it first saw it ([`Table::since`]).
    batch: u64,
    /// The next free slot.
    next: u32,
    /// The bytes of the logged modules not dropped yet ([`HELD_MAX`]).
    held: u64,
    /// Keys added to the block map so far (at misses: [`Cache::tick`]).
    added: u64,
    /// The most keys the block map's table has held since it was allocated
    /// (its room without tombstones, which `capacity` doesn't count): what
    /// its bytes are counted from ([`Cache::map_bytes`]).
    map_full: usize,
    /// The bytes of the modules installed since the last flush (`Config::max_bytes`).
    live_bytes: u64,
    /// The compile threshold now, and the one it starts from after a flush
    /// ([`Cache::retune`]).
    threshold: u32,
    floor: u32,
    /// No JIT host (natively, or before `jit.bind`): interpret everything.
    off: bool,
    /// The stale-code checker counts stale blocks instead of panicking
    /// (parallel SMP: code another vCPU rewrote is legal to run until this
    /// one drains that vCPU's IC at a context synchronization event).
    pub tolerant: bool,
    /// The RAM the blocks were compiled for (flat blocks embed its layout).
    ram: Option<(usize, u64, u64)>,
    /// How many times blocks were dropped. A table whose count differs
    /// catches up ([`Table::sync`]) before its vCPU runs a block, and so do
    /// that vCPU's transfer cache (`mmu::Tlb::xc`, by `Tlb::xdrops`): in
    /// round-robin SMP one table serves every vCPU, each with its own
    /// transfer cache. Read without the lock ([`Jit::fresh`]).
    drops: Arc<AtomicU64>,
    /// The pages `IC IVAU` named (`u64::MAX`: `IC IALLU`) since entry
    /// `ival_base`, for the tables' decoded blocks (`interp::block`), which
    /// are dropped by page and not with compiled ones (a decoded block
    /// doesn't link to others, and it outlives flushes). Every IC is logged,
    /// since a table may have decoded a page the cache has no keys for; the
    /// entries every table has seen are dropped, and past [`IVAL_LOG`] the
    /// oldest (a table that missed one starts over).
    ival_log: VecDeque<u64>,
    ival_base: u64,
    /// `ival_base` + the log's length, read without the lock ([`Jit::fresh`]).
    ivals: Arc<AtomicU64>,
    /// Flushes (and `IC IALLU`s) so far: each starts the slots over.
    epoch: u64,
    /// The modules installed since then, in order; and how many of them
    /// have their bytes dropped (every table has taken them, or [`HELD_MAX`]
    /// dropped them).
    log: Vec<Logged>,
    freed: usize,
    /// The next module's number for the host's compile worker (from 1; 0:
    /// the host took none, so a table installs it at once), and the word
    /// the worker sets to the number up to which it has compiled them all
    /// (docs/jit.md "Sharing": a table installs a module only then, from
    /// V8's cache, and interprets its blocks meanwhile).
    seq: u32,
    ready: Arc<AtomicU32>,
    /// Each table's progress, by [`Table::id`].
    tables: Vec<Seen>,
    /// The table index of slot 0 (the transfer cache's miss function for EL0;
    /// EL1's follows), once a table has installed it: the same in every
    /// table, as is every slot's.
    xmiss: Option<u32>,
    /// What the host reads of the cache without its lock, and its limit ([`Gauge`]).
    gauge: Arc<Gauge>,
    /// A limit the host stores while [`Cache::plan`] runs (the race of a
    /// tier-up's check and its install, which tests can't time otherwise).
    #[cfg(test)]
    limit_at_plan: Option<u64>,
}

/// The cache's state for the host, read without the lock (`vm_jit_gauge`,
/// ABI 45; docs/jit.md "The page's memory signal"): words [`G_LIVE_BYTES`],
/// [`G_LIVE_MODULES`], [`G_BUDGET`], [`G_EPOCHS`], and [`G_LIMIT`], which the
/// host writes.
#[repr(C)]
#[derive(Default)]
pub struct Gauge(pub [AtomicU64; GAUGE_WORDS]);
pub const GAUGE_WORDS: usize = 8;
/// The wasm bytes and the modules installed since the last flush: what V8
/// holds code and metadata for (until its GC collects a flushed epoch's).
pub const G_LIVE_BYTES: usize = 0;
pub const G_LIVE_MODULES: usize = 1;
/// The byte budget now ([`Cache::budget`]).
pub const G_BUDGET: usize = 2;
/// Flushes and `IC IALLU`s so far.
pub const G_EPOCHS: usize = 3;
/// The host's limit on the budget, bytes (0: none; never below
/// [`MIN_LIMIT`]): the page sets it when its memory signal says the device is
/// short of memory, and the cache flushes at it.
pub const G_LIMIT: usize = 4;
/// The least budget the host's limit leaves.
pub const MIN_LIMIT: u64 = 16 << 20;
/// (ABI 47) The block map's keys ([`MAP_KEYS`]), the bytes its table takes
/// in the core's heap (estimated from its capacity), and the module bytes
/// held for tables that haven't taken them ([`HELD_MAX`]).
pub const G_KEYS: usize = 5;
pub const G_KEY_BYTES: usize = 6;
pub const G_HELD: usize = 7;

/// A module installed since the last flush.
struct Logged {
    slot: u32,
    /// Its functions, and its number for the compile worker (0: none).
    n: u32,
    seq: u32,
    /// Emptied once every table has taken it (a table's [`Todo`] shares it
    /// until that table has installed it).
    bytes: Arc<[u8]>,
    /// The hot words of its loop heads compiled alone (their slots).
    tiers: Vec<u32>,
}

/// A table's progress, as the cache records it.
#[derive(Default)]
struct Seen {
    /// The modules of `Cache::log` it has installed.
    installed: usize,
    /// Keys dropped since it last caught up, for its jump cache (`all`: too
    /// many to list, the whole jump cache).
    dropped: Vec<u64>,
    all: bool,
    /// The entries of `Cache::ival_log` it has seen (an absolute index).
    ival: u64,
}

/// A loop region compiled for a head compiled alone: its table index, the
/// head's hot word, and the hot words of members that stop counting.
struct Tier {
    idx: u32,
    word: u32,
    quiet: Vec<u32>,
}

impl Cache {
    pub fn new(cfg: Config) -> Cache {
        assert!(cfg.batch >= 1 && cfg.capacity >= cfg.batch + MISS_SLOTS);
        Cache {
            cfg,
            features: crate::cpu::FEATURES,
            map: HashMap::default(),
            pages: PageIndex::default(),
            linkers: HashMap::default(),
            spans: HashMap::default(),
            orphans: HashMap::default(),
            copied: HashMap::default(),
            refiled: Arc::new(AtomicU64::new(0)),
            tiers: HashMap::default(),
            pending: Vec::new(),
            tierq: Vec::new(),
            pending_steps: 0,
            batch: 0,
            next: MISS_SLOTS,
            held: 0,
            added: 0,
            map_full: 0,
            live_bytes: 0,
            threshold: cfg.threshold,
            floor: cfg.threshold,
            off: false,
            tolerant: false,
            ram: None,
            drops: Arc::new(AtomicU64::new(1)),
            ival_log: VecDeque::new(),
            ival_base: 0,
            ivals: Arc::new(AtomicU64::new(0)),
            epoch: 0,
            log: Vec::new(),
            freed: 0,
            seq: 1,
            ready: Arc::new(AtomicU32::new(0)),
            tables: Vec::new(),
            xmiss: None,
            gauge: Arc::new(Gauge::default()),
            #[cfg(test)]
            limit_at_plan: None,
        }
        .gauged()
    }

    /// The byte budget: the configured one, or the host's limit when that is
    /// lower ([`G_LIMIT`]).
    fn budget(&self) -> u64 {
        match self.gauge.0[G_LIMIT].load(Ordering::Relaxed) {
            0 => self.cfg.max_bytes,
            l => l.max(MIN_LIMIT).min(self.cfg.max_bytes),
        }
    }

    /// Publishes the cache's state to its [`Gauge`].
    fn publish(&self) {
        let g = &self.gauge.0;
        g[G_LIVE_BYTES].store(self.live_bytes, Ordering::Relaxed);
        g[G_LIVE_MODULES].store(self.log.len() as u64, Ordering::Relaxed);
        g[G_BUDGET].store(self.budget(), Ordering::Relaxed);
        g[G_EPOCHS].store(self.epoch, Ordering::Relaxed);
        g[G_HELD].store(self.held, Ordering::Relaxed);
        self.publish_keys();
    }

    /// The block map's words of the [`Gauge`].
    fn publish_keys(&self) {
        let g = &self.gauge.0;
        g[G_KEYS].store(self.map.len() as u64, Ordering::Relaxed);
        g[G_KEY_BYTES].store(self.map_bytes(), Ordering::Relaxed);
    }

    /// The bytes the block map's table and its page index take.
    fn map_bytes(&self) -> u64 {
        table_bytes(
            self.map_full.max(self.map.capacity()),
            size_of::<(u64, Info)>(),
        ) + self.pages.bytes()
    }

    /// Before `key` joins the block map (a miss, from the dispatcher: it
    /// may flush): a prune at [`MAP_KEYS`], and room for the key in the
    /// table and the page index. If the heap has no room, the cache flushes
    /// and frees its maps whole ([`Cache::rescue`]).
    fn room(&mut self, key: u64, s: &mut Stats) {
        // `capacity` is the keys it holds now plus the room left before it
        // grows (tombstones take room). With none left hashbrown rehashes in
        // place while the keys are at most half the table's
        // (`reserve_rehash`), and past that doubles it: with the table at
        // MAP_BUCKETS (it has held more than half of them) and half its keys
        // in it, it prunes. A smaller table full at that count grows to them.
        let (n, half) = (self.map.len(), grows_past(MAP_KEYS));
        if n >= MAP_KEYS || self.map.capacity() == n && n >= half && self.map_full > half {
            self.prune(s);
        }
        if self.map.try_reserve(1).is_err() || self.pages.reserve(key).is_err() {
            self.rescue(s);
        }
        self.map_full = self.map_full.max(self.map.capacity());
    }

    /// The block map's clock: keys added to it, in units of
    /// 2^[`TICK_SHIFT`] (wrapping).
    fn tick(&self) -> u16 {
        (self.added >> TICK_SHIFT) as u16
    }

    /// Drops the keys nothing needs ([`Info::needed`]) but those reported in
    /// the last [`RECENT_TICKS`], and those counted [`KEEP_HITS`] times
    /// reported in the last [`WARM_TICKS`]; if that leaves more than half of
    /// [`MAP_KEYS`], only the needed and the recent ones; then only the
    /// needed ones; and flushes if even that does. Then rehashes the map's
    /// table in place (it keeps its buckets), and drops what the page index
    /// and the links hold of the keys gone (their tables kept too: a prune
    /// allocates nothing). A pruned key that runs again counts from what its
    /// decoded blocks counted since they last reported it (at most a
    /// report's quota, [`interp::block::REPORT_IDLE`]).
    fn prune(&mut self, s: &mut Stats) {
        let t0 = now_ns();
        self.prune_keys(s);
        s.prune_ns += now_ns().saturating_sub(t0);
    }

    /// [`Cache::prune`] without its clock.
    fn prune_keys(&mut self, s: &mut Stats) {
        let tick = self.tick();
        let since = move |i: &Info| tick.wrapping_sub(i.age);
        self.map.retain(|_, i| {
            let d = since(i);
            // What it keeps is at most WARM_TICKS old from here, so a long
            // time to the next prune can't wrap it back to recent.
            i.age = tick.wrapping_sub(d.min(WARM_TICKS));
            i.needed() || d < RECENT_TICKS || i.hits >= KEEP_HITS && d < WARM_TICKS
        });
        if self.map.len() > MAP_KEYS / 2 {
            self.map
                .retain(|_, i| i.needed() || since(i) < RECENT_TICKS);
        }
        if self.map.len() > MAP_KEYS / 2 {
            self.map.retain(|_, i| i.needed());
        }
        s.prunes += 1;
        if self.map.len() > MAP_KEYS / 2 {
            self.flush(s);
            return;
        }
        // The table stays: rebuilt to fit, the keys growing back doubled it
        // again with the heap near its mark, the old table and the new one
        // live together (PERF loop 40). A prune comes with it at 2^20
        // buckets ([`Cache::room`]), full, so the retains left tombstones
        // where the keys were, which lengthen every probe and leave no room:
        // a reserve of the room past them, if that's at most half the
        // table's, rehashes it in place (hashbrown's `reserve_rehash`).
        let cap = self.map.capacity();
        if cap < grows_past(MAP_KEYS) && self.map.try_reserve(cap - self.map.len() + 1).is_err() {
            self.rescue(s);
            return;
        }
        self.map_full = self.map_full.max(self.map.capacity());
        let map = &self.map;
        self.pages.retain(|k| map.contains_key(&k));
        self.linkers.retain(|k, _| map.contains_key(k));
        self.publish();
    }

    /// The heap had no room for the block map to grow: a flush, and the
    /// cache's maps freed whole (a flush keeps their tables), so the next
    /// key finds room (counted in `s`).
    #[cold]
    #[inline(never)]
    fn rescue(&mut self, s: &mut Stats) {
        self.flush(s);
        self.map = Map::default();
        self.map_full = 0;
        self.pages = PageIndex::default();
        self.linkers = Map::default();
        self.spans = Map::default();
        self.orphans = Map::default();
        self.copied = Map::default();
        self.tiers = Map::default();
        self.log = Vec::new();
        s.rescues += 1;
        s.map_rescues += 1;
        self.publish();
    }

    /// Drops the oldest logged modules' bytes while more than [`HELD_MAX`]
    /// are held (never the newest): a table that hasn't taken one by then
    /// is lagging ([`Table::sync`]).
    fn shed(&mut self) {
        while self.held > HELD_MAX && self.freed + 1 < self.log.len() {
            let l = &mut self.log[self.freed];
            self.held -= l.bytes.len() as u64;
            l.bytes = Arc::from([]);
            self.freed += 1;
        }
    }

    fn gauged(self) -> Cache {
        self.publish();
        self
    }

    /// `n` consecutive slots for a module; flushes the cache first if they
    /// don't fit or the modules' bytes reached `budget` (counted in `s`).
    /// `budget` is [`Cache::budget`] read once by the caller, which checked
    /// room against it when it mustn't flush ([`Cache::tier_up`]): the host
    /// may lower its limit meanwhile, and a second read would flush under
    /// the JIT code that's running.
    fn alloc(&mut self, n: u32, budget: u64, s: &mut Stats) -> u32 {
        if self.next + n > self.cfg.capacity || self.live_bytes >= budget {
            self.flush(s);
        }
        self.next += n;
        self.next - n
    }

    /// Drops every block (their slots are reused; the modules are left to the
    /// GC) and the pending batch.
    pub fn flush(&mut self, s: &mut Stats) {
        self.drop_all();
        s.flushes += 1;
        if self.cfg.threshold_max > self.cfg.threshold {
            self.floor = self.floor.saturating_mul(2).min(self.cfg.threshold_max);
            self.retune();
        }
    }

    /// The compile threshold for the cache's pressure: `floor` (the
    /// configured threshold, doubled at each flush up to `threshold_max`)
    /// while the modules' bytes are under [`PRESSURE_KNEE`] eighths of the
    /// budget, doubled at each eighth past that, up to `threshold_max`. So
    /// code that fits is compiled early, and a working set that doesn't fit
    /// fills the budget's rest with code that runs more often.
    fn retune(&mut self) {
        let max = self.cfg.threshold_max;
        if max <= self.cfg.threshold {
            return;
        }
        let eighths = self.live_bytes / (self.cfg.max_bytes / 8).max(1);
        let shift = eighths.saturating_sub(PRESSURE_KNEE).min(31) as u32;
        self.threshold = self.floor.checked_shl(shift).unwrap_or(max).min(max);
    }

    fn drop_all(&mut self) {
        self.drops.fetch_add(1, Ordering::Relaxed);
        self.map.clear();
        self.pages.clear();
        self.linkers.clear();
        self.spans.clear();
        self.orphans.clear();
        self.copied.clear();
        self.tiers.clear();
        self.pending.clear();
        self.tierq.clear();
        self.pending_steps = 0;
        self.batch += 1;
        self.next = MISS_SLOTS;
        self.live_bytes = 0;
        self.retune();
        self.epoch += 1;
        self.log.clear();
        (self.freed, self.held) = (0, 0);
        for t in &mut self.tables {
            *t = Seen {
                ival: t.ival,
                ..Seen::default()
            };
        }
        self.publish();
    }

    /// `IC IVAU` on `pa` drops the blocks of its page; `IC IALLU` (`u64::MAX`)
    /// all of them (counted in `s`).
    pub fn invalidate(&mut self, pa: u64, s: &mut Stats) {
        self.ival_log
            .push_back(if pa == u64::MAX { pa } else { pa >> 12 });
        if self.ival_log.len() > IVAL_LOG {
            self.ival_log.pop_front();
            self.ival_base += 1;
        }
        let end = self.ival_base + self.ival_log.len() as u64;
        self.ivals.store(end, Ordering::Relaxed);
        // The checker's copies go only with a drop (`drops` moves): an IC on a
        // page without code changes none of its words.
        if pa == u64::MAX {
            self.copied.clear();
            self.drop_all();
        } else if let Some(mut keys) = self.pages.take(pa >> 12) {
            self.copied.clear();
            // With the blocks that chain to them, transitively: their code
            // calls the dropped functions directly.
            let mut gone = Vec::with_capacity(keys.len());
            while let Some(k) = keys.pop() {
                self.map.remove(&k);
                self.spans.remove(&k);
                for m in self.orphans.remove(&k).unwrap_or_default() {
                    if let Some(ws) = self.spans.get_mut(&m) {
                        ws.retain(|w| w.head != k);
                        if ws.is_empty() {
                            self.spans.remove(&m);
                        }
                    }
                }
                self.tiers.remove(&k);
                gone.push(k);
                keys.extend(self.linkers.remove(&k).unwrap_or_default());
            }
            // Then the tables and the pending batch once, not once a key.
            gone.sort_unstable();
            gone.dedup();
            for t in self.tables.iter_mut().filter(|t| !t.all) {
                if t.dropped.len() + gone.len() <= JC / 16 {
                    t.dropped.extend_from_slice(&gone);
                } else {
                    (t.all, t.dropped) = (true, Vec::new());
                }
            }
            if !self.pending.is_empty() {
                self.pending.retain(|p| gone.binary_search(&p.0).is_err());
            }
            self.publish_keys();
        } else {
            return;
        }
        self.drops.fetch_add(1, Ordering::Relaxed);
        s.invalidations += 1;
    }

    /// The entry for `key`, created (and filed under its page) if new.
    fn info(&mut self, key: u64, len: impl FnOnce() -> u32) -> &mut Info {
        info(&mut self.map, &mut self.pages, key, len)
    }

    /// The entry for member `m` of an installed region (`len` micro-ops),
    /// `None` if it's new and the map has no room for it: an install files
    /// it outside [`Cache::room`] and may not prune or flush (`tier_up` runs
    /// inside JIT code), so a key that would double the table past
    /// [`MAP_BUCKETS`] (`room`'s rule), or that the heap has no room for,
    /// isn't filed: its block runs interpreted until it's compiled as a head,
    /// and the regions of its module that call it at its entry become linkers
    /// of its region's head ([`Cache::file`]).
    fn entry(&mut self, m: u64, len: u32) -> Option<&mut Info> {
        if !self.map.contains_key(&m) {
            let (n, half) = (self.map.len(), grows_past(MAP_KEYS));
            if self.map.capacity() == n && n >= half && self.map_full > half
                || self.map.try_reserve(1).is_err()
                || self.pages.reserve(m).is_err()
            {
                return None;
            }
            self.map_full = self.map_full.max(self.map.capacity());
        }
        Some(self.info(m, || len))
    }

    /// Files compiled block `from` among the linkers of `to`. An IC drops
    /// the list of each key it drops, not the key from the lists it's in, and
    /// a block compiled again files itself again: so a list about to grow
    /// first drops its keys no longer compiled and its repeats, and grows
    /// only if that leaves it more than half full (each such pass is paid
    /// for by at least half as many pushes).
    fn link(&mut self, to: u64, from: u64) {
        let l = self.linkers.entry(to).or_default();
        if l.len() == l.capacity() && !l.is_empty() {
            let map = &self.map;
            l.retain(|k| map.get(k).is_some_and(|i| i.idx != 0));
            l.sort_unstable();
            l.dedup();
            if l.len() > l.capacity() / 2 {
                l.reserve(l.capacity());
            }
        }
        l.push(from);
    }

    /// The stale-code checker at a region's entry: all its blocks' words.
    /// False for a stale block in a tolerant cache (counted in `s`); a stale
    /// block in any other panics. A block another vCPU's IC dropped since this
    /// one's table caught up passes: running it is legal until this vCPU's
    /// own context synchronization (a tolerant cache's window).
    /// The stale-code checker's hash of the words now at `spans`.
    fn hash(spans: &[(u64, u32)], mem: &Mem) -> u64 {
        let words: Vec<u32> = spans
            .iter()
            .flat_map(|&(pa, n)| block::read(mem, pa, n as usize))
            .collect();
        block::hash(&words)
    }

    fn check(&mut self, key: u64, mem: &Mem, s: &mut Stats) -> bool {
        if self.tolerant && !self.spans.contains_key(&key) {
            return true;
        }
        if Words::fresh(&self.spans[&key], mem) {
            return true;
        }
        assert!(
            self.tolerant,
            "stale JIT block at PA {:#x}: its code changed without an IC",
            key & !3
        );
        s.stale += 1;
        false
    }

    /// Not in table `t`'s jump cache (which has caught up): look it up, count
    /// `n` dispatches (the ones its decoded block counted since it last
    /// reported, and this one), queue it and emit the batch when due. Also
    /// returns how many dispatches its decoded block may count before it
    /// reports again: at most [`interp::block::REPORT`], and none past the
    /// threshold, so the block joins the batch at the dispatch that reaches
    /// it (as the blocks a forward region takes from the batch did when every
    /// dispatch reported: counting 16 at a time scattered them over batches,
    /// and Alpine's boot made 30% more, smaller regions and ran 8% slower).
    fn miss(
        &mut self,
        t: &mut Table,
        key: u64,
        va: u64,
        mem: &Mem,
        n: u32,
        len: Option<u32>,
    ) -> (Result<(u32, u32), u32>, u32) {
        if !self.map.contains_key(&key) {
            self.room(key, &mut t.stats);
        }
        let (keys, tick) = (self.map.len(), self.tick());
        let info = info(&mut self.map, &mut self.pages, key, || {
            len.unwrap_or_else(|| block::form(mem, key & !3).len() as u32)
        });
        info.age = tick;
        if info.idx == 0 && !self.off && info.len > 0 {
            info.hits = info.hits.saturating_add(n.min(u16::MAX as u32) as u16);
            if info.hits as u32 > self.threshold && !info.queued {
                info.queued = true;
                self.pending.push((key, va));
            } else if info.queued {
                self.pending_steps += info.len as u64 * n as u64;
            }
            self.emit_if_due(t, mem);
        }
        if keys != self.map.len() {
            self.added += 1;
            self.publish_keys();
        }
        // A cache that never compiles (no JIT, or `jit` 4's threshold) needs
        // no counts: its blocks report as rarely as a slot counts.
        let report = if self.off || self.threshold == u32::MAX {
            interp::block::REPORT_IDLE
        } else {
            interp::block::REPORT
        };
        match self.map.get(&key) {
            // The jump cache gets it once the table has installed it ([`Jit::miss`]).
            Some(&Info { idx, len, .. }) if idx != 0 => (Ok((idx, len as u32)), report),
            // Past `warm` (what a forward region's members need the cache to
            // have seen), up to the threshold in one report, at most a slot's
            // quota: the counts in between change nothing the cache decides.
            Some(i) if !i.queued && !self.off => (
                Err(i.len.max(1) as u32),
                if (i.hits as u32) < self.cfg.warm.max(report) {
                    report
                } else {
                    interp::block::REPORT_IDLE
                }
                .min(self.threshold.saturating_sub(i.hits as u32)),
            ),
            Some(i) => (Err(i.len.max(1) as u32), report),
            None => (Err(1), 0), // flushed by the emit
        }
    }

    /// Emits the pending batch when it's full, its blocks have run
    /// [`BATCH_STEPS`] interpreted, or it has waited [`BATCH_TIMEOUT`] (by
    /// table `t`'s clock), into `t`.
    fn emit_if_due(&mut self, t: &mut Table, mem: &Mem) {
        if self.due(t) {
            self.emit_batch(t, mem, self.budget());
        }
    }

    /// Whether the pending batch (with the loop regions waiting) is due, by
    /// table `t`'s clock.
    fn due(&mut self, t: &mut Table) -> bool {
        if self.pending.is_empty() && self.tierq.is_empty() {
            return false;
        }
        if t.since.0 != self.batch {
            t.since = (self.batch, t.clock);
        }
        self.pending.len() >= self.cfg.batch as usize
            || t.clock - t.since.1 >= BATCH_TIMEOUT
            || self.pending_steps >= BATCH_STEPS
    }

    /// Emits the pending batch and the loop regions waiting, into `t`.
    fn emit_batch(&mut self, t: &mut Table, mem: &Mem, budget: u64) {
        let ns = now_ns();
        // The loop regions that waited first, so each one's index is
        // the module's plus its place.
        let mut tiers = Vec::new();
        let mut regions = Vec::new();
        for (key, va) in core::mem::take(&mut self.tierq) {
            let Some(i) = self.map.get_mut(&key).filter(|i| i.tiering && i.word != 0) else {
                continue;
            };
            i.tiering = false;
            let word = i.word;
            // A head that a region taken already runs the loop of (its
            // members got hot while it waited) goes quiet.
            if i.covered {
                t.quiet(word);
                continue;
            }
            let r = self.region(key, va, mem);
            if r.blocks.len() < 2 {
                continue;
            }
            let inner = r.inner_free();
            for m in &inner {
                if let Some(i) = self.map.get_mut(m) {
                    i.covered = true;
                }
            }
            let quiet: Vec<u32> = inner
                .into_iter()
                .filter_map(|m| self.map.get(&m).map(|i| i.word).filter(|&w| w != 0))
                .collect();
            tiers.push((key, word, quiet));
            regions.push(r);
        }
        regions.extend(self.plan(mem));
        t.stats.plan_ns += now_ns().saturating_sub(ns);
        self.batch += 1;
        let Some(idx) = self.install(t, regions, mem, budget) else {
            return;
        };
        for (k, (key, word, quiet)) in tiers.into_iter().enumerate() {
            let idx = idx + k as u32;
            quiet.iter().for_each(|&w| t.quiet(w));
            t.redirect(word, idx, key);
            self.tiers.insert(key, Tier { idx, word, quiet });
            t.stats.tier_ups += 1;
        }
    }

    /// The pending batch as regions. A head whose region is a loop is
    /// compiled alone, with a hot word, until it's hot ([`Cache::tier_up`]).
    /// The other blocks are grouped into forward regions
    /// ([`block::forward`]): each takes the batch's blocks that static edges
    /// reach from it (loop heads apart), so a block is compiled once, as a
    /// head or as a member. A member where the head's page has it is an entry
    /// of its region's function ([`block::Region::entries`]): entered from
    /// elsewhere (a branch from outside its region, a return into it, the
    /// dispatcher after its region ran out of steps), it runs there. Any other
    /// member (in another page, or of a region with a `loop`) has no function
    /// of its own: entered from elsewhere, it is a block not compiled yet,
    /// counted from zero again and compiled as a head once that has happened
    /// often enough. An entry is never counted again, so it never heads a
    /// region of its own: a loop through another page whose head a forward
    /// region took as an entry stays without a `loop`, each lap a transfer to
    /// the entry (counted at ~0.2% of Firefox's pages session at most:
    /// docs/jit.md "Entries").
    fn plan(&mut self, mem: &Mem) -> Vec<block::Region> {
        #[cfg(test)]
        if let Some(l) = self.limit_at_plan.take() {
            self.gauge.0[G_LIMIT].store(l, Ordering::Relaxed);
        }
        let pending = core::mem::take(&mut self.pending);
        self.pending_steps = 0;
        let all = self.cfg.threshold == 0 && self.cfg.region_after == 0;
        let loops: Vec<block::Region> = pending
            .iter()
            .map(|&(key, va)| self.region(key, va, mem))
            .collect();
        // The batch's keys: a loop head, taken (a head, or a member of an
        // earlier region), or free to be a member.
        const FREE: u8 = 0;
        const LOOP: u8 = 1;
        const TAKEN: u8 = 2;
        let mut batch: Map<u8> = pending
            .iter()
            .zip(&loops)
            .map(|(p, r)| (p.0, if heads_loop(r) { LOOP } else { FREE }))
            .collect();
        // The batch's blocks by the VA they were seen at (and their regime
        // bits): how a region finds a successor in another page, whose key
        // isn't its own plus an offset. Another address space may have
        // another block at that VA: the edge checks the mapping when it runs.
        let at: Map<u64> = pending.iter().map(|&(k, va)| (va | k & 3, k)).collect();
        // Whether a block outside the batch heads a loop, once per block: a
        // walk asks again for every call it opens, and the batch's heads
        // share their successors.
        let loop_heads: core::cell::RefCell<Map<bool>> = Default::default();
        let mut regions = Vec::with_capacity(pending.len());
        for ((key, va), mut r) in pending.into_iter().zip(loops) {
            if batch[&key] == TAKEN {
                continue;
            }
            batch.insert(key, TAKEN);
            if r.blocks.len() > 1 {
                if self.cfg.region_after > 0 {
                    r.blocks.truncate(1);
                    r.tier = Some(0); // its word once it has a slot
                }
            } else if !r.blocks.is_empty() && !r.looped() {
                r = block::forward(mem, key, va, &|va, near| {
                    // With the MMU off a VA is its PA.
                    let flat = key & block::KEY_MMU == 0;
                    let k = match near {
                        Some(k) => k,
                        None if flat => va | key & 3,
                        None => *at.get(&(va | key & 3))?,
                    };
                    let free = match batch.get(&k) {
                        Some(&state) => state == FREE,
                        // Everything at once (the differential tests): any
                        // block in reach that heads no loop.
                        None => {
                            let warm = self.cfg.warm;
                            (all || warm > 0
                                && self.map.get(&k).is_some_and(|i| {
                                    i.idx == 0 && !i.queued && i.len > 0 && i.hits as u32 >= warm
                                }))
                                && !*loop_heads
                                    .borrow_mut()
                                    .entry(k)
                                    .or_insert_with(|| heads_loop(&self.region(k, 0, mem)))
                        }
                    };
                    free.then_some(k)
                });
                // (No blocks at all if another vCPU rewrote the head's code
                // since `loops` read it: parallel SMP.)
                for b in r.blocks.iter().skip(1) {
                    batch.insert(b.key, TAKEN);
                    if let Some(i) = self.map.get_mut(&b.key) {
                        (i.queued, i.hits) = (false, 0);
                    }
                }
            }
            if let Some(i) = self.map.get_mut(&key) {
                (i.queued, i.len) = (false, r.blocks.first().map_or(0, |b| b.words.len() as u8));
            }
            if !r.blocks.is_empty() {
                regions.push(r);
            }
        }
        regions
    }

    /// The region headed by `key`: its members are the blocks the dispatcher
    /// has seen (so they ran at least once); when everything is compiled at
    /// once (threshold 0 and regions at once: the forced mode of the
    /// differential tests), any. Not in JIT-stress: regions of every block in
    /// reach, compiled on every miss into a 4-block cache, ran its boots 42×
    /// slower than step 7 (kvm-unit-tests `gic active`: 522 s vs 12.5 s).
    fn region(&self, key: u64, va: u64, mem: &Mem) -> block::Region {
        let all = self.cfg.threshold == 0 && self.cfg.region_after == 0;
        let map = &self.map;
        block::region(mem, key, va, &|k| all || map.contains_key(&k))
    }

    /// A loop head compiled alone got hot in table `t` (`jit_hot`, which runs
    /// inside JIT code: never a flush here): finds its loop region compiled
    /// already (it got hot in another table first) and points the head's hot
    /// word in `t` at it, or queues the region for the next batch
    /// ([`Cache::emit_batch`], which points the word at it then), or (batch
    /// 1: JIT-stress, JIT-check, the forced mode) compiles it now.
    fn tier_up(&mut self, t: &mut Table, key: u64, va: u64, mem: &Mem) {
        // Read once: the room checked below is the room `alloc` finds,
        // whatever limit the host stores meanwhile.
        let budget = self.budget();
        if let Some(r) = self.tiers.get(&key) {
            r.quiet.iter().for_each(|&w| t.quiet(w));
            t.redirect(r.word, r.idx, key);
            return;
        }
        let Some(&Info {
            word,
            tiering,
            covered,
            ..
        }) = self.map.get(&key).filter(|i| i.word != 0)
        else {
            return;
        };
        if covered && self.cfg.batch > 1 {
            t.quiet(word);
            return;
        }
        if self.cfg.batch > 1 {
            // Its region goes with the next batch (V8's per-module cost:
            // docs/jit.md "Memory"), which it brings nearer. Meanwhile the
            // head counts again in every table that sees it hot, and finds
            // the region then.
            if !tiering {
                if self.region(key, va, mem).blocks.len() < 2 {
                    return;
                }
                self.map.get_mut(&key).expect("a head").tiering = true;
                self.tierq.push((key, va));
            }
            self.pending_steps += TIER_STEPS;
            t.rearm(word);
            // Never a flush here (JIT code is running): without room the
            // dispatcher's next miss emits it.
            let n = (self.pending.len() + self.tierq.len()) as u32;
            if self.due(t) && self.next + n <= self.cfg.capacity && self.live_bytes < budget {
                self.emit_batch(t, mem, budget);
            }
            return;
        }
        // Never a flush here: JIT code is running (the head's prologue), and
        // what it goes on to call must stay in the cache. Without room, the
        // head stays alone until the next flush drops it.
        let r = self.region(key, va, mem);
        if r.blocks.len() < 2 || self.next >= self.cfg.capacity || self.live_bytes >= budget {
            return;
        }
        // Members that are loop heads compiled alone stop counting: this
        // region runs their loop now, unless they head an inner loop (an
        // edge back to them leaves the region).
        let quiet: Vec<u32> = r
            .inner_free()
            .into_iter()
            .filter_map(|m| self.map.get(&m).map(|i| i.word).filter(|&w| w != 0))
            .collect();
        quiet.iter().for_each(|&w| t.quiet(w));
        // The pending batch goes along (a module fewer, V8's per-module cost:
        // docs/jit.md "Memory"), the region first so `idx` is its index.
        let mut regions = vec![r];
        if !self.pending.is_empty()
            && self.next + 1 + self.pending.len() as u32 <= self.cfg.capacity
        {
            let ns = now_ns();
            regions.extend(self.plan(mem));
            t.stats.plan_ns += now_ns().saturating_sub(ns);
            self.batch += 1;
        }
        let Some(idx) = self.install(t, regions, mem, budget) else {
            return;
        };
        t.redirect(word, idx, key);
        self.tiers.insert(key, Tier { idx, word, quiet });
        t.stats.tier_ups += 1;
    }

    /// Compiles `regions` into one module and logs it; the table index of its
    /// first function. Its slots flush the cache if they don't fit or the
    /// modules' bytes reached `budget` ([`Cache::alloc`]). Table `t` installs
    /// it after the lock is released ([`Jit::install`]: a compile in V8 under
    /// the lock would hold up every vCPU's misses). Counted in `t`.
    fn install(
        &mut self,
        t: &mut Table,
        mut regions: Vec<block::Region>,
        mem: &Mem,
        budget: u64,
    ) -> Option<u32> {
        let (base, phys) = mem.base();
        let ram = (base as usize, phys, mem.size());
        assert!(
            *self.ram.get_or_insert(ram) == ram,
            "a JIT vCPU runs on one RAM"
        );
        if regions.is_empty() {
            return None;
        }
        let n = regions.len() as u32;
        let slot = self.alloc(n, budget, &mut t.stats);
        t.miss_functions(self, mem);
        let xmiss = self.xmiss.filter(|_| !self.off)?;
        // A table index's bits above IDX_MASK hold an entry number (`ENTRY_SHIFT`).
        assert!(
            xmiss + slot + n <= IDX_MASK,
            "table index past {IDX_MASK:#x}"
        );
        let mut tiers = Vec::new();
        for (k, r) in regions.iter_mut().enumerate() {
            if r.tier.is_some() {
                let w = slot + k as u32;
                r.tier = Some(w);
                tiers.push(w);
            }
        }
        let map = &self.map;
        let compiled = |k| {
            map.get(&k)
                .filter(|i| i.idx != 0)
                .map(|i| (i.idx, i.len as u32))
        };
        let ns = now_ns();
        let block::Emitted {
            bytes,
            inl,
            links,
            counts,
            entries,
        } = block::module(
            &regions,
            mem,
            compiled,
            &self.cfg,
            true,
            self.features,
            Some(xmiss),
        );
        let ns = now_ns().saturating_sub(ns);
        (t.stats.emit_ns, t.stats.emit_locked_ns) =
            (t.stats.emit_ns + ns, t.stats.emit_locked_ns + ns);
        let len = bytes.len() as u64;
        let seq = self.seq;
        let seq = if compile(&bytes, seq, self.epoch as u32, &self.ready) {
            self.seq = seq.wrapping_add(1).max(1);
            seq
        } else {
            0
        };
        self.log.push(Logged {
            slot,
            n,
            seq,
            bytes: bytes.into(),
            tiers,
        });
        self.held += len;
        self.shed();
        let idx = xmiss + slot;
        self.live_bytes += len;
        self.retune();
        self.publish();
        let s = &mut t.stats;
        s.flags_stored += counts.flags_stored;
        s.flags_elided += counts.flags_elided;
        s.cond_direct += counts.cond_direct;
        s.cond_computed += counts.cond_computed;
        s.cond_memory += counts.cond_memory;
        (s.modules, s.blocks, s.bytes) = (s.modules + 1, s.blocks + n as u64, s.bytes + len);
        self.file(&regions, &inl, links, entries, idx, slot, &mut t.stats);
        Some(idx)
    }

    /// Files an installed module's regions, the first at table index `idx`
    /// (its hot words from `slot`): each head's and entry's [`Info`], the
    /// pages they go with, the blocks they link to (`links`: their code calls
    /// those functions directly) and the stale-code checker's words. Counted
    /// in `s`.
    #[allow(clippy::too_many_arguments)]
    fn file(
        &mut self,
        regions: &[block::Region],
        inl: &[u32],
        links: Vec<Vec<u64>>,
        entries: Vec<Vec<(u64, u32, u32)>>,
        idx: u32,
        slot: u32,
        s: &mut Stats,
    ) {
        let heads: Vec<u64> = regions.iter().map(|r| r.blocks[0].key).collect();
        // The entries the map had no room for, with their region's head.
        let mut unfiled = vec![];
        for (k, (((r, &inl), links), ents)) in
            regions.iter().zip(inl).zip(links).zip(entries).enumerate()
        {
            let size: u32 = r.blocks.iter().map(|b| b.words.len() as u32).sum();
            (s.inline, s.helpers) = (s.inline + inl as u64, s.helpers + (size - inl) as u64);
            s.region_blocks += r.blocks.len() as u64;
            s.back_edges += r.back_edges() as u64;
            let (key, len) = (r.blocks[0].key, r.blocks[0].words.len() as u32);
            let word = if r.tier.is_some() {
                slot + k as u32 + 1
            } else {
                0
            };
            let i = self.info(key, || 0);
            (i.idx, i.len, i.word) = (idx + k as u32, len as u8, word);
            // The stale-code checker's words for a way in at member `j`: its
            // own and every later member's, the ones it can reach (members
            // before it can't: an entry is in a region without a `loop`).
            let check = self.cfg.check;
            let from = |j: usize| {
                let bs = &r.blocks[j..];
                let words: Vec<u32> = bs.iter().flat_map(|b| b.words.iter().copied()).collect();
                let spans = bs.iter().map(|b| (b.key & !3, b.words.len() as u32));
                (block::hash(&words), spans.collect())
            };
            if check {
                self.add_words(key, key, from(0));
            }
            for t in links {
                self.link(t, key);
            }
            // The members it can be entered at go with it.
            for (m, e, mlen) in ents {
                // (One that heads a region of its own keeps its function.)
                if heads.contains(&m) {
                    continue;
                }
                let words = check
                    .then(|| r.blocks.iter().position(|b| b.key == m).map(from))
                    .flatten();
                let Some(i) = self.entry(m, mlen) else {
                    // The module's code calls it at its entry all the same,
                    // checked with its words until its region goes.
                    unfiled.push((m, key));
                    if let Some(w) = words
                        && self.add_words(m, key, w)
                    {
                        self.orphans.entry(key).or_default().push(m);
                    }
                    continue;
                };
                let at = (idx + k as u32) | e << ENTRY_SHIFT;
                (i.idx, i.len, i.word, i.queued) = (at, mlen as u8, 0, false);
                self.link(key, m);
                if let Some(w) = words {
                    self.add_words(m, key, w);
                }
            }
            // A region goes with any of its pages (`invalidate`).
            for b in r.blocks.iter().skip(1) {
                if (b.key ^ key) >> 12 != 0 {
                    self.pages.file_head(b.key >> 12, key);
                }
            }
        }
        // An entry not filed is no key of the map, which an IC drops with its
        // region, but the module's regions that call it at its entry (the
        // ones it lists as linkers) must go with that region: they become its
        // head's linkers.
        for (m, key) in unfiled {
            for from in self.linkers.remove(&m).unwrap_or_default() {
                self.link(key, from);
            }
        }
        // A member new to the map was filed outside [`Cache::room`]
        // ([`Cache::entry`]): its bound goes by the table's size.
        self.map_full = self.map_full.max(self.map.capacity());
    }

    /// Files the checker's words `(hash, spans)` for a function of region
    /// `head` entered as `key`, beside those of the functions filed under it
    /// already, and moves `refiled` when a vCPU copied what its check of the
    /// key found ([`Jit::check`]); false if they were filed already.
    fn add_words(&mut self, key: u64, head: u64, (hash, spans): (u64, Vec<(u64, u32)>)) -> bool {
        let w = Words { head, hash, spans };
        match self.spans.get_mut(&key) {
            Some(ws) if ws.contains(&w) => return false,
            Some(ws) => ws.push(w),
            None => drop(self.spans.insert(key, vec![w])),
        }
        if self.copied.remove(&key).is_some() {
            self.refiled.fetch_add(1, Ordering::Relaxed);
            self.copied.clear();
        }
        true
    }
}

/// The stale-code checker's words for a function entered at a key: the
/// region's head, the hash of the words it was compiled from, and its blocks
/// from the key on as (PA, length).
#[derive(Clone, PartialEq)]
struct Words {
    head: u64,
    hash: u64,
    spans: Vec<(u64, u32)>,
}

impl Words {
    /// Whether every function's words are still those it was compiled from.
    fn fresh(ws: &[Words], mem: &Mem) -> bool {
        ws.iter().all(|w| Cache::hash(&w.spans, mem) == w.hash)
    }
}

/// A vCPU's copy of what the stale-code checker found for a key
/// ([`Jit::checked`]).
enum Checked {
    /// It matched: these words, checked again without the lock.
    Words(Vec<Words>),
    /// Dropped since this vCPU's table caught up: it passes.
    Gone,
    /// Stale (a tolerant cache's, counted once): it fails.
    Stale,
}

/// A function table's side of the JIT: a thread's (each vCPU worker's in
/// parallel SMP; round-robin's one, which every vCPU uses). The modules of
/// the shared [`Cache`] it has installed, the jump cache and the hot words
/// its blocks read (through `State::jc` and `State::hot`, so a module's bytes
/// don't depend on the table), the helper calls and its own counts.
pub struct Table {
    /// Its index in `Cache::tables`.
    id: usize,
    /// The cache's (fixed).
    cfg: Config,
    jc: Box<[Jc; JC]>,
    /// The jump-cache entries filled since it was last cleared whole (up to
    /// `JC / 16`; more, and it's cleared whole): JIT-stress flushes every few
    /// compiles, and clearing all 65,536 entries each time was a fifth of an
    /// Alpine boot under it.
    jc_used: Vec<u32>,
    /// Every block of this epoch the cache has given it compiled (and it has
    /// installed), as (table index, length): a jump-cache miss for one of
    /// them needs no lock ([`Jit::miss`]). Caught up as the jump cache is.
    known: Map<(u32, u32)>,
    /// The most `known` has held with its room since its table was
    /// allocated: its whole table, tombstones too ([`Table::stats`]).
    known_full: usize,
    /// One hot word per slot ([`emit::tier_up`]).
    hot: Box<[u32]>,
    /// The cache's epoch its slots hold, how many of that epoch's
    /// modules it has installed, the cache's `drops` when it last caught up,
    /// and whether it has the transfer cache's miss functions (slots 0 and 1).
    epoch: u64,
    installed: usize,
    drops: u64,
    xmiss: bool,
    /// The miss functions' table index (slot 0's), once it has them.
    base: u32,
    /// Modules taken from the log under the lock and not installed yet
    /// ([`Jit::install`]), in order.
    todo: Vec<Todo>,
    /// The table index up to which this epoch's modules are installed: a
    /// block at or past it is interpreted here until it is ([`Jit::miss`]).
    limit: u32,
    /// Tier-up redirects (hot word, region, head) waiting for their region
    /// to be installed ([`Table::redirect`]).
    redirects: Vec<(u32, u32, u64)>,
    /// When the first module of `todo` was found not compiled yet, or not
    /// yet in the host (ns; 0: it wasn't).
    waiting: u64,
    /// The `seq` of the first module of `todo` when the host said it hasn't
    /// received the worker's compiled module yet (0: it didn't): asked again
    /// only after the vCPU has been out of the core ([`Jit::unpark`]), whose
    /// run ends early for it ([`Jit::park_exit`]).
    parked: u32,
    park_exit: bool,
    /// It lacks a module whose bytes the cache dropped ([`HELD_MAX`]), as of
    /// its last catch-up ([`Table::catch_up`]).
    lagging: bool,
    /// Helper calls by instruction class (step 10: the input to M6), and
    /// the last report of them ([`Table::helper_report`]).
    helper_ops: Vec<u64>,
    report: String,
    /// Steps dispatched so far (the batch timeout's clock), and the cache's
    /// pending batch and this clock when this table first saw it pending.
    clock: u64,
    since: (u64, u64),
    /// What this table's vCPUs ran and what it compiled, flushed and
    /// invalidated (`vm::Counters` sums the tables').
    pub stats: Stats,
    /// The blocks the dispatcher interprets, decoded (`interp::block`), and
    /// the entries of `Cache::ival_log` they have caught up with.
    dec: interp::block::Cache,
    ivals: u64,
}

impl Table {
    /// A new table of cache `c`, which it hasn't caught up with yet.
    fn new(c: &mut Cache) -> Table {
        c.tables.push(Seen {
            ival: c.ival_base + c.ival_log.len() as u64,
            ..Seen::default()
        });
        Table {
            id: c.tables.len() - 1,
            cfg: c.cfg,
            jc: vec![JC_EMPTY; JC]
                .into_boxed_slice()
                .try_into()
                .ok()
                .expect("JC entries"),
            jc_used: Vec::new(),
            known: Map::default(),
            known_full: 0,
            hot: vec![0; c.cfg.capacity as usize].into_boxed_slice(),
            epoch: c.epoch,
            installed: 0,
            drops: 0,
            xmiss: false,
            base: 0,
            todo: Vec::new(),
            parked: 0,
            park_exit: false,
            lagging: false,
            limit: 0,
            redirects: Vec::new(),
            waiting: 0,
            helper_ops: vec![0; crate::decode::Op::ALL.len()],
            report: String::new(),
            clock: 0,
            since: (u64::MAX, 0),
            stats: Stats::default(),
            dec: interp::block::Cache::new(c.cfg.decoded as usize),
            ivals: c.ival_base + c.ival_log.len() as u64,
        }
    }

    /// The transfer cache's miss functions, in slots 0 and 1 (once per table;
    /// two small functions, installed under the lock).
    fn miss_functions(&mut self, c: &mut Cache, mem: &Mem) {
        if self.xmiss || c.off {
            return;
        }
        match install(
            &block::miss_module(mem, c.cfg.check, c.cfg.pages, c.cfg.polled),
            0,
        ) {
            Some(i) => {
                let first = *c.xmiss.get_or_insert(i);
                assert_eq!(first, i, "slot 0 is the same table index in every table");
                (self.xmiss, self.base) = (true, i);
            }
            None => c.off = true,
        }
    }

    /// Catches up with cache `c` (under its lock): the miss functions, a new
    /// epoch's slots from the start (a flush: the jump cache is cleared), the
    /// keys dropped since (out of the jump cache), and the modules logged
    /// since, copied into `todo` for [`Jit::install`] to install in order
    /// once the lock is released (each may import the ones before it). Within
    /// an epoch this only adds functions in free slots, so JIT code may be
    /// running (`jit_hot`); across one it replaces them, so only the
    /// dispatcher calls it then.
    fn sync(&mut self, c: &mut Cache, mem: &Mem) {
        self.miss_functions(c, mem);
        let seen = &mut c.tables[self.id];
        if self.epoch != c.epoch || seen.all {
            if self.epoch != c.epoch {
                (self.epoch, self.installed) = (c.epoch, 0);
                (self.limit, self.waiting) = (0, 0);
                self.todo.clear();
                self.redirects.clear();
            }
            self.clear_jc();
            self.known.clear();
        } else {
            for k in seen.dropped.drain(..) {
                self.known.remove(&k);
                let e = &mut self.jc[jc_index(k)];
                if e.key == k {
                    *e = JC_EMPTY;
                }
            }
        }
        (seen.all, seen.dropped) = (false, Vec::new());
        // The decoded blocks of the pages invalidated since (all of them if
        // the log has dropped some this table hadn't seen).
        let end = c.ival_base + c.ival_log.len() as u64;
        if seen.ival < c.ival_base {
            self.dec.clear();
        } else {
            for &p in c.ival_log.range((seen.ival - c.ival_base) as usize..) {
                if p == u64::MAX {
                    self.dec.clear();
                } else {
                    self.dec.drop_page(p);
                }
            }
        }
        seen.ival = end;
        self.ivals = end;
        let oldest = c.tables.iter().map(|t| t.ival).min().unwrap_or(end);
        while c.ival_base < oldest {
            c.ival_log.pop_front();
            c.ival_base += 1;
        }
        // A table that hasn't taken a module whose bytes are gone
        // ([`HELD_MAX`]) can't install it, nor any after it (they may import
        // it): it interprets what's past its `limit` until its dispatcher
        // flushes the cache ([`Table::catch_up`]).
        self.lagging = self.installed < c.freed;
        if self.xmiss && !self.lagging {
            for l in &c.log[self.installed..] {
                self.todo.push(Todo {
                    slot: l.slot,
                    n: l.n,
                    seq: l.seq,
                    bytes: l.bytes.clone(),
                    tiers: l.tiers.clone(),
                });
            }
            self.installed = c.log.len();
        }
        c.tables[self.id].installed = self.installed;
        // The modules every table has taken: their bytes aren't needed again.
        let all = c.tables.iter().map(|t| t.installed).min().unwrap_or(0);
        for l in c.log.get_mut(c.freed..all).into_iter().flatten() {
            c.held -= l.bytes.len() as u64;
            l.bytes = Arc::from([]);
        }
        c.freed = c.freed.max(all);
        c.gauge.0[G_HELD].store(c.held, Ordering::Relaxed);
        self.drops = c.drops.load(Ordering::Relaxed);
    }

    /// [`Table::sync`] from the dispatcher (no JIT code on the stack): a
    /// table lagging behind the modules' bytes flushes the cache and starts
    /// the new epoch with the others (counted in its stats).
    fn catch_up(&mut self, c: &mut Cache, mem: &Mem) {
        self.sync(c, mem);
        if self.lagging {
            c.flush(&mut self.stats);
            self.stats.lag_flushes += 1;
            self.sync(c, mem);
        }
    }

    /// Installs the modules of `todo` that the compile worker has compiled
    /// (`ready`: up to which), in order (after [`Table::sync`], without the
    /// lock), and the tier-up redirects they complete. One it hasn't, after
    /// [`OVERDUE_NS`], installs anyway (it compiles here).
    fn install(&mut self, ready: u32) {
        let ns = now_ns();
        let mut k = self
            .todo
            .iter()
            .take_while(|m| reached(ready, m.seq))
            .count();
        let parked = self.parked != 0 && self.todo.first().is_some_and(|m| m.seq == self.parked);
        let mut overdue = false;
        if k < self.todo.len() || parked {
            if self.waiting == 0 {
                self.waiting = ns.max(1);
            } else if ns.saturating_sub(self.waiting) >= OVERDUE_NS {
                (k, overdue) = (self.todo.len(), true);
            }
        }
        if k == 0 || parked && !overdue {
            return;
        }
        let mut done = 0;
        for m in &self.todo[..k] {
            // The host takes the worker's compiled module, or compiles the
            // bytes itself (seq 0: no worker, or waited too long).
            let at = match install_seq(&m.bytes, m.slot, if overdue { 0 } else { m.seq }) {
                Err(NotYet) => {
                    self.parked = m.seq;
                    self.park_exit = true;
                    self.stats.parks += 1;
                    break;
                }
                Ok(at) => at,
            };
            if m.seq != 0 {
                if reached(ready, m.seq) && !overdue {
                    self.stats.worker_installs += 1;
                } else {
                    self.stats.overdue += 1;
                }
            }
            assert_eq!(
                at,
                Some(self.base + m.slot),
                "a module's slots are the same in every table"
            );
            for &w in &m.tiers {
                self.hot[w as usize] = self.cfg.region_after;
            }
            self.limit = self.base + m.slot + m.n;
            done += 1;
        }
        self.todo.drain(..done);
        if done == k {
            self.waiting = 0;
        }
        if done > 0 {
            self.redirected();
        }
        self.stats.compile_ns += now_ns() - ns;
    }

    /// Applies the waiting redirects whose regions are installed now.
    fn redirected(&mut self) {
        let (limit, mut redirects) = (self.limit, core::mem::take(&mut self.redirects));
        redirects.retain(|&(word, idx, key)| {
            if idx < limit {
                self.hot[word as usize - 1] = emit::REDIRECT | idx;
                self.repoint(key, idx);
            }
            idx >= limit
        });
        self.redirects = redirects;
    }

    /// Hot word `word - 1` redirects to the region at `idx` (a tier-up of
    /// head `key`), and the jump cache's entry for the head with it, once
    /// this table has installed the region.
    fn redirect(&mut self, word: u32, idx: u32, key: u64) {
        if idx < self.limit {
            self.hot[word as usize - 1] = emit::REDIRECT | idx;
            self.repoint(key, idx);
        } else {
            self.redirects.push((word, idx, key));
        }
    }

    fn clear_jc(&mut self) {
        if self.jc_used.len() < JC / 16 {
            for &i in &self.jc_used {
                self.jc[i as usize] = JC_EMPTY;
            }
        } else {
            self.jc.fill(JC_EMPTY);
        }
        self.jc_used.clear();
    }

    /// Puts a compiled block in the jump cache.
    fn fill(&mut self, key: u64, idx: u32, len: u32) {
        self.jc[jc_index(key)] = Jc { key, idx, len };
        if self.jc_used.len() < JC / 16 {
            self.jc_used.push(jc_index(key) as u32);
        }
    }

    /// The block at `key` is the function at `idx` now (a tier-up), if the
    /// jump cache has it.
    fn repoint(&mut self, key: u64, idx: u32) {
        let j = &mut self.jc[jc_index(key)];
        if j.key == key {
            j.idx = idx;
        }
    }

    /// Hot word `word - 1` counts [`REARM`] entries again, unless it
    /// redirects already (its head's region waits for a batch).
    fn rearm(&mut self, word: u32) {
        let h = &mut self.hot[word as usize - 1];
        if *h & emit::REDIRECT == 0 {
            *h = REARM;
        }
    }

    /// Hot word `word - 1` stops counting (its head's loop is in a region
    /// now), unless it redirects already: its region stays.
    fn quiet(&mut self, word: u32) {
        let h = &mut self.hot[word as usize - 1];
        if *h & emit::REDIRECT == 0 {
            *h = 0;
        }
    }

    /// Its counts, with what its maps take in the heap now.
    pub fn stats(&self) -> Stats {
        Stats {
            dec_bytes: self.dec.bytes(),
            known_bytes: table_bytes(
                self.known_full.max(self.known.capacity()),
                size_of::<(u64, (u32, u32))>(),
            ),
            ..self.stats
        }
    }

    /// The jump cache and the hot words, for `State::jc` and `State::hot`.
    fn ptrs(&mut self) -> (*mut Jc, *mut u32) {
        (self.jc.as_mut_ptr(), self.hot.as_mut_ptr())
    }

    /// The helper calls so far by instruction class, most frequent first,
    /// one `<Op> <calls>` per line, NUL-terminated.
    pub fn helper_report(&mut self) -> *const u8 {
        let mut ops: Vec<(u64, crate::decode::Op)> = self
            .helper_ops
            .iter()
            .zip(crate::decode::Op::ALL)
            .filter(|(n, _)| **n != 0)
            .map(|(&n, op)| (n, op))
            .collect();
        ops.sort_by_key(|a| core::cmp::Reverse(a.0));
        self.report = ops.iter().map(|(n, op)| format!("{op:?} {n}\n")).collect();
        self.report.push('\0');
        self.report.as_ptr()
    }
}

/// A vCPU's JIT (`State::cache`): a table and the cache it shares. A VM has
/// one cache; round-robin SMP has one table, which moves between its vCPUs
/// with this, and parallel SMP a table per vCPU ([`Jit::join`]).
pub struct Jit {
    pub table: Table,
    cache: Arc<Lock<Cache>>,
    /// The cache's `drops`, `ivals` and `ready`, read without its lock.
    drops: Arc<AtomicU64>,
    ivals: Arc<AtomicU64>,
    ready: Arc<AtomicU32>,
    gauge: Arc<Gauge>,
    /// The cache's `refiled`, read without its lock.
    refiled: Arc<AtomicU64>,
    /// A tier-up in JIT code caught the table up with drops or invalidations
    /// that the code on the vCPU's stack hasn't seen: behind until the
    /// dispatcher's [`Jit::sync`] ([`Jit::behind`]).
    hot_synced: bool,
    /// What the stale-code checker found for the keys this table checked
    /// (`Cache::spans`'s entries copied, or that the key was dropped or
    /// stale), good while the cache's `drops` and `refiled` are still
    /// `checked_at` (an IC that drops nothing changes no words): every check of a block that matches, or that was
    /// dropped or found stale already, runs without the cache's lock. Under
    /// the lock, a vCPU checking at every entry (a wait loop's back-edge)
    /// took it again before a waiter woke, and another vCPU checking long
    /// blocks waited tens of ms, its polls with it (#327).
    checked: Map<Checked>,
    checked_at: (u64, u64),
}

impl Jit {
    pub fn new(cache: Cache) -> Jit {
        let (drops, ivals, ready) = (
            cache.drops.clone(),
            cache.ivals.clone(),
            cache.ready.clone(),
        );
        let gauge = cache.gauge.clone();
        let refiled = cache.refiled.clone();
        let cache = Arc::new(Lock::new(cache));
        let table = Table::new(&mut cache.lock());
        Jit {
            table,
            cache,
            drops,
            ivals,
            ready,
            gauge,
            refiled,
            hot_synced: false,
            checked: Map::default(),
            checked_at: (0, 0),
        }
    }

    /// The cache's [`Gauge`]: its words, read without the lock.
    pub fn gauge(&self) -> *const u64 {
        self.gauge.0.as_ptr() as *const u64
    }

    /// `Config::polled`: its code polls the vCPU's stop word (parallel SMP).
    pub fn polled(&self) -> bool {
        self.table.cfg.polled
    }

    /// `Config::fma`, for what's compiled from now on.
    pub fn set_fma(&self, on: bool) {
        self.cache.lock().cfg.fma = on;
    }

    /// `cpu::FEATURE_PARALLEL` in the features compiled code assumes, for what's
    /// compiled from now on (user-mode vCPUs: `jit_parallel`).
    pub fn set_parallel(&self, on: bool) {
        let mut c = self.cache.lock();
        c.features = c.features & !crate::cpu::FEATURE_PARALLEL
            | if on { crate::cpu::FEATURE_PARALLEL } else { 0 };
    }

    /// The code cache's byte budget (`Config::max_bytes`).
    pub fn max_bytes(&self) -> u64 {
        self.cache.lock().cfg.max_bytes
    }

    /// Another table on the same cache (another thread's).
    pub fn join(&self) -> Jit {
        Jit {
            table: Table::new(&mut self.cache.lock()),
            cache: self.cache.clone(),
            drops: self.drops.clone(),
            ivals: self.ivals.clone(),
            ready: self.ready.clone(),
            gauge: self.gauge.clone(),
            refiled: self.refiled.clone(),
            hot_synced: false,
            checked: Map::default(),
            checked_at: (0, 0),
        }
    }

    /// The compiled block for `key` as (table index, length), or else how many
    /// instructions to interpret: the would-be block's length, so the next
    /// lookup is at a block start again (0: its decoded block, which counted
    /// this dispatch; the cache hears of it later).
    #[inline(always)]
    fn enter(&mut self, key: u64, va: u64, mem: &Mem) -> Result<(u32, u32), u32> {
        let j = self.table.jc[jc_index(key)];
        if j.key == key {
            return Ok((j.idx, j.len));
        }
        if self.table.dec.count(key) {
            return Err(0);
        }
        self.miss(key, va, mem)
    }

    #[inline(never)]
    fn miss(&mut self, key: u64, va: u64, mem: &Mem) -> Result<(u32, u32), u32> {
        // A block new to this table is decoded now, outside the lock, and its
        // length spares the cache forming it (only a block decoded now: one
        // decoded earlier may be from words an IC has dropped since).
        //
        // Two answers need no lock: a key with no instructions (never
        // compiled; the cache was told when the table first decoded it), and
        // a block the cache gave this table compiled, which it has installed
        // (`Table::known`, dropped as the jump cache's entries are). The
        // decoded block of a compiled one counts nothing more: its next
        // jump-cache miss comes back here.
        //
        // Nor does a miss wait for the lock when another table holds it
        // (parallel SMP): nothing here needs the cache's answer now, so the
        // block runs interpreted (its decoded block keeps what it counted)
        // and its next dispatch asks again. The waits had come to sit behind
        // a table emitting a module, a millisecond or more.
        if self.table.dec.empty(key) {
            return Err(1);
        }
        let len = self.table.dec.decode(key, mem);
        if len.is_none()
            && let Some(&(idx, n)) = self.table.known.get(&key)
        {
            self.table.dec.counted(key);
            self.table.dec.quota(key, 0);
            self.table.fill(key, idx, n);
            return Ok((idx, n));
        }
        let mut c = if Arc::strong_count(&self.cache) > 1 {
            let Some(c) = self.cache.try_lock() else {
                self.table.stats.lock_skipped += 1;
                return Err(len.unwrap_or(1));
            };
            self.table.stats.locks += 1;
            c
        } else {
            // One table (round-robin, Node's deterministic runs): no other
            // thread takes the lock, and the run stays exactly the same.
            lock(&self.cache, &mut self.table.stats)
        };
        // The table catches up after the miss, which may have compiled (or
        // flushed): an entry it fills now and a catch-up then clears is only
        // a later miss. What it returns is installed before any block runs.
        let n = self.table.dec.counted(key) + 1;
        let (r, quota) = c.miss(&mut self.table, key, va, mem, n, len);
        self.table.dec.quota(key, quota);
        self.table.catch_up(&mut c, mem);
        drop(c);
        self.install();
        match r {
            Ok((idx, len)) if idx & IDX_MASK < self.table.limit => {
                let t = &mut self.table;
                if t.known.try_reserve(1).is_err() {
                    // No room in the heap: it starts over (a clear keeps its table).
                    (t.known, t.known_full) = (Map::default(), 0);
                    t.stats.rescues += 1;
                }
                t.known.insert(key, (idx, len));
                t.known_full = t.known_full.max(t.known.capacity());
                self.table.dec.quota(key, 0);
                self.table.fill(key, idx, len);
                Ok((idx, len))
            }
            // Compiled, and not installed here yet: interpreted meanwhile.
            Ok((_, len)) => Err(len.max(1)),
            Err(n) => Err(n),
        }
    }

    /// The vCPU has been out of the core (its host's event loop may have
    /// delivered the module the table is parked on): asks the host again.
    pub fn unpark(&mut self) {
        self.table.parked = 0;
    }

    /// Whether the table parked on a module since this last said so: the
    /// run returns to the host, which goes through its event loop
    /// (`web/vcpu-worker.ts`), where the worker's compiled module arrives.
    pub fn park_exit(&mut self) -> bool {
        let p = core::mem::take(&mut self.table.park_exit);
        self.table.stats.park_exits += p as u64;
        p
    }

    /// Installs what the table took from the log and the compile worker
    /// has compiled, outside the lock.
    fn install(&mut self) {
        if !self.table.todo.is_empty() {
            self.table.install(self.ready.load(Ordering::Acquire));
        }
    }

    /// Catches up with the cache if it dropped blocks or an IC invalidated
    /// a page since (before a block runs, from the dispatcher only:
    /// [`Table::sync`]).
    #[inline(always)]
    fn fresh(&mut self, mem: &Mem) {
        if self.behind() {
            self.sync(mem);
        } else if let Some(m) = self.table.todo.first()
            && reached(self.ready.load(Ordering::Acquire), m.seq)
        {
            self.install();
        }
    }

    /// Whether the cache dropped blocks (a flush, another vCPU's IC) that this
    /// table hasn't caught up with: its links, jump cache and transfer cache may
    /// still reach them until the dispatcher's [`Jit::fresh`]. A catch-up
    /// inside JIT code ([`Jit::tier_up`]) leaves it behind too: the callers'
    /// continuations in host frames and the transfer cache still have the old.
    pub fn behind(&self) -> bool {
        self.hot_synced
            || self.drops.load(Ordering::Relaxed) != self.table.drops
            || self.ivals.load(Ordering::Relaxed) != self.table.ivals
    }

    #[inline(never)]
    fn sync(&mut self, mem: &Mem) {
        self.hot_synced = false;
        let mut c = lock(&self.cache, &mut self.table.stats);
        self.table.catch_up(&mut c, mem);
        drop(c);
        self.install();
    }

    /// [`Cache::invalidate`].
    pub fn invalidate(&mut self, pa: u64) {
        lock(&self.cache, &mut self.table.stats).invalidate(pa, &mut self.table.stats);
    }

    /// [`Cache::flush`], and this table's decoded blocks too (the code
    /// changed: `jit_flush`).
    pub fn flush(&mut self) {
        lock(&self.cache, &mut self.table.stats).flush(&mut self.table.stats);
        self.table.dec.clear();
    }

    fn check(&mut self, key: u64, mem: &Mem) -> bool {
        let at = (
            self.drops.load(Ordering::Acquire),
            self.refiled.load(Ordering::Acquire),
        );
        if at != self.checked_at {
            self.checked.clear();
            self.checked_at = at;
        }
        match self.checked.get(&key) {
            Some(Checked::Words(ws)) if Words::fresh(ws, mem) => return true,
            Some(Checked::Gone) => return true,
            Some(Checked::Stale) => return false,
            _ => {}
        }
        // Not copied yet, or changed: the cache's own check (it counts or
        // panics), and what it found copied. A drop or filing after `at` was
        // read clears it at the next check.
        let mut c = lock(&self.cache, &mut self.table.stats);
        let ok = c.check(key, mem, &mut self.table.stats);
        let found = match c.spans.get(&key) {
            _ if !ok => Checked::Stale,
            Some(ws) => Checked::Words(ws.clone()),
            None => Checked::Gone,
        };
        c.copied.insert(key, ());
        self.checked.insert(key, found);
        ok
    }

    /// [`Cache::tier_up`], unless this table's slots are an epoch behind
    /// (the cache flushed since its vCPU entered JIT code): the head stays
    /// alone until the next.
    fn tier_up(&mut self, key: u64, va: u64, mem: &Mem) {
        let mut c = lock(&self.cache, &mut self.table.stats);
        if self.table.epoch != c.epoch {
            return;
        }
        // The hot words it sets are read only when this returns, by then
        // with their region installed.
        c.tier_up(&mut self.table, key, va, mem);
        let seen = (self.table.drops, self.table.ivals);
        self.table.sync(&mut c, mem);
        self.hot_synced |= seen != (self.table.drops, self.table.ivals);
        drop(c);
        self.install();
    }
}

type Map<V> = HashMap<u64, V, BuildHasherDefault<KeyHasher>>;

/// The cache's lock, counted in `s` (and the wait, when another table holds it).
fn lock<'a>(c: &'a Lock<Cache>, s: &mut Stats) -> MutexGuard<'a, Cache> {
    s.locks += 1;
    if let Some(g) = c.try_lock() {
        return g;
    }
    let t = now_ns();
    let g = c.lock();
    s.lock_contended += 1;
    s.lock_wait_ns += now_ns().saturating_sub(t);
    g
}

/// Whether the head's region ([`Cache::region`]) is a loop, of several
/// blocks or of the head onto itself.
fn heads_loop(r: &block::Region) -> bool {
    r.blocks.len() > 1 || (r.blocks.len() == 1 && r.looped())
}

/// The keys past which a full hash table (std's: hashbrown's) that holds
/// `keys` grows instead of rehashing in place (half of what its buckets hold
/// at 7/8; at exactly that many, a full table half its size grows into it):
/// a map bounded to `keys` takes no more room in the heap if it doesn't grow
/// past them (tombstones fill a table too).
pub(crate) fn grows_past(keys: usize) -> usize {
    (keys * 8 / 7).next_power_of_two() / 16 * 7
}

/// The bytes a hash table of `cap` entries of `entry` bytes takes in the
/// heap (hashbrown's: 7/8 of its buckets usable, a control byte each).
pub(crate) fn table_bytes(cap: usize, entry: usize) -> u64 {
    let buckets = match cap as u64 {
        0 => 0,
        c if c < 8 => (c + 1).next_power_of_two(),
        c => (c * 8 / 7).next_power_of_two(),
    };
    buckets * (entry as u64 + 1)
}

/// The block map's keys by physical page, for `IC IVAU`: a page's own keys by
/// their bits 11:0 (the PA's offset and the regime bits: bits 63:12 are the
/// page), 2 bytes a key where whole keys took 8; and the regions filed under a
/// page other than their head's, by their heads' keys. Kept to the map's keys
/// by [`Cache::prune`]; between prunes a list may hold keys the map dropped.
#[derive(Default)]
struct PageIndex {
    own: Map<Vec<u16>>,
    heads: Map<Vec<u64>>,
    /// The lists' capacities in bytes.
    lists: u64,
    /// The most `own` and `heads` have held with their room since their
    /// tables were allocated: their whole tables, as `capacity` leaves out
    /// the tombstones of the pages taken.
    own_full: usize,
    heads_full: usize,
}

impl PageIndex {
    /// Room to file `key` without allocating (its page's entry and a place
    /// in its list), as [`PageIndex::file`] would allocate infallibly.
    fn reserve(&mut self, key: u64) -> Result<(), std::collections::TryReserveError> {
        self.own.try_reserve(1)?;
        self.own_full = self.own_full.max(self.own.capacity());
        let l = self.own.entry(key >> 12).or_default();
        let cap = l.capacity();
        l.try_reserve(1)?;
        self.lists += 2 * (l.capacity() - cap) as u64;
        Ok(())
    }

    /// Files a new key under its page.
    fn file(&mut self, key: u64) {
        let l = self.own.entry(key >> 12).or_default();
        // A key back after an IC of another page dropped it (as a linker) is
        // still in its page's list.
        let o = (key & 0xfff) as u16;
        if !l.contains(&o) {
            let cap = l.capacity();
            l.push(o);
            self.lists += 2 * (l.capacity() - cap) as u64;
        }
        self.own_full = self.own_full.max(self.own.capacity());
    }

    /// Files a region's head under another page the region covers.
    fn file_head(&mut self, page: u64, head: u64) {
        let l = self.heads.entry(page).or_default();
        if !l.contains(&head) {
            let cap = l.capacity();
            l.push(head);
            self.lists += 8 * (l.capacity() - cap) as u64;
        }
        self.heads_full = self.heads_full.max(self.heads.capacity());
    }

    /// Takes the keys filed under `page`: its own and the region heads.
    fn take(&mut self, page: u64) -> Option<Vec<u64>> {
        let own = self.own.remove(&page);
        let heads = self.heads.remove(&page);
        if own.is_none() && heads.is_none() {
            return None;
        }
        let own = own.unwrap_or_default();
        let mut keys = heads.unwrap_or_default();
        self.lists -= 2 * own.capacity() as u64 + 8 * keys.capacity() as u64;
        keys.extend(own.iter().map(|&o| page << 12 | o as u64));
        Some(keys)
    }

    /// Keeps the keys `keep` says, without duplicates, the lists shrunk to
    /// fit (in place: a reallocation down doesn't allocate) and the tables
    /// kept, so it allocates nothing ([`Cache::prune`]).
    fn retain(&mut self, keep: impl Fn(u64) -> bool) {
        let mut lists = 0;
        self.own.retain(|&page, l| {
            l.retain(|&o| keep(page << 12 | o as u64));
            l.sort_unstable();
            l.dedup();
            l.shrink_to_fit();
            lists += 2 * l.capacity() as u64;
            !l.is_empty()
        });
        self.heads.retain(|_, l| {
            l.retain(|&k| keep(k));
            l.sort_unstable();
            l.dedup();
            l.shrink_to_fit();
            lists += 8 * l.capacity() as u64;
            !l.is_empty()
        });
        self.lists = lists;
    }

    /// Empties it, keeping the tables.
    fn clear(&mut self) {
        self.own.clear();
        self.heads.clear();
        self.lists = 0;
    }

    /// The heap bytes it takes: the tables, the lists, and the allocator's
    /// 8 bytes a list.
    fn bytes(&self) -> u64 {
        let own = self.own_full.max(self.own.capacity());
        let heads = self.heads_full.max(self.heads.capacity());
        table_bytes(own, size_of::<(u64, Vec<u16>)>())
            + table_bytes(heads, size_of::<(u64, Vec<u64>)>())
            + self.lists
            + 8 * (self.own.len() + self.heads.len()) as u64
    }
}

/// `Cache::info`, over the fields it needs.
fn info<'a>(
    map: &'a mut Map<Info>,
    pages: &mut PageIndex,
    key: u64,
    len: impl FnOnce() -> u32,
) -> &'a mut Info {
    use std::collections::hash_map::Entry;
    match map.entry(key) {
        Entry::Occupied(e) => e.into_mut(),
        Entry::Vacant(e) => {
            pages.file(key);
            e.insert(Info {
                len: len() as u8,
                ..Info::default()
            })
        }
    }
}

fn now_ns() -> u64 {
    #[cfg(target_arch = "wasm32")]
    // SAFETY: a host function with no preconditions.
    return (unsafe { crate::vm::now_ms() } * 1e6) as u64;
    #[cfg(not(target_arch = "wasm32"))]
    0
}

/// The block key for the PC: its PA (through the instruction TLB when the
/// MMU copy runs) and the regime bits; `None` if the fetch would fault, which
/// the interpreter then raises, or alignment checking is on.
#[inline(always)]
fn key(v: &mut Vcpu, mem: &Mem) -> Option<u64> {
    let c = &v.cpu;
    let (pc, el, d) = (c.pc, c.el() & 1, c.dispatch);
    // Inline loads and stores don't check alignment: with SCTLR_EL1.A set
    // (Linux never sets it) everything runs in the interpreter; an EL armed
    // for debug runs in the debug interpreter (`interp::debug`). One byte
    // has that and SCTLR_EL1.M: a load and two bit tests, as A and M were.
    if pc & 3 != 0 || d & DISPATCH_INTERP != 0 {
        return None;
    }
    debug_assert_eq!(d & DISPATCH_MMU != 0, c.sctlr_el1 & sctlr::M != 0);
    if d & DISPATCH_MMU == 0 {
        return Some(pc | el);
    }
    let p = Mmu::new(mem, Some(&mut v.tlb)).fetch_ptr(c, pc).ok()?;
    Some(mem.pa(p) | el | block::KEY_MMU)
}

/// The most steps polled code's dispatcher interprets before it looks at the
/// stop word again (the block interpreter, the debug interpreter, one
/// instruction at a time): the run loop's default chunk.
pub const POLLED_RUN: u64 = 32768;

/// Runs up to `n` instructions exactly as [`interp::steps`] does (same
/// result, same exits), through compiled blocks where the cache has them and
/// they fit in what's left of `n`, and through the interpreter otherwise.
/// `v` has a JIT (`jit.cache`).
///
/// # Safety
/// `v` is valid and nothing else references it while this runs.
pub unsafe fn steps(v: *mut Vcpu, mem: &Mem, n: u64) -> (u64, Option<Exit>) {
    // SAFETY: guaranteed by the caller.
    let vr = unsafe { &mut *v };
    let jit = vr.jit.cache.as_deref_mut().expect("a JIT vCPU");
    (vr.jit.jc, vr.jit.hot) = jit.table.ptrs();
    // Polled code (parallel SMP) runs on past `n` to a poll, and stops early
    // when the stop word drops under the steps done (docs/jit.md "Preemption").
    let polled = jit.table.cfg.polled;
    let stop: *const AtomicU32 = &raw const vr.jit.stop;
    let mut done = 0;
    // The next block's key when the interpreter found it compiled (`interpret`), else 0.
    let mut next = 0;
    while done < n {
        // SAFETY: `stop` is in the vCPU, valid for the call; it's only accessed atomically.
        if polled && unsafe { &*stop }.load(Ordering::Acquire) as u64 <= done {
            return (done, None);
        }
        let left = n - done;
        // SAFETY: guaranteed by the caller; the reference ends before a block runs.
        let vr = unsafe { &mut *v };
        vr.jit.mem = mem;
        // A branch to a tagged address (TBI) leaves its tag in the PC: compiled
        // BR/BLR/RET and the block interpreter don't strip it, but a tagged VA
        // never fills the instruction TLB or the transfer cache, so it misses
        // their fast paths and comes here, where it's stripped once
        // (`Cpu::branch_addr`; docs/jit.md "Linking").
        vr.cpu.pc = vr.cpu.branch_addr(vr.cpu.pc);
        // The block the interpreter stopped before, found compiled: its key
        // is the one `key` would make (the regime can't have changed: a
        // decoded block chains only after a branch).
        let key = match core::mem::take(&mut next) {
            0 => key(vr, mem),
            k => {
                debug_assert_eq!(Some(k), key(vr, mem));
                Some(k)
            }
        };
        let pc = vr.cpu.pc;
        let jit = vr.jit.cache.as_deref_mut().expect("a JIT vCPU");
        jit.fresh(mem);
        let r = key.map_or(Err(1), |k| jit.enter(k, pc, mem));
        if vr.tlb.xdrops != jit.table.drops {
            vr.tlb.xdrops = jit.table.drops;
            vr.tlb.bump();
        }
        if let Ok((idx, len)) = r
            && len as u64 <= left
        {
            let key = key.expect("compiled");
            if jit.table.cfg.check && !jit.check(key, mem) {
                // Tolerated (parallel SMP): drop it and compile the code as it is now.
                jit.invalidate(key & !0xfff);
                continue;
            }
            if key & block::KEY_MMU != 0 {
                vr.tlb.xc_fill(pc, key & 3, idx, len);
            }
            let helped = vr.jit.helper_steps;
            // SAFETY: `idx` is a compiled block (the cache drops blocks, and
            // the blocks chained to them, before it reuses their slots), and no
            // reference into `*v` is live: the block and its helpers use the
            // raw pointer. `mem` isn't in `*v`.
            let (f, entry) = (idx & IDX_MASK, idx >> ENTRY_SHIFT << emit::ENTRY_BIT);
            // Polled code's `acc` starts at the steps done, which its polls
            // compare with the stop word (the chunk's steps, or 0).
            let (acc, left) = if polled {
                (done as u32, 0)
            } else {
                (0, left.min(i32::MAX as u64) as u32)
            };
            let k = unsafe { block(f)(v, acc, left, entry) } as u64;
            // Not at depth 0 (`emit::DEPTH`): a depth that reached a function
            // with entry bits still set would count ~2^31 steps and end the
            // chunk, so it stops here instead, named.
            assert!(
                k < emit::RETURNED as u64,
                "block {key:#x} (index {idx:#x}, entry {entry:#x}) returned {k:#x}"
            );
            let k = k - acc as u64;
            // SAFETY: the block has returned.
            let vr = unsafe { &mut *v };
            let jit = vr.jit.cache.as_deref_mut().expect("a JIT vCPU");
            let e = vr.jit.exit.take();
            let s = &mut jit.table.stats;
            let ran = k + e.is_some_and(Exit::retired) as u64;
            s.dispatches += 1;
            s.steps += ran;
            s.inline_steps += ran - (vr.jit.helper_steps - helped);
            jit.table.clock += k;
            done += k;
            if let Some(e) = e {
                if !polled && at_dispatcher(vr, e) {
                    done += 1;
                    continue;
                }
                return (done, Some(e));
            }
        } else {
            let m = match r {
                Ok((_, len)) | Err(len) => len.max(1) as u64,
            };
            let crate::mmu::Vcpu { cpu, tlb, .. } = vr;
            let t = &mut jit.table;
            // Interpreted code doesn't read the stop word: in polled code a run of it is bounded as a default
            // chunk is, so that a chunk made long (`vm_set_chunk`) still ends at a setter's 0 that soon.
            let left = if polled { left.min(POLLED_RUN) } else { left };
            // The block decoded and the ones after it (`interp::block`);
            // without one (no key, or no instructions there), one instruction
            // at a time.
            let r = match key {
                // A VM's MMU-off code too: its memory is Device (`interp::steps`).
                Some(k) if k & block::KEY_MMU != 0 || crate::cpu::is_vm(cpu.features) => interpret(
                    cpu,
                    &mut Mmu::new(mem, Some(&mut *tlb)),
                    t,
                    mem,
                    k,
                    left,
                    &mut next,
                ),
                Some(k) => interpret(cpu, &mut Flat(mem), t, mem, k, left, &mut next),
                None if cpu.interp_only[(cpu.el() & 1) as usize] & INTERP_DEBUG != 0 => {
                    Some(interp::debug::steps(cpu, mem, Some(&mut *tlb), left, true))
                }
                None => None,
            };
            let (k, e) = r.unwrap_or_else(|| interp::steps(cpu, mem, Some(tlb), m.min(left)));
            t.clock += k;
            done += k;
            if let Some(e) = e {
                if !polled && at_dispatcher(vr, e) {
                    done += 1;
                    continue;
                }
                return (done, Some(e));
            }
        }
    }
    (if polled { done } else { n }, None)
}

/// The bus a run of decoded blocks goes through, and how it finds the key of
/// the block at a PC (as [`key`] does; `None`: the dispatcher's to find).
trait Regime: interp::block::Fast {
    fn key(&mut self, c: &crate::cpu::Cpu, pc: u64) -> Option<u64>;
}

impl Regime for Flat<'_> {
    #[inline(always)]
    fn key(&mut self, c: &crate::cpu::Cpu, pc: u64) -> Option<u64> {
        // A tagged PC is the dispatcher's to strip.
        (pc & 3 == 0 && c.branch_addr(pc) == pc).then_some(pc | c.el() & 1)
    }
}

impl Regime for Mmu<'_> {
    #[inline(always)]
    fn key(&mut self, c: &crate::cpu::Cpu, pc: u64) -> Option<u64> {
        // A tagged PC is the dispatcher's to strip.
        if pc & 3 != 0 || c.branch_addr(pc) != pc {
            return None;
        }
        // A VM's MMU-off code, keyed as flat code ([`key`]).
        if c.sctlr_el1 & sctlr::M == 0 {
            return Some(pc | c.el() & 1);
        }
        let p = self.fetch_ptr(c, pc).ok()?;
        Some(self.mem.pa(p) | c.el() & 1 | block::KEY_MMU)
    }
}

/// Runs the decoded block at `key` (its dispatch counted: [`Jit::enter`]),
/// at the PC, and then the blocks after it for as long as each is decoded
/// already, counts its dispatch without reporting it, isn't compiled, and the
/// one before it ended on a branch or ran out (not on an instruction run
/// generically, which may have changed the regime), within `left` steps.
/// Returns what [`interp::steps`] would for those steps; `None` if the first
/// block would have no instructions. Blocks in another page are found through
/// the instruction TLB, as the dispatcher finds them; a block in the same page
/// as the one before has the same translation (a block ends after any
/// instruction that could change it).
///
/// `next` gets the key of the compiled block the run stopped before, if it
/// did (0 otherwise), so that the dispatcher runs it without looking it up.
///
/// The blocks run in [`interp::block::hot`], a loop with no calls in it, so
/// that V8 keeps its state in registers; it returns to this one for what
/// takes a call (a generic micro-op or a slow load or store, which run
/// through [`interp::block::run`]; a next block out of its slot or a TLB
/// miss) and is called again.
#[inline(never)]
fn interpret<B: Regime>(
    cpu: &mut crate::cpu::Cpu,
    m: &mut B,
    t: &mut Table,
    mem: &Mem,
    key: u64,
    left: u64,
    next_key: &mut u64,
) -> Option<(u64, Option<Exit>)> {
    use interp::block::{NEXT, SLOW, STOP, SWITCH};
    let pc = cpu.pc;
    let b = t.dec.get(key, mem)?;
    let mut r = interp::block::Run::new(left);
    r.enter(b, key, pc);
    // `hot`'s rich copy for the blocks that have a micro-op only it runs (FP
    // and AdvSIMD), the lean one for the rest: chosen at each block's start.
    let mut rich = t.dec.rich(key);
    let res = loop {
        let jc = &t.jc;
        let s = if rich {
            interp::block::hot::<_, true>(cpu, m, &mut t.dec, |k| jc[jc_index(k)].key == k, &mut r)
        } else {
            interp::block::hot::<_, false>(cpu, m, &mut t.dec, |k| jc[jc_index(k)].key == k, &mut r)
        };
        match s {
            STOP => {
                *next_key = r.next;
                break (r.done, None);
            }
            SWITCH => {
                rich = !rich;
                continue;
            }
            SLOW => {
                let (n, u, last) = r.stretch();
                let before = r.retired();
                let a = t.dec.arena();
                let (k, e) = interp::block::run(cpu, m, &a[r.at(a)..], n, r.pc);
                if e.is_some() {
                    break (before + k, e);
                }
                if !last {
                    r.step(n);
                    continue;
                }
                // The block's prefix ran: the PC is the next instruction's
                // (or a generic one's branch).
                if r.done >= left || !u.chains() {
                    break (r.done, None);
                }
            }
            n => debug_assert_eq!(n, NEXT),
        }
        // The next block, through the slow paths.
        let next = cpu.pc;
        let k = if (next ^ r.bpc) < 0x1000 && next & 3 == 0 {
            r.key & !0xfff | next & 0xffc | r.key & 3
        } else {
            match m.key(cpu, next) {
                Some(k) => k,
                None => break (r.done, None),
            }
        };
        if t.jc[jc_index(k)].key == k {
            *next_key = k;
            break (r.done, None);
        }
        if !t.dec.count(k) {
            break (r.done, None);
        }
        let Some(b) = t.dec.get(k, mem) else {
            break (r.done, None);
        };
        r.enter(b, k, next);
        rich = t.dec.rich(k);
    };
    t.stats.dec_steps += res.0 + res.1.is_some_and(Exit::retired) as u64;
    (t.stats.decoded, t.stats.dec_clears) = (t.dec.decoded, t.dec.clears);
    t.stats.rescues += core::mem::take(&mut t.dec.rescues);
    Some(res)
}

/// [`interp::run`] through the JIT, for user-mode hosts (the corpus, the benchmarks).
///
/// # Safety
/// As for [`steps`].
pub unsafe fn run(v: *mut Vcpu, mem: &Mem, n: u64) -> (u64, Result<(), Exit>) {
    // SAFETY: guaranteed by the caller.
    let polled = unsafe { &*v }
        .jit
        .cache
        .as_ref()
        .is_some_and(|j| j.polled());
    let mut done = 0;
    while done < n {
        // Polled code (the polled test core's, Cargo feature `polled`) runs on to its first poll past the steps left,
        // stored as a parallel run loop stores its chunk's; the steps it ran are what this returns.
        if polled {
            // SAFETY: guaranteed by the caller; the word is only accessed atomically.
            let stop = unsafe { &(*v).jit.stop };
            stop.store((n - done).min(1 << 30) as u32, Ordering::SeqCst);
        }
        // SAFETY: guaranteed by the caller.
        let (k, e) = unsafe { steps(v, mem, n - done) };
        done += k;
        // SAFETY: no block is running.
        let c = unsafe { &mut (*v).cpu };
        match e {
            None => {}
            Some(Exit::Resync) => done += 1,
            Some(Exit::Invalidate(pa)) => {
                done += 1;
                // SAFETY: no block is running.
                if let Some(j) = unsafe { &mut (*v).jit.cache } {
                    j.invalidate(pa);
                }
            }
            Some(Exit::Wfi) => {
                c.pc = c.pc.wrapping_add(4);
                done += 1;
            }
            Some(e) => return (done, Err(e)),
        }
    }
    (if polled { done } else { n }, Ok(()))
}

/// Runs one instruction of a block compiled for the flat bus (MMU and
/// alignment checks off), as the interpreter would after fetching it at `pc`:
/// returns 0 if it retired, else 1 with its exit in [`State::exit`].
///
/// # Safety
/// `v` is the vCPU a block was called with, `v.jit.mem` its RAM, and nothing
/// holds a reference into either.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jit_exec_flat(v: *mut Vcpu, insn: u32, pc: u64) -> u32 {
    // SAFETY: guaranteed by the caller.
    let (mem, v) = unsafe { (&*(*v).jit.mem, &mut *v) };
    // Decoded once, for the interpreter and the histogram.
    let op = crate::decode::decode(insn);
    let r = interp::exec_at_decoded(&mut v.cpu, &mut Flat(mem), insn, pc, op);
    count(&mut v.jit, op);
    // SAFETY: guaranteed by the caller.
    let r = unsafe { finish(v, insn, r) };
    status(&mut v.jit, r)
}

/// As [`jit_exec_flat`], through the MMU and the vCPU's TLB.
///
/// # Safety
/// As for [`jit_exec_flat`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jit_exec_mmu(v: *mut Vcpu, insn: u32, pc: u64) -> u32 {
    // SAFETY: guaranteed by the caller.
    let (mem, v) = unsafe { (&*(*v).jit.mem, &mut *v) };
    let mut m = Mmu::new(mem, Some(&mut v.tlb));
    // Decoded once, for the interpreter and the histogram.
    let op = crate::decode::decode(insn);
    let r = interp::exec_at_decoded(&mut v.cpu, &mut m, insn, pc, op);
    count(&mut v.jit, op);
    // SAFETY: guaranteed by the caller.
    let r = unsafe { finish(v, insn, r) };
    status(&mut v.jit, r)
}

/// As [`jit_exec_mmu`] for the `n` (at most six) instructions from `pc` of a
/// group of accesses (`emit::close`), their words in `w0`, `w1`, `w2`, low
/// half first; returns how many retired, stopping at the first that doesn't.
///
/// # Safety
/// As for [`jit_exec_flat`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jit_exec_span(
    v: *mut Vcpu,
    pc: u64,
    n: u32,
    w0: u64,
    w1: u64,
    w2: u64,
) -> u32 {
    let w = [w0, w1, w2];
    for k in 0..n {
        let insn = (w[k as usize / 2] >> (32 * (k & 1))) as u32;
        // SAFETY: guaranteed by the caller.
        if unsafe { jit_exec_mmu(v, insn, pc.wrapping_add(4 * k as u64)) } != 0 {
            return k;
        }
    }
    n
}

/// [`Fast::f`]'s `insn` for an exit that [`steps`]' dispatcher returns (`at_dispatcher`): no
/// helper raised it, so no block goes on after it. An unallocated encoding: no helper's exit
/// that a hook finishes comes from it.
pub const DISPATCHER: u32 = u32::MAX;

/// Whether [`State::fast`] finishes in place an exit that [`steps`]' dispatcher would return
/// (deterministic round-robin's hook, PERF loop 88: an `Exit::Resync` and the synchronous
/// exceptions the run loop would only take, `Vm::exception`), after which it dispatches on
/// from the PC as the run loop's next chunk would. Not called by polled code.
#[inline]
fn at_dispatcher(v: &mut Vcpu, e: Exit) -> bool {
    let local = match e {
        Exit::Resync | Exit::Svc(_) | Exit::Fetch(_) => true,
        Exit::Fault(f) => f.kind != crate::mem::FaultKind::Bus,
        _ => false,
    };
    // SAFETY: the run loop that set `fast` is running this vCPU, and no block is running.
    local
        && v.jit
            .fast
            .is_some_and(|f| unsafe { (f.f)(f.ctx, f.cpu, v, DISPATCHER, e) })
}

/// A helper's exit through [`State::fast`], if it has one and that finishes it.
///
/// # Safety
/// As for [`jit_exec_flat`]: `v` is the running vCPU.
unsafe fn finish(v: &mut Vcpu, insn: u32, r: Result<(), Exit>) -> Result<(), Exit> {
    if let (Err(e), Some(f)) = (r, v.jit.fast)
        // SAFETY: the run loop that set `fast` is running this vCPU.
        && unsafe { (f.f)(f.ctx, f.cpu, v, insn, e) }
    {
        return Ok(());
    }
    r
}

/// Counts a helper call by instruction class.
fn count(j: &mut State, op: crate::decode::Op) {
    if let Some(j) = j.cache.as_deref_mut() {
        j.table.helper_ops[op as usize] += 1;
    }
}

fn status(j: &mut State, r: Result<(), Exit>) -> u32 {
    match r {
        Ok(()) => {
            j.helper_steps += 1;
            0
        }
        Err(e) => {
            j.helper_steps += e.retired() as u64;
            j.exit = Some(e);
            1
        }
    }
}

/// The stale-code checker at a chained entry into the block at `key` (blocks
/// compiled with `jit::Config::check` call it before they chain); `u64::MAX`:
/// the block at the PC (a transfer cache hit, which knows no key).
///
/// # Safety
/// As for [`jit_exec_flat`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jit_check(v: *mut Vcpu, key: u64) {
    // SAFETY: guaranteed by the caller.
    let (mem, v) = unsafe { (&*(*v).jit.mem, &mut *v) };
    let key = match key {
        u64::MAX => self::key(v, mem).expect("a block's PC"),
        k => k,
    };
    // A tolerant cache only counts a stale block here, mid-chain: it's
    // dropped when the run loop next enters it.
    v.jit
        .cache
        .as_deref_mut()
        .expect("a JIT vCPU")
        .check(key, mem);
}

/// A loop head compiled alone got hot (step 8.3, [`emit::tier_up`]): its
/// loop region is compiled now, at the head's entry (`pc`: its VA).
///
/// # Safety
/// As for [`jit_exec_flat`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn jit_hot(v: *mut Vcpu, key: u64, pc: u64) {
    // SAFETY: guaranteed by the caller.
    let (mem, v) = unsafe { (&*(*v).jit.mem, &mut *v) };
    v.jit
        .cache
        .as_deref_mut()
        .expect("a JIT vCPU")
        .tier_up(key, pc, mem);
}

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "env")]
unsafe extern "C" {
    /// Compiles and instantiates the module at `ptr..ptr + len` and puts its
    /// exports `f0`, `f1`, … into the core's table from JIT slot `slot` on.
    /// Returns the table index of `f0`, or -1 if the host has no JIT.
    fn jit_install(ptr: *const u8, len: usize, slot: u32, seq: u32) -> i32;
    /// Hands the module at `ptr..ptr + len` to the host's compile worker as
    /// number `seq` of epoch `epoch`; the worker stores into the u32 at
    /// `ready` the number up to which it has compiled every module. Returns
    /// 0 if the host has no compile worker.
    fn jit_compile(
        ptr: *const u8,
        len: usize,
        seq: u32,
        epoch: u32,
        ready: *const AtomicU32,
    ) -> i32;
}

/// [`jit_compile`]: whether the host's compile worker took `module`.
fn compile(module: &[u8], seq: u32, epoch: u32, ready: &AtomicU32) -> bool {
    #[cfg(target_arch = "wasm32")]
    // SAFETY: the host reads `module` and later writes `ready` (atomically),
    // which the cache keeps alive (an `Arc`) for as long as any table.
    return unsafe { jit_compile(module.as_ptr(), module.len(), seq, epoch, ready) } != 0;
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = (module, seq, epoch, ready);
        false
    }
}

/// Whether a module numbered `seq` is compiled when the worker has done
/// all up to `ready` (0: no worker took it).
fn reached(ready: u32, seq: u32) -> bool {
    seq == 0 || ready.wrapping_sub(seq) as i32 >= 0
}

/// A module of the log that a table takes ([`Table::sync`]) and installs.
struct Todo {
    slot: u32,
    n: u32,
    seq: u32,
    bytes: Arc<[u8]>,
    /// The hot words of its loop heads compiled alone.
    tiers: Vec<u32>,
}

/// How long a table waits for the compile worker before it compiles a
/// module itself (a backstop: the worker takes milliseconds).
pub const OVERDUE_NS: u64 = 1_000_000_000;

/// Installs `module`'s functions at JIT table slots `slot..`; returns
/// function `f0`'s table index, or `None` without a JIT host.
pub fn install(module: &[u8], slot: u32) -> Option<u32> {
    install_seq(module, slot, 0).unwrap_or(None)
}

/// The host hasn't received the compile worker's copy of module `seq` yet.
#[derive(Debug)]
pub struct NotYet;

/// [`install`] of the module the compile worker compiled as number `seq`
/// (0: compile `module` here): the host instantiates the worker's compiled
/// module, which it receives through its event loop, without compiling or
/// even validating the bytes again; [`NotYet`] if it hasn't received it.
pub fn install_seq(module: &[u8], slot: u32, seq: u32) -> Result<Option<u32>, NotYet> {
    #[cfg(target_arch = "wasm32")]
    // SAFETY: the host reads `module` and touches only its own table.
    let i = unsafe { jit_install(module.as_ptr(), module.len(), slot, seq) };
    #[cfg(not(target_arch = "wasm32"))]
    let i = {
        let _ = (module, slot, seq);
        -1
    };
    match i {
        -2 => Err(NotYet),
        i => Ok((i >= 0).then_some(i as u32)),
    }
}

/// The block at table index `idx` (from [`install`]).
///
/// # Safety
/// `idx` came from [`install`] for a function of type [`Block`], and its slot
/// hasn't been reused since.
pub unsafe fn block(idx: u32) -> Block {
    // SAFETY: on wasm32 a function pointer is a table index, and the caller
    // guarantees the entry's type; there are no other targets with a JIT.
    unsafe { core::mem::transmute::<usize, Block>(idx as usize) }
}

/// The step 1 plumbing check: a module with one block that adds `imm` to
/// X`reg` and returns 1.
pub fn add_module(reg: u32, imm: i64) -> Vec<u8> {
    use wasm::{Code, I32, Module};
    let mut m = Module::default();
    m.import_memory("env", "memory", 0, 65536);
    let t = m.ty(&[I32, I32, I32, I32], &[I32]);
    let mut c = Code::default();
    let off = 8 * reg;
    c.local_get(0).local_get(0).i64_load(off);
    c.i64_const(imm).i64_add().i64_store(off).i32_const(1).end();
    m.func(t, &[], &c, "add");
    m.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cpu::Cpu;

    #[test]
    fn cpu_size() {
        // tests/jit-lockstep.test.ts compares this many bytes (`CPU_BYTES`).
        assert_eq!(size_of::<Cpu>(), 1168);
    }

    #[test]
    fn slots_and_flush() {
        let mut c = Cache::new(Config {
            threshold: 0,
            threshold_max: 0,
            batch: 4,
            capacity: 10,
            max_bytes: 1000,
            check: false,
            region_after: 0,
            pages: 0,
            spill: [0; crate::mem::MAX_SPILL],
            decoded: 0,
            warm: 0,
            fma: false,
            polled: false,
        });
        let s = &mut Stats::default();
        c.map.insert(0x100, Info::default());
        // After the miss functions' slots.
        assert_eq!(
            (c.alloc(4, c.budget(), s), c.alloc(4, c.budget(), s)),
            (2, 6)
        );
        assert_eq!((s.flushes, c.epoch), (0, 0));
        assert_eq!(c.alloc(3, c.budget(), s), 2); // 10 + 3 > 10: flushed, from slot 2 again
        assert_eq!((s.flushes, c.epoch), (1, 1));
        assert!(c.map.is_empty());
        assert_eq!(
            (c.alloc(4, c.budget(), s), c.alloc(1, c.budget(), s)),
            (5, 9)
        );
        assert_eq!(s.flushes, 1);
        c.flush(s);
        assert_eq!((c.alloc(1, c.budget(), s), s.flushes), (2, 2));
        // The byte budget flushes too, at the next slots after the modules' bytes reach it.
        c.live_bytes = 999;
        assert_eq!((c.alloc(1, c.budget(), s), s.flushes), (3, 2));
        c.live_bytes = 1000;
        assert_eq!((c.alloc(1, c.budget(), s), s.flushes), (2, 3));
        assert_eq!(c.live_bytes, 0);
    }

    /// The gauge follows the cache (ABI 45), and the host's limit lowers the
    /// budget (never under `MIN_LIMIT`, never over the configured one).
    #[test]
    fn the_gauge_and_the_hosts_limit() {
        let mut c = Cache::new(Config {
            batch: 4,
            capacity: 100,
            max_bytes: 64 << 20,
            ..Config::DEFAULT
        });
        let s = &mut Stats::default();
        let g = |c: &Cache, w: usize| c.gauge.0[w].load(Ordering::Relaxed);
        assert_eq!((g(&c, G_BUDGET), g(&c, G_LIVE_BYTES)), (64 << 20, 0));
        for (limit, budget) in [
            (0, 64 << 20),
            (20 << 20, 20 << 20),
            (1, MIN_LIMIT),
            (100 << 20, 64 << 20),
        ] {
            c.gauge.0[G_LIMIT].store(limit, Ordering::Relaxed);
            assert_eq!(c.budget(), budget, "limit {limit}");
        }
        // At the limit the next slots flush, and the gauge says so.
        c.gauge.0[G_LIMIT].store(20 << 20, Ordering::Relaxed);
        c.live_bytes = (20 << 20) - 1;
        assert_eq!((c.alloc(1, c.budget(), s), s.flushes), (MISS_SLOTS, 0));
        c.live_bytes = 20 << 20;
        c.alloc(1, c.budget(), s);
        assert_eq!(
            (
                s.flushes,
                g(&c, G_EPOCHS),
                g(&c, G_BUDGET),
                g(&c, G_LIVE_BYTES)
            ),
            (1, 1, 20 << 20, 0)
        );
    }

    /// The threshold rises with the live modules' bytes past the knee, and
    /// its floor with each flush; a fixed one stays.
    #[test]
    fn the_threshold_follows_the_pressure() {
        let mut c = Cache::new(Config {
            threshold: 50,
            threshold_max: 1000,
            max_bytes: 800,
            ..Config::DEFAULT
        });
        let s = &mut Stats::default();
        let at = |c: &mut Cache, live| {
            c.live_bytes = live;
            c.retune();
            c.threshold
        };
        let want = [50, 50, 50, 100, 200, 400, 800, 1000, 1000];
        for (e, w) in want.into_iter().enumerate() {
            assert_eq!(at(&mut c, e as u64 * 100 + 99), w, "{e} eighths");
        }
        c.flush(s);
        assert_eq!((c.threshold, at(&mut c, 300)), (100, 200));
        (0..5).for_each(|_| c.flush(s));
        assert_eq!((c.threshold, at(&mut c, 300)), (1000, 1000));
        for t in [0, 500, u32::MAX] {
            let mut c = Cache::new(Config {
                threshold: t,
                threshold_max: t,
                max_bytes: 800,
                ..Config::DEFAULT
            });
            c.flush(s);
            assert_eq!(at(&mut c, 799), t);
        }
    }

    /// A batch's blocks are compiled once each: a loop head alone (with its
    /// hot word), the rest as forward regions over the batch's own blocks.
    #[test]
    fn a_batch_is_planned_as_forward_regions_and_loop_heads() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        // 0x100: cbz x1, 0x10c
        // 0x104: add x2, x2, #1; b 0x110
        // 0x10c: add x2, x2, #2
        // 0x110: add x3, x3, #1; cbnz x3, 0x120
        // 0x118: ret
        // 0x120: subs x5, x5, #1; cbz x5, 0x12c
        // 0x128: b 0x120 (a loop of two blocks)
        // 0x12c: subs x6, x6, #1; b.ne 0x12c (a loop of one); ret
        #[rustfmt::skip]
        let words = [
            0xb4000061u32, 0x91000442, 0x14000002, 0x91000842, 0x91000463, 0xb5000063, 0xd65f03c0, 0,
            0xf10004a5, 0xb4000045, 0x17fffffe, 0xf10004c6, 0x54ffffe1, 0xd65f03c0,
        ];
        for (k, w) in words.into_iter().enumerate() {
            mem.write(0x100 + 4 * k as u64, 4, w as u64).unwrap();
        }
        let mut c = Cache::new(Config {
            warm: 0,
            ..Config::DEFAULT
        });
        // Every block was dispatched and is pending, but 0x118 (not queued).
        for k in [0x110, 0x100, 0x104, 0x10c, 0x120, 0x128, 0x12c, 0x118] {
            let i = c.info(k, || 1);
            (i.hits, i.queued) = (51, k != 0x118);
            if k != 0x118 {
                c.pending.push((k, k));
            }
        }
        let regions = c.plan(&mem);
        let keys: Vec<Vec<u64>> = regions
            .iter()
            .map(|r| r.blocks.iter().map(|b| b.key).collect())
            .collect();
        // 0x110 came first: a head (its successors: a loop head, and a block
        // that isn't in the batch). 0x100 takes both its sides; 0x104
        // doesn't take 0x110, which is a head already. The loop's blocks
        // are heads, alone until they're hot (either may be entered first),
        // and 0x120 doesn't take its way out, the loop of one, which is
        // compiled as that at once.
        #[rustfmt::skip]
        assert_eq!(keys, [vec![0x110], vec![0x100, 0x104, 0x10c], vec![0x120], vec![0x128], vec![0x12c]]);
        let tiers: Vec<_> = regions.iter().map(|r| r.tier).collect();
        assert_eq!(tiers, [None, None, Some(0), Some(0), None]);
        // The members start counting again, and aren't queued.
        for k in [0x104, 0x10c] {
            assert_eq!(
                (c.map[&k].hits, c.map[&k].queued, c.map[&k].idx),
                (0, false, 0)
            );
        }
        assert!(c.pending.is_empty() && !c.map[&0x100].queued);
    }

    /// A successor that has run `warm` dispatches but isn't in the batch is
    /// taken as a member; one that ran fewer, a loop head and a compiled
    /// block aren't.
    #[test]
    fn a_forward_region_takes_a_warm_successor() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        // 0x100: cbz x1, 0x10c
        // 0x104: add x2, x2, #1; b 0x114
        // 0x10c: add x2, x2, #2; ret
        // 0x114: subs x6, x6, #1; b.ne 0x114 (a loop of one); ret
        #[rustfmt::skip]
        let words = [
            0xb4000061u32, 0x91000442, 0x14000003, 0x91000842, 0xd65f03c0, 0xf10004c6, 0x54ffffe1, 0xd65f03c0,
        ];
        for (k, w) in words.into_iter().enumerate() {
            mem.write(0x100 + 4 * k as u64, 4, w as u64).unwrap();
        }
        let plan = |hits: [u32; 3], idx10c: u32| {
            let mut c = Cache::new(Config::DEFAULT);
            let i = c.info(0x100, || 1);
            (i.hits, i.queued) = (51, true);
            c.pending.push((0x100, 0x100));
            for (k, h) in [0x104, 0x10c, 0x114].into_iter().zip(hits) {
                let i = c.info(k, || 1);
                i.hits = h as u16;
                if k == 0x10c {
                    i.idx = idx10c;
                }
            }
            let r = c.plan(&mem);
            let keys: Vec<u64> = r[0].blocks.iter().map(|b| b.key).collect();
            (keys, c.map[&0x104].hits, c.map[&0x104].queued)
        };
        assert_eq!(plan([WARM - 1, WARM - 1, WARM], 0).0, [0x100]);
        // 0x114 heads a loop: never a member.
        assert_eq!(
            plan([WARM, WARM, WARM], 0),
            (vec![0x100, 0x104, 0x10c], 0, false)
        );
        assert_eq!(plan([WARM, WARM, WARM], 7).0, [0x100, 0x104]);
    }

    #[test]
    fn without_a_jit_host_the_dispatcher_interprets() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        // mov x0, #0; 1: add x0, x0, #1; cmp x0, #100; b.ne 1b; brk #0
        for (k, w) in [
            0xd2800000u32,
            0x91000400,
            0xf101901f,
            0x54ffffc1,
            0xd4200000,
        ]
        .into_iter()
        .enumerate()
        {
            mem.write(0x100 + 4 * k as u64, 4, w as u64).unwrap();
        }
        let mut c = Cpu {
            pc: 0x100,
            ..Cpu::default()
        };
        let mut v = Vcpu::new(c.clone());
        v.jit.cache = Some(Box::new(Jit::new(Cache::new(Config::STRESS))));
        let want = interp::run(&mut c, &mem, 1000);
        let got = unsafe { run(&mut *v, &mem, 1000) };
        assert_eq!((got, &v.cpu), (want, &c));
        assert_eq!(want, (301, Err(Exit::Brk(0))));
        let cache = v.jit.cache.as_deref().unwrap().cache.lock();
        assert!(cache.off && cache.map.len() == 3); // mov, the loop, brk
    }

    /// An IC drops a page's keys and their linkers from the pending batch and
    /// keeps the rest; a linker it dropped from another page is filed there
    /// once when it comes back (it was still in that page's list).
    #[test]
    fn invalidation_keeps_other_pending_keys_and_refiles_a_linker_once() {
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let s = &mut Stats::default();
        for k in [0x1000, 0x1008, 0x3000, 0x3010, 0x5000] {
            c.info(k, || 1);
            t.fill(k, 7, 1);
        }
        c.linkers.insert(0x1000, vec![0x3000, 0x3010]);
        c.linkers.insert(0x1008, vec![0x3000]);
        c.pending = vec![(0x5000, 0), (0x3010, 0), (0x1008, 0), (0x5004, 0)];
        c.invalidate(0x1000, s);
        assert_eq!(c.pending, [(0x5000, 0), (0x5004, 0)]);
        assert_eq!(c.map.keys().copied().collect::<Vec<_>>(), [0x5000]);
        let mut dropped = c.tables[t.id].dropped.clone();
        dropped.sort();
        assert_eq!(dropped, [0x1000, 0x1008, 0x3000, 0x3010], "once each");
        c.info(0x3000, || 1);
        c.info(0x3010, || 1);
        assert_eq!(c.pages.own[&3], [0, 0x10]);
    }

    /// Invalidation drops the blocks from the cache at once, and from each
    /// table's jump cache when that table catches up.
    #[test]
    fn invalidation_by_page_and_all() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let (mut t, mut u) = (Table::new(&mut c), Table::new(&mut c));
        let s = &mut Stats::default();
        for k in [0x1000, 0x1ff8 | block::KEY_EL1, 0x2000, 0x3000, 0x4000] {
            c.info(k, || 1).idx = 7;
            t.fill(k, 7, 1);
            u.fill(k, 7, 1);
        }
        // 0x3000 chains to 0x1000, and 0x4000 to 0x3000: both go with page 1.
        c.linkers.insert(0x1000, vec![0x3000]);
        c.linkers.insert(0x3000, vec![0x4000]);
        c.info(0x1004, || 1).queued = true;
        c.pending.push((0x1004, 0));
        let drops = c.drops.load(Ordering::Relaxed);
        c.invalidate(0x1ab0, s); // IC IVAU on page 1
        assert_eq!(c.map.keys().copied().collect::<Vec<_>>(), [0x2000]);
        assert!(c.linkers.is_empty() && c.drops.load(Ordering::Relaxed) == drops + 1);
        assert_eq!(c.pending, []);
        assert_eq!(s.invalidations, 1);
        // A table drops the keys when it catches up.
        let jc = |t: &Table, k: u64| t.jc[jc_index(k)].key;
        assert_eq!(jc(&t, 0x1000), 0x1000);
        t.sync(&mut c, &mem);
        assert!(
            jc(&t, 0x1000) == u64::MAX && jc(&t, 0x4000) == u64::MAX && jc(&t, 0x2000) == 0x2000
        );
        assert_eq!(t.drops, drops + 1);
        c.invalidate(0x5000, s); // no code there
        assert_eq!(s.invalidations, 1);
        c.invalidate(u64::MAX, s); // IC IALLU: a new epoch
        assert!(c.map.is_empty() && c.pages.own.is_empty() && c.pages.lists == 0);
        assert_eq!((s.invalidations, s.flushes), (2, 0));
        u.sync(&mut c, &mem);
        assert!(jc(&u, 0x1000) == u64::MAX && jc(&u, 0x2000) == u64::MAX && u.epoch == c.epoch);
    }

    /// Decoded blocks go when an IC names their page, in every table and
    /// after a flush too (the cache then has no keys there), and not with the
    /// compiled blocks that linked to a dropped one.
    #[test]
    fn decoded_blocks_go_with_their_page() {
        let mut ram = vec![0u128; 0x4000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x4000) };
        for pa in [0x1000, 0x2000] {
            mem.write(pa, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
            mem.write(pa + 4, 4, 0xd65f_03c0).unwrap(); // ret
        }
        let mut c = Cache::new(Config::DEFAULT);
        let (mut t, mut u) = (Table::new(&mut c), Table::new(&mut c));
        let s = &mut Stats::default();
        for x in [&mut t, &mut u] {
            for k in [0x1000, 0x2000] {
                assert_eq!(x.dec.get(k, &mem).map(<[_]>::len), Some(2));
            }
        }
        // Compiled 0x2000 links to compiled 0x1000: an IC on page 1 drops both
        // compiled blocks, and only page 1's decoded one.
        c.info(0x1000, || 2).idx = 7;
        c.info(0x2000, || 2).idx = 8;
        c.linkers.insert(0x1000, vec![0x2000]);
        c.invalidate(0x1040, s);
        assert!(c.map.is_empty());
        t.sync(&mut c, &mem);
        assert!(!t.dec.has(0x1000) && t.dec.has(0x2000));
        assert!(u.dec.has(0x1000), "until it catches up");
        // After a flush the cache knows no keys on page 2; the IC still reaches the tables.
        c.flush(s);
        c.invalidate(0x2000, s);
        for x in [&mut t, &mut u] {
            x.sync(&mut c, &mem);
            assert!(!x.dec.has(0x1000) && !x.dec.has(0x2000));
        }
        assert!(c.ival_log.is_empty(), "both tables have seen it all");
        // A table that missed entries the log dropped starts over.
        t.dec.get(0x1000, &mem);
        for _ in 0..=IVAL_LOG {
            c.invalidate(0x3000, s);
        }
        t.sync(&mut c, &mem);
        assert!(!t.dec.has(0x1000));
        assert_eq!(t.dec.clears, 1);
    }

    /// A decoded block counts dispatches locally and reports them, but the
    /// dispatch that reaches the threshold reports itself: the block joins
    /// the batch at the same dispatch as when every dispatch reported.
    #[test]
    fn a_decoded_block_reports_at_the_threshold() {
        let mut ram = vec![0u128; 0x2000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x2000) };
        mem.write(0x1000, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
        mem.write(0x1004, 4, 0xd65f_03c0).unwrap(); // ret
        let mut c = Cache::new(Config {
            threshold: 50,
            threshold_max: 50,
            ..Config::DEFAULT
        });
        let mut t = Table::new(&mut c);
        let (key, mut reports) = (0x1000, 0);
        for d in 1..=200 {
            if t.dec.count(key) {
                continue;
            }
            // Jit::miss, without the lock.
            let len = t.dec.decode(key, &mem);
            let n = t.dec.counted(key) + 1;
            let (r, quota) = c.miss(&mut t, key, 0, &mem, n, len);
            t.dec.quota(key, quota);
            assert_eq!(r, Err(2));
            reports += 1;
            let i = c.map[&key];
            assert_eq!(i.hits, d, "every dispatch counted");
            assert_eq!(i.queued, d > 50, "queued at dispatch 51, not {d}");
        }
        assert!(reports < 200 / 8, "{reports} reports for 200 dispatches");
    }

    /// A jump-cache miss for a block the cache gave the table compiled before
    /// takes no lock, until the block is dropped; a key with no instructions
    /// takes it once.
    #[test]
    fn a_known_block_misses_without_the_lock() {
        let mut ram = vec![0u128; 0x3000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x3000) };
        mem.write(0x1000, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
        mem.write(0x1004, 4, 0xd65f_03c0).unwrap(); // ret
        mem.write(0x2000, 4, 0xd400_0001).unwrap(); // svc #0
        let mut j = Jit::new(Cache::new(Config::DEFAULT));
        let key = 0x1000;
        // Compiled (as if) in slot 7, which the table has installed.
        j.cache.lock().info(key, || 2).idx = 7;
        j.table.limit = 8;
        let locks = |j: &Jit| j.table.stats.locks;
        assert_eq!(j.miss(key, key, &mem), Ok((7, 2)));
        assert_eq!(locks(&j), 1);
        let clear = |j: &mut Jit| j.table.jc[jc_index(key)] = JC_EMPTY;
        clear(&mut j);
        assert_eq!(j.miss(key, key, &mem), Ok((7, 2)));
        assert_eq!(locks(&j), 1, "known: no lock");
        assert_eq!(j.table.jc[jc_index(key)].key, key, "back in the jump cache");
        // Its decoded block counts nothing: out of the jump cache again, it
        // comes back to the miss instead of running interpreted.
        assert!(!j.table.dec.count(key));
        // Dropped: the table forgets it when it catches up.
        j.invalidate(0x1000);
        j.fresh(&mem);
        clear(&mut j);
        assert_eq!(j.miss(key, key, &mem), Err(2));
        assert_eq!(locks(&j), 4); // the IC, the catch-up, the miss
        // No instructions: the cache is asked once.
        for _ in 0..3 {
            assert_eq!(j.miss(0x2000, 0x2000, &mem), Err(1));
        }
        assert_eq!(locks(&j), 5);
    }

    /// A tier-up in JIT code (`jit_hot`) catches the table up with another
    /// table's IC, but what that code reaches doesn't: its links, its vCPU's
    /// transfer cache, the callers' continuations in host frames. So the
    /// table stays behind (an ISB exits, `Vm::fast`) until the dispatcher's
    /// [`Jit::fresh`].
    #[test]
    fn a_tier_up_in_jit_code_leaves_the_table_behind() {
        let mut ram = vec![0u128; 0x2000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x2000) };
        let mut j = Jit::new(Cache::new(Config::DEFAULT));
        let mut other = j.join();
        other.invalidate(0x1000);
        assert!(j.behind());
        j.tier_up(0x1000, 0x1000, &mem);
        assert!(j.behind(), "caught up inside JIT code");
        j.fresh(&mem);
        assert!(!j.behind());
    }

    /// A miss that finds the lock held by another table runs its block
    /// interpreted instead of waiting, and asks again at the next one.
    #[test]
    fn a_miss_doesnt_wait_for_another_tables_lock() {
        let ram: &'static mut [u128] = Box::leak(vec![0u128; 0x3000 / 16].into_boxed_slice());
        let at = ram.as_mut_ptr() as usize;
        // SAFETY: `ram` lives for the rest of the process and is 16-byte aligned.
        let mem = move || unsafe { Mem::new(at as *mut u8, 0x3000) };
        let mem = (mem(), mem());
        mem.0.write(0x1000, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
        mem.0.write(0x1004, 4, 0xd65f_03c0).unwrap(); // ret
        let (mem, theirs) = mem;
        let j = Jit::new(Cache::new(Config::DEFAULT));
        let mut other = j.join();
        let held = j.cache.lock();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let r = other.miss(0x1000, 0x1000, &theirs);
            tx.send((r, other)).unwrap();
        });
        let (r, mut other) = rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the miss waited for the lock");
        assert_eq!(r, Err(2), "interpreted: the block's length");
        let s = &other.table.stats;
        assert_eq!((s.locks, s.lock_skipped), (0, 1));
        drop(held);
        // Free again: the next miss asks the cache.
        assert_eq!(other.miss(0x1000, 0x1000, &mem), Err(2));
        let s = &other.table.stats;
        assert_eq!((s.locks, s.lock_skipped), (1, 1));
    }

    /// A loop head that gets hot waits for the next batch, counting again
    /// meanwhile; each time it gets hot again it brings the batch nearer, so
    /// a loop that keeps running gets its region after [`BATCH_STEPS`] /
    /// [`TIER_STEPS`] of them, in a module with whatever else is pending.
    #[test]
    fn a_tier_up_waits_for_the_next_batch() {
        let mut ram = vec![0u128; 0x2000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x2000) };
        mem.write(0x1000, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
        mem.write(0x1004, 4, 0x1400_0003).unwrap(); // b 0x1010
        mem.write(0x1010, 4, 0xf100_04a5).unwrap(); // subs x5, x5, #1
        mem.write(0x1014, 4, 0x54ff_ff61).unwrap(); // b.ne 0x1000
        mem.write(0x1018, 4, 0xd420_0000).unwrap(); // brk
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        c.xmiss = Some(1);
        (t.xmiss, t.base) = (true, 1);
        let (a, b) = (0x1000, 0x1010);
        for k in [a, b] {
            c.info(k, || 2).queued = true;
            c.pending.push((k, k));
        }
        let regions = c.plan(&mem);
        assert!(
            regions
                .iter()
                .all(|r| r.blocks.len() == 1 && r.tier.is_some())
        );
        c.install(&mut t, regions, &mem, c.budget())
            .expect("installed");
        let word = c.map[&a].word;
        let modules = c.log.len();
        c.tier_up(&mut t, a, a, &mem);
        assert!(c.map[&a].tiering && c.tierq == vec![(a, a)]);
        assert_eq!((c.log.len(), t.hot[word as usize - 1]), (modules, REARM));
        // The loop's other block gets hot meanwhile: a's region runs its
        // loop, so it doesn't get one of its own.
        let wb = c.map[&b].word;
        c.tier_up(&mut t, b, b, &mem);
        assert_eq!(c.tierq, vec![(a, a), (b, b)]);
        let calls = BATCH_STEPS.div_ceil(TIER_STEPS);
        for _ in 2..calls - 1 {
            c.tier_up(&mut t, a, a, &mem);
        }
        assert_eq!(c.log.len(), modules, "not due yet");
        c.tier_up(&mut t, a, a, &mem);
        assert_eq!(c.log.len(), modules + 1, "due: emitted");
        let idx = c.tiers[&a].idx;
        assert_eq!(idx, c.xmiss.unwrap() + c.log[modules].slot);
        assert!(!c.map[&a].tiering && c.tierq.is_empty());
        assert_eq!(
            t.redirects,
            vec![(word, idx, a)],
            "once this table has installed it"
        );
        assert_eq!(c.log[modules].n, 1, "a's region alone");
        assert!(c.map[&b].covered && !c.tiers.contains_key(&b));
        assert_eq!(t.hot[wb as usize - 1], 0, "b goes quiet");
        c.tier_up(&mut t, b, b, &mem);
        assert!(c.tierq.is_empty() && t.hot[wb as usize - 1] == 0);
    }

    /// A tier-up runs inside JIT code (`jit_hot`): the host lowering the
    /// limit to the live bytes between its check for room and its install
    /// doesn't flush the cache under that code (the core review's #5); the
    /// next miss from the dispatcher does.
    #[test]
    fn a_tier_up_never_flushes_when_the_host_lowers_the_limit() {
        let mut ram = vec![0u128; 0x3000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x3000) };
        mem.write(0x1000, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
        mem.write(0x1004, 4, 0x1400_0003).unwrap(); // b 0x1010
        mem.write(0x1010, 4, 0xf100_04a5).unwrap(); // subs x5, x5, #1
        mem.write(0x1014, 4, 0x54ff_ff61).unwrap(); // b.ne 0x1000
        mem.write(0x1018, 4, 0xd420_0000).unwrap(); // brk
        for at in [0x2000, 0x2010] {
            mem.write(at, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
            mem.write(at + 4, 4, 0xd65f_03c0).unwrap(); // ret
        }
        // Batch 1 compiles the region at once; a larger batch when it's due.
        for batch in [1, 4] {
            let mut c = Cache::new(Config {
                batch,
                ..Config::DEFAULT
            });
            let mut t = Table::new(&mut c);
            c.xmiss = Some(1);
            (t.xmiss, t.base) = (true, 1);
            let (a, b) = (0x1000, 0x1010);
            for k in [a, b] {
                c.info(k, || 2).queued = true;
                c.pending.push((k, k));
            }
            let regions = c.plan(&mem);
            c.install(&mut t, regions, &mem, c.budget())
                .expect("installed");
            // A block waiting, so the tier-up plans a batch; due at once.
            c.info(0x2000, || 2).queued = true;
            c.pending.push((0x2000, 0x2000));
            c.pending_steps = BATCH_STEPS;
            // As if the modules held the host's limit to come.
            c.live_bytes = MIN_LIMIT;
            c.limit_at_plan = Some(MIN_LIMIT);
            let (s, epoch, modules) = (t.stats.flushes, c.epoch, c.log.len());
            c.tier_up(&mut t, a, a, &mem);
            assert_eq!(c.limit_at_plan, None, "batch {batch}: planned");
            assert_eq!(
                (t.stats.flushes, c.epoch),
                (s, epoch),
                "batch {batch}: no flush under JIT code"
            );
            assert_eq!(c.log.len(), modules + 1, "batch {batch}: emitted");
            assert!(c.tiers.contains_key(&a), "batch {batch}: tiered up");
            // The dispatcher's next emit flushes.
            c.info(0x2010, || 2).queued = true;
            c.pending.push((0x2010, 0x2010));
            c.pending_steps = BATCH_STEPS;
            c.emit_if_due(&mut t, &mem);
            assert_eq!(t.stats.flushes, s + 1, "batch {batch}: the dispatcher's");
        }
    }

    /// A member's hot word stops counting when an enclosing region is
    /// compiled, but one that redirects keeps its region: another table may
    /// replay the enclosing tier-up after its own member tiered up.
    #[test]
    fn a_quieted_hot_word_keeps_its_redirect() {
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        (t.hot[3], t.hot[4]) = (37, emit::REDIRECT | 9);
        t.quiet(4);
        t.quiet(5);
        assert_eq!((t.hot[3], t.hot[4]), (0, emit::REDIRECT | 9));
    }

    /// A tier-up's redirect waits for its region in a table that hasn't
    /// installed it (the compile worker: docs/jit.md "Sharing"), and its
    /// jump-cache entry with it.
    #[test]
    fn a_redirect_waits_for_its_region() {
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let key = 0x1000;
        t.fill(key, 5, 2);
        t.limit = 10;
        t.redirect(4, 12, key);
        assert_eq!(
            (t.hot[3], t.jc[jc_index(key)].idx),
            (0, 5),
            "not installed yet"
        );
        t.redirect(6, 8, 0x2000);
        assert_eq!(t.hot[5], emit::REDIRECT | 8, "installed: at once");
        t.limit = 13;
        t.redirected();
        assert_eq!(
            (t.hot[3], t.jc[jc_index(key)].idx),
            (emit::REDIRECT | 12, 12)
        );
        assert!(t.redirects.is_empty());
    }

    /// The block map stays bounded however many blocks the guest runs once
    /// (the desktop's crash of 2026-10-21: a session's keys, compiled or not,
    /// grew it past the core's heap), with ICs dropping pages as it goes.
    #[test]
    fn the_block_map_stays_bounded() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let s = &mut Stats::default();
        let (mut most, mut bytes, mut pages) = (0, 0, 0);
        // 3.2M keys, 256 a page; an IC on an older page every 16 pages.
        for k in 0..3_200_000u64 {
            let key = ((1 << 32) + k * 16) | block::KEY_MMU;
            let _ = c.miss(&mut t, key, key, &mem, 1, Some(4));
            if k % 4096 == 4095 {
                c.invalidate(key - (64 << 12), s);
            }
            most = most.max(c.map.capacity());
            bytes = bytes.max(table_bytes(c.map.capacity(), size_of::<(u64, Info)>()));
            pages = pages.max(c.pages.own.len());
        }
        assert!(
            most <= MAP_BUCKETS / 8 * 7,
            "the map grew to hold {most} keys"
        );
        assert!(bytes <= (MAP_BUCKETS * 25) as u64, "{bytes} bytes");
        assert!(
            c.map_bytes() <= 32 << 20,
            "{} bytes with the page index",
            c.map_bytes()
        );
        assert!(pages <= MAP_KEYS / 256 + 1, "{pages} pages");
        assert_eq!(
            c.gauge.0[G_KEYS].load(Ordering::Relaxed),
            c.map.len() as u64
        );
        assert_eq!(
            c.gauge.0[G_KEY_BYTES].load(Ordering::Relaxed),
            c.map_bytes()
        );
        assert!(t.stats.prunes >= 2 && t.stats.flushes == 0 && s.flushes == 0);
        assert_eq!(size_of::<(u64, Info)>(), 24);
    }

    /// A prune keeps the block map's table ([`MAP_BUCKETS`] once grown): rebuilt
    /// to fit, the keys growing back doubled it again with the heap near its
    /// mark, the old table and the new one live together (PERF loop 40). The
    /// tombstones the prune leaves go in a rehash in place, never a growth.
    #[test]
    fn a_prune_keeps_the_table() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let mut least = usize::MAX;
        for k in 0..4_000_000u64 {
            let key = ((1 << 32) + k * 16) | block::KEY_MMU;
            let _ = c.miss(&mut t, key, key, &mem, 1, Some(4));
            if t.stats.prunes > 0 {
                least = least.min(c.map.capacity());
            }
        }
        assert!(t.stats.prunes >= 2 && t.stats.flushes == 0);
        // Its room past the tombstones: more than a table of half the
        // buckets holds, and never past the whole one's.
        assert!(
            least > grows_past(MAP_KEYS),
            "the table shrank to {least} keys"
        );
        assert!(c.map.capacity() <= MAP_BUCKETS / 8 * 7);
    }

    /// The block map's bytes count its table whole, tombstones too (which
    /// `capacity` leaves out): the gauge's, the page's status.
    #[test]
    fn the_map_bytes_count_tombstones() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        // The whole table, filled (past `room`'s prune): the keys dropped
        // from a full table leave tombstones.
        let mut k = 0u64;
        while c.map.len() < MAP_KEYS - 100_000 {
            c.info(k << 4, || 1);
            k += 1;
        }
        c.room(k << 4, s);
        while c.map.capacity() > c.map.len() {
            c.info(k << 4, || 1);
            k += 1;
        }
        c.map.retain(|k, _| k % 1024 == 0);
        assert!(
            c.map.capacity() < grows_past(MAP_KEYS),
            "{} keys' room",
            c.map.capacity()
        );
        let whole = MAP_BUCKETS as u64 * 25 + c.pages.bytes();
        assert_eq!(c.map_bytes(), whole);
    }

    /// ICs that keep dropping pages leave tombstones, which take room in the
    /// map's table: it prunes before they'd double it (the pages session's
    /// desktop guest had the table at 2^22 buckets with 1.49 M keys).
    #[test]
    fn ic_tombstones_dont_grow_the_map() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let s = &mut Stats::default();
        let mut most = 0;
        // Nearly `MAP_KEYS` live, 256 a page: each new page's keys, then an
        // IC on the oldest page.
        let live = (MAP_KEYS - 100_000) / 256;
        for p in 0..(live + 16_000) as u64 {
            for k in 0..256 {
                let key = ((1 << 32) + (p << 12) + k * 16) | block::KEY_MMU;
                let _ = c.miss(&mut t, key, key, &mem, 1, Some(4));
            }
            if p >= live as u64 {
                c.invalidate((1 << 32) + ((p - live as u64) << 12), s);
            }
            most = most.max(c.map.capacity());
        }
        assert!(
            most <= MAP_BUCKETS / 8 * 7,
            "the map grew to hold {most} keys"
        );
        assert!(t.stats.prunes > 0, "pruned for the tombstones");
    }

    /// With the table at [`MAP_BUCKETS`], no room left and exactly half its
    /// keys (`grows_past`), the next key prunes: hashbrown rehashes in place
    /// only up to half the table's keys, so a reserve there doubles it
    /// (the review after PERF loop 42).
    #[test]
    fn a_full_table_at_half_its_keys_prunes() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        let half = grows_past(MAP_KEYS);
        // Grown to 2^20 buckets.
        let mut k = 0u64;
        while c.map.len() <= half + 1000 {
            c.room(k << 4, s);
            c.info(k << 4, || 1);
            k += 1;
            assert_eq!(s.prunes, 0, "pruned at {} keys", c.map.len());
        }
        assert_eq!(c.map_full, MAP_BUCKETS / 8 * 7);
        // Tombstones until its room is gone with `half` keys in it: a key
        // in and an old one out at a time.
        let mut old = 0u64;
        while c.map.len() >= half {
            c.map.remove(&(old << 4));
            old += 1;
        }
        loop {
            c.info(k << 4, || 1);
            k += 1;
            if c.map.capacity() == c.map.len() {
                break;
            }
            c.map.remove(&(old << 4));
            old += 1;
            assert!(k < 100_000_000, "never ran out of room");
        }
        assert_eq!(c.map.len(), half);
        c.room(k << 4, s);
        assert!(
            c.map.capacity() <= MAP_BUCKETS / 8 * 7,
            "the table doubled to hold {} keys",
            c.map.capacity()
        );
        assert_eq!(s.prunes, 1);
    }

    /// A block that links to a long-lived target, dropped by ICs and
    /// compiled again, doesn't pile up in the target's linkers (an IC drops
    /// the list of the key it drops, not the key from the lists it's in: the
    /// review after PERF loop 47, finding 3).
    #[test]
    fn linkers_drop_dead_and_repeated_keys() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        let (b, a, other) = (0x5000u64, 0x1000u64, 0x2000u64);
        c.info(b, || 1).idx = 7;
        c.info(other, || 1).idx = 8;
        c.link(b, other);
        for n in 0..1000 {
            c.info(a, || 1).idx = 9 + n;
            c.link(b, a);
            c.invalidate(a, s);
        }
        let l = &c.linkers[&b];
        assert!(l.len() <= 4, "{} linkers of one block", l.len());
        assert!(l.contains(&other), "the live one kept");
        // Live and repeated: once a growth.
        for _ in 0..1000 {
            c.info(a, || 1).idx = 9;
            c.link(b, a);
        }
        let mut l = c.linkers[&b].clone();
        assert!(l.len() <= 4, "{} linkers of one block", l.len());
        l.sort_unstable();
        l.dedup();
        assert_eq!(l, [a, other]);
        // A pass that leaves the list more than half full grows it: else the
        // next push would make another.
        let mut c = Cache::new(Config::DEFAULT);
        c.info(b, || 1).idx = 7;
        for k in 1..9 {
            c.info(0x1000 * k, || 1).idx = 7 + k as u32;
            c.link(b, 0x1000 * k);
        }
        assert_eq!((c.linkers[&b].len(), c.linkers[&b].capacity()), (8, 8));
        c.map.remove(&0x8000); // no longer compiled
        c.link(b, 0x1000);
        assert_eq!((c.linkers[&b].len(), c.linkers[&b].capacity()), (8, 16));
    }

    /// Fills `c`'s map (through [`Cache::room`], keys `k << 4` from `k`) until its table is at [`MAP_BUCKETS`] with
    /// no room left and exactly half its keys: the next key new to the map can't be filed outside `room`.
    fn at_the_bound(c: &mut Cache, s: &mut Stats, k: &mut u64) {
        let half = grows_past(MAP_KEYS);
        while c.map.len() <= half + 1000 {
            c.room(*k << 4, s);
            c.info(*k << 4, || 1);
            *k += 1;
        }
        assert_eq!(c.map_full, MAP_BUCKETS / 8 * 7);
        // Tombstones until one key's room is left with `half` keys in it.
        let mut old = 0u64;
        while c.map.len() >= half {
            c.map.remove(&(old << 4));
            old += 1;
        }
        // A key dropped gives its room back or leaves a tombstone by the run of full slots around it, counted in
        // groups of the table's SIMD width (16 with SSE2, 8 on aarch64 and wasm32): so the steps aren't fixed, the
        // room left steers them (a new key while there's more than one key's, or below half; else an old one dropped).
        loop {
            let (n, cap) = (c.map.len(), c.map.capacity());
            if cap == n + 1 && n == half {
                break;
            }
            if cap > n + 1 || n < half {
                c.info(*k << 4, || 1);
                *k += 1;
            } else {
                c.map.remove(&(old << 4));
                old += 1;
            }
            assert!(*k < 100_000_000, "never down to one key's room");
        }
        // The dispatcher's keys, through `room` (no prune: there's room), until one takes the last of it (a key that
        // lands on a tombstone takes none).
        while c.map.capacity() > c.map.len() {
            c.room(*k << 4, s);
            c.info(*k << 4, || 1);
            *k += 1;
        }
        assert_eq!(s.prunes, 0);
    }

    /// A region's entry new to the map, filed by `install` outside
    /// [`Cache::room`], never doubles the table past [`MAP_BUCKETS`]: with
    /// the table at them, its tombstones leaving room for one key, `room`
    /// lets a key in that takes the last of it (the review after PERF loop
    /// 47, finding 2).
    #[test]
    fn an_entry_filed_by_an_install_keeps_the_bound() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        let mut k = 0u64;
        at_the_bound(&mut c, s, &mut k);
        // Then a member to enter a region at, new to the map.
        let filed = c.entry(k << 4, 1).is_some();
        assert!(
            c.map.capacity() <= MAP_BUCKETS / 8 * 7,
            "the table doubled to hold {} keys",
            c.map.capacity()
        );
        assert!(!filed, "no room for it");
        // One the map holds already is filed.
        assert!(c.entry((k - 1) << 4, 1).is_some());
        // And below the bound a member grows the table as a miss would.
        let mut c = Cache::new(Config::DEFAULT);
        assert!(c.entry(0x40, 1).is_some() && c.map.contains_key(&0x40));
    }

    /// An entry the map has no room for isn't filed, but a region of the same
    /// module whose code calls it at that entry goes with the entry's region
    /// all the same: an IC on the region's page drops the caller too, and the
    /// stale-code checker has the entry's words (the review after PERF loop
    /// 74, finding 1).
    #[test]
    fn a_caller_of_an_entry_not_filed_goes_with_its_region() {
        let mut c = Cache::new(Config {
            check: true,
            ..Config::DEFAULT
        });
        let s = &mut Stats::default();
        // R in page P, its head and a member m; R2's head in page Q chains to
        // m. The heads are a batch's, in the map; m is new to it.
        let (head, m, other) = (0x4000_0000u64, 0x4000_0040u64, 0x4000_2000u64);
        for key in [head, other] {
            c.info(key, || 4).queued = true;
        }
        let mut k = 0u64;
        at_the_bound(&mut c, s, &mut k);
        let block = |key: u64| block::Block {
            key,
            va: key,
            words: vec![0xd503_201f; 4], // NOPs
        };
        let regions = [
            block::Region {
                blocks: vec![block(head), block(m)],
                tier: None,
                returns: vec![],
                follows: vec![],
            },
            block::Region::from(block(other)),
        ];
        let (links, entries) = (vec![vec![], vec![m]], vec![vec![(m, 1, 4)], vec![]]);
        c.file(&regions, &[8, 4], links, entries, 100, 0, s);
        assert!(!c.map.contains_key(&m), "no room for the entry");
        assert_eq!(c.map[&other].idx, 101);
        assert!(
            c.spans.contains_key(&m),
            "the checker has the entry's words"
        );
        c.invalidate(head, s);
        assert!(!c.map.contains_key(&head));
        // (`review/jit-check` finding 8: they stayed until a flush.)
        assert!(
            !c.spans.contains_key(&m),
            "the entry's words went with its region"
        );
        assert!(
            c.map.get(&other).is_none_or(|i| i.idx == 0),
            "the region calling the entry stayed compiled"
        );
    }

    /// The stale-code checker at a region's entry reads the member's words and
    /// the later members' (all it can run: an entry is in a region without a
    /// `loop`), not the head's: a guest may rewrite a block it no longer runs
    /// without an IC (the review after PERF loop 74).
    #[test]
    fn the_checker_at_an_entry_reads_what_it_can_run() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let nop = 0xd503_201fu32;
        for k in 0..12u64 {
            mem.write(0x100 + 4 * k, 4, nop as u64).unwrap();
        }
        let mut c = Cache::new(Config {
            check: true,
            ..Config::DEFAULT
        });
        c.tolerant = true;
        let s = &mut Stats::default();
        let block = |key: u64| block::Block {
            key,
            va: key,
            words: vec![nop; 4],
        };
        let r = block::Region {
            blocks: vec![block(0x100), block(0x110), block(0x120)],
            tier: None,
            returns: vec![],
            follows: vec![],
        };
        c.info(0x100, || 4).queued = true;
        let entries = vec![vec![(0x110, 1, 4), (0x120, 2, 4)]];
        c.file(&[r], &[12], vec![vec![]], entries, 100, 0, s);
        // The head rewritten, without an IC: only a way in at the head runs it.
        mem.write(0x104, 4, 0xd503_203f).unwrap(); // yield
        assert!(
            !c.check(0x100, &mem, s),
            "the head's way in runs the new word"
        );
        assert!(c.check(0x110, &mem, s) && c.check(0x120, &mem, s));
        // A later member rewritten: the ways in before it run it.
        mem.write(0x124, 4, 0xd503_203f).unwrap();
        assert!(!c.check(0x110, &mem, s) && !c.check(0x120, &mem, s));
        assert_eq!(s.stale, 3);
    }

    /// The checker's check of a block that still matches takes no lock: a
    /// vCPU checking at every entry otherwise kept the cache's lock from
    /// another one checking long blocks, its polls with it, for tens of ms
    /// (#327). A changed word, and a drop, still reach the cache's check.
    #[test]
    fn a_check_that_matches_takes_no_lock() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let nop = 0xd503_201fu32;
        for k in 0..8u64 {
            mem.write(0x100 + 4 * k, 4, nop as u64).unwrap();
        }
        let mut c = Cache::new(Config {
            check: true,
            ..Config::DEFAULT
        });
        c.tolerant = true;
        let s = &mut Stats::default();
        let block = |key: u64| block::Block {
            key,
            va: key,
            words: vec![nop; 4],
        };
        for key in [0x100, 0x110] {
            c.info(key, || 4).queued = true;
        }
        let rs = [
            block::Region::from(block(0x100)),
            block::Region::from(block(0x110)),
        ];
        c.file(
            &rs,
            &[4, 4],
            vec![vec![], vec![]],
            vec![vec![], vec![]],
            100,
            0,
            s,
        );
        let mut j = Jit::new(c);
        let locks = |j: &Jit| j.table.stats.locks;
        assert!(j.check(0x100, &mem) && j.check(0x110, &mem));
        let n = locks(&j);
        for _ in 0..4 {
            assert!(j.check(0x100, &mem) && j.check(0x110, &mem));
        }
        assert_eq!(locks(&j), n, "checks that match took the lock");
        // Rewritten without an IC: the cache's check counts it.
        mem.write(0x104, 4, 0xd503_203f).unwrap(); // yield
        assert!(!j.check(0x100, &mem) && locks(&j) == n + 1);
        assert_eq!(j.table.stats.stale, 1);
        // Back as it was. An IC on another page keeps the copies; one on
        // theirs drops them.
        mem.write(0x104, 4, nop as u64).unwrap();
        j.cache.lock().invalidate(0x2000, &mut Stats::default());
        assert!(j.check(0x110, &mem) && locks(&j) == n + 1);
        j.cache.lock().invalidate(0x100, &mut Stats::default());
        assert!(j.check(0x110, &mem) && locks(&j) == n + 2);
        assert!(j.check(0x110, &mem) && locks(&j) == n + 2);
    }

    /// RAM of NOPs at 0x0..0x1000 and a tolerant checking cache, for the
    /// checker's tests (the `review/jit-check` findings).
    fn checking() -> (Vec<u128>, Cache) {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` is 16-byte aligned; the caller's `Mem` over it lives
        // no longer than the returned vector.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        for k in 0..0x400u64 {
            mem.write(4 * k, 4, NOP as u64).unwrap();
        }
        let mut c = Cache::new(Config {
            check: true,
            ..Config::DEFAULT
        });
        c.tolerant = true;
        (ram, c)
    }

    const NOP: u32 = 0xd503_201f;
    const YIELD: u64 = 0xd503_203f;

    /// A region of 4-NOP blocks at `keys`.
    fn nops(keys: &[u64]) -> block::Region {
        let block = |key: u64| block::Block {
            key,
            va: key,
            words: vec![NOP; 4],
        };
        block::Region {
            blocks: keys.iter().map(|&k| block(k)).collect(),
            tier: None,
            returns: vec![],
            follows: vec![],
        }
    }

    /// A key filed again without a drop (a tier-up's region over its head
    /// compiled alone) gets the new words in each vCPU's copy: a copy of the
    /// head's words alone passed a rewrite of the region's later member
    /// (`review/jit-check` finding 1).
    #[test]
    fn a_key_filed_again_reaches_the_copies() {
        let (mut ram, mut c) = checking();
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let s = &mut Stats::default();
        c.info(0x100, || 4).queued = true;
        c.file(
            &[nops(&[0x100])],
            &[4],
            vec![vec![]],
            vec![vec![]],
            100,
            0,
            s,
        );
        let mut j = Jit::new(c);
        assert!(j.check(0x100, &mem), "copied");
        // Its loop region, headed by the same key.
        j.cache.lock().file(
            &[nops(&[0x100, 0x110])],
            &[8],
            vec![vec![]],
            vec![vec![]],
            101,
            0,
            s,
        );
        mem.write(0x114, 4, YIELD).unwrap();
        assert!(!j.check(0x100, &mem), "the region's member rewritten");
    }

    /// A block entered as a member of two regions is checked for the words
    /// either can run: the second's filing kept the first's words from the
    /// check of the first's entry, which runs on past the second's members
    /// (`review/jit-check` finding 2).
    #[test]
    fn an_entry_of_two_regions_is_checked_for_both() {
        let (mut ram, mut c) = checking();
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let s = &mut Stats::default();
        for key in [0x100, 0x0f0] {
            c.info(key, || 4).queued = true;
        }
        let one = nops(&[0x100, 0x110, 0x120]);
        c.file(
            &[one],
            &[12],
            vec![vec![]],
            vec![vec![(0x110, 1, 4)]],
            100,
            0,
            s,
        );
        let two = nops(&[0x0f0, 0x110]);
        c.file(
            &[two],
            &[8],
            vec![vec![]],
            vec![vec![(0x110, 1, 4)]],
            101,
            0,
            s,
        );
        assert!(c.check(0x110, &mem, s));
        // The first region's member after the entry, which the second lacks.
        mem.write(0x124, 4, YIELD).unwrap();
        assert!(!c.check(0x110, &mem, s), "the first region's entry runs it");
    }

    /// A check of a key the cache dropped since (another vCPU's IC) passes,
    /// and once it has, the next checks take no lock until this vCPU's
    /// counters move again; a stale block mid-chain is counted once, not at
    /// every lap of its loop (`review/jit-check` finding 3, #327's shape).
    #[test]
    fn a_dropped_or_stale_key_takes_the_lock_once() {
        let (mut ram, mut c) = checking();
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let s = &mut Stats::default();
        for key in [0x100, 0x110] {
            c.info(key, || 4).queued = true;
        }
        let rs = [nops(&[0x100]), nops(&[0x110])];
        c.file(
            &rs,
            &[4, 4],
            vec![vec![], vec![]],
            vec![vec![], vec![]],
            100,
            0,
            s,
        );
        let mut j = Jit::new(c);
        let mut j2 = j.join();
        let locks = |j: &Jit| j.table.stats.locks;
        assert!(j2.check(0x100, &mem) && j2.check(0x110, &mem));
        // Another vCPU's IC drops page 0.
        j.invalidate(0);
        let n = locks(&j2);
        for _ in 0..4 {
            assert!(j2.check(0x100, &mem), "dropped since: passes");
        }
        assert!(locks(&j2) <= n + 1, "a dropped key's checks took the lock");
        // Compiled again (a key copied as dropped, filed anew), then
        // rewritten without an IC: found, and counted once.
        let mut c = j.cache.lock();
        c.info(0x100, || 4).queued = true;
        c.file(
            &[nops(&[0x100])],
            &[4],
            vec![vec![]],
            vec![vec![]],
            102,
            0,
            s,
        );
        drop(c);
        mem.write(0x104, 4, YIELD).unwrap();
        let n = locks(&j2);
        for _ in 0..4 {
            assert!(!j2.check(0x100, &mem), "the new block is stale");
        }
        assert!(locks(&j2) <= n + 1, "a stale key's checks took the lock");
        assert_eq!(j2.table.stats.stale, 1, "a stale block counted per lap");
    }

    /// An IC on a page the cache has no code in changes none of the checker's
    /// words, so it keeps every vCPU's copies: each IC (a JIT guest's: Debian's
    /// boot makes 122 k) relocked every hot key's next check on every vCPU
    /// (`review/worker-end-checker` finding 6).
    #[test]
    fn an_ic_on_a_page_without_code_keeps_the_copies() {
        let (mut ram, mut c) = checking();
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let s = &mut Stats::default();
        c.info(0x100, || 4).queued = true;
        c.file(
            &[nops(&[0x100])],
            &[4],
            vec![vec![]],
            vec![vec![]],
            100,
            0,
            s,
        );
        let mut j = Jit::new(c);
        let mut j2 = j.join();
        assert!(j2.check(0x100, &mem), "copied");
        j.invalidate(0x5000);
        let n = j2.table.stats.locks;
        for _ in 0..2 {
            assert!(j2.check(0x100, &mem));
        }
        assert_eq!(
            j2.table.stats.locks, n,
            "an IC elsewhere relocked the check"
        );
        // Still known as copied: a filing after it reaches the copy.
        j.cache.lock().file(
            &[nops(&[0x100, 0x110])],
            &[8],
            vec![vec![]],
            vec![vec![]],
            101,
            0,
            s,
        );
        mem.write(0x114, 4, YIELD).unwrap();
        assert!(!j2.check(0x100, &mem), "the region's member rewritten");
        // An IC that drops the key reaches the copy too.
        j.invalidate(0x100);
        let n = j2.table.stats.locks;
        for _ in 0..2 {
            assert!(j2.check(0x100, &mem), "dropped: passes");
        }
        assert_eq!(j2.table.stats.locks, n + 1, "the drop's check locks once");
    }

    /// A region filed again with no drop (a tier-up re-files its head) lists
    /// its entry not filed once among the head's orphans
    /// (`review/worker-end-checker` finding 8).
    #[test]
    fn a_region_filed_again_lists_its_orphan_once() {
        let mut c = Cache::new(Config {
            check: true,
            ..Config::DEFAULT
        });
        let s = &mut Stats::default();
        let (head, m) = (0x4000_0000u64, 0x4000_0040u64);
        c.info(head, || 4).queued = true;
        let mut k = 0u64;
        at_the_bound(&mut c, s, &mut k);
        let block = |key: u64| block::Block {
            key,
            va: key,
            words: vec![0xd503_201f; 4], // NOPs
        };
        let region = || block::Region {
            blocks: vec![block(head), block(m)],
            tier: None,
            returns: vec![],
            follows: vec![],
        };
        for idx in [100, 200] {
            c.file(
                &[region()],
                &[8],
                vec![vec![]],
                vec![vec![(m, 1, 4)]],
                idx,
                0,
                s,
            );
            assert!(!c.map.contains_key(&m), "no room for the entry");
        }
        assert_eq!(c.orphans[&head], [m]);
        assert_eq!(c.spans[&m].len(), 1);
    }

    /// A table below [`MAP_BUCKETS`] full at the same count grows to them,
    /// without a prune.
    #[test]
    fn a_half_table_grows_to_the_bound() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        let mut k = 0u64;
        while c.map.len() < grows_past(MAP_KEYS) {
            c.room(k << 4, s);
            c.info(k << 4, || 1);
            k += 1;
        }
        assert_eq!(c.map.capacity(), c.map.len(), "full at 2^19 buckets");
        c.room(k << 4, s);
        assert_eq!((s.prunes, c.map_full), (0, MAP_BUCKETS / 8 * 7));
    }

    /// The prune allocates nothing: it runs with the heap near its mark,
    /// where an allocation that fails traps (the tables it keeps; the lists
    /// shrink in place).
    #[test]
    fn a_prune_takes_no_memory() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        for k in 0..MAP_KEYS as u64 - 1 {
            let key = (1 << 32) + (k << 4);
            c.info(key, || 1).idx = (k % 64 == 0) as u32 * 7;
            if k % 16 == 0 {
                c.linkers.entry(key).or_default().push(key + 4);
                c.pages.file_head((key >> 12) + 1, key);
            }
        }
        c.added = (RECENT_TICKS as u64 + 1) << TICK_SHIFT;
        let grown = crate::test_heap::grown();
        c.prune(s);
        assert_eq!(
            c.map.len(),
            (MAP_KEYS - 1).div_ceil(64),
            "the compiled ones"
        );
        assert_eq!(crate::test_heap::grown() - grown, 0, "bytes allocated");
    }

    /// A new key whose page index can't grow in a full heap: the cache
    /// rescues, as for the block map's table, instead of trapping.
    #[test]
    fn a_page_index_without_room_rescues() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        for k in 0..100_000u64 {
            let key = (1 << 32) + (k << 4);
            let _ = c.miss(&mut t, key, key, &mem, 1, Some(4));
        }
        assert!(c.map.capacity() > c.map.len() && c.pages.own.capacity() > c.pages.own.len());
        let key = 1 << 40;
        crate::test_heap::full(true);
        let _ = c.miss(&mut t, key, key, &mem, 1, Some(4));
        crate::test_heap::full(false);
        assert_eq!(t.stats.rescues, 1);
        assert_eq!(c.map.len(), 1);
    }

    /// The byte counts take each table whole, its tombstones too (which
    /// `capacity` leaves out): the page index's after ICs.
    #[test]
    fn the_page_index_bytes_count_tombstones() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        let mut p = 0u64;
        while p < 1000 || c.pages.own.capacity() > c.pages.own.len() {
            c.info((1 << 32) + (p << 12), || 1);
            p += 1;
        }
        let whole = c.pages.bytes() - c.pages.lists - 8 * c.pages.own.len() as u64;
        for q in 16..p {
            c.invalidate((1 << 32) + (q << 12), s);
        }
        assert!(c.pages.own.capacity() < p as usize / 2, "no tombstones");
        assert_eq!(
            c.pages.bytes(),
            whole + c.pages.lists + 8 * c.pages.own.len() as u64,
            "the page index's table"
        );
    }

    /// The gauge's key words follow an IC at once.
    #[test]
    fn the_key_gauge_follows_an_ic() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let s = &mut Stats::default();
        for k in 0..1000u64 {
            let _ = c.miss(&mut t, k << 4, k << 4, &mem, 1, Some(4));
        }
        c.invalidate(0x1000, s);
        assert_eq!(c.map.len(), 1000 - 256);
        assert_eq!(
            c.gauge.0[G_KEYS].load(Ordering::Relaxed),
            c.map.len() as u64
        );
        assert_eq!(
            c.gauge.0[G_KEY_BYTES].load(Ordering::Relaxed),
            c.map_bytes()
        );
    }

    /// A key a page for `pages` pages, each homed in the first quarter of a
    /// table of `buckets` (the hash's low bits, hashbrown's h1), its word
    /// `b .+4`: the keys lie in long runs, so a key dropped leaves a tombstone
    /// whatever the table's SIMD group width (16 with SSE2, 8 on aarch64 and
    /// wasm32). Keys spread at random leave too few with groups of 16: a drop
    /// gives its room back unless the run of full slots around it spans a
    /// group.
    fn clustered_keys(mem: &Mem, pages: u64, buckets: u64) -> Vec<u64> {
        use std::hash::BuildHasher;
        let h = KeyBuild::default();
        let keys: Vec<u64> = (0..pages)
            .map(|p| {
                (0..1024)
                    .map(|i| p << 12 | i << 2)
                    .find(|&k| h.hash_one(k) & (buckets - 1) < buckets / 4)
                    .unwrap()
            })
            .collect();
        for &k in &keys {
            mem.write(k, 4, 0x1400_0001).unwrap(); // b .+4
        }
        keys
    }

    /// A table's known blocks count their table whole after ICs dropped
    /// most of them.
    #[test]
    fn the_known_bytes_count_tombstones() {
        const PAGES: u64 = 2048;
        let mut ram = vec![0u128; (PAGES << 12) as usize / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), PAGES << 12) };
        // Full at 1,792 keys in 2,048 buckets.
        let keys = clustered_keys(&mem, PAGES, 2048);
        let mut j = Jit::new(Cache::new(Config::DEFAULT));
        j.table.limit = 1 << 20;
        let mut n = 0;
        while n < 1000 || j.table.known.capacity() > j.table.known.len() {
            let key = keys[n];
            j.cache.lock().info(key, || 1).idx = 7 + n as u32;
            assert_eq!(j.miss(key, key, &mem), Ok((7 + n as u32, 1)));
            n += 1;
        }
        let whole = j.table.stats().known_bytes;
        for &k in &keys[16..n] {
            j.invalidate(k & !0xfff);
        }
        j.fresh(&mem);
        assert!(
            j.table.known.capacity() < n / 2,
            "no tombstones: room for {} keys",
            j.table.known.capacity()
        );
        assert_eq!(
            j.table.stats().known_bytes,
            whole,
            "the known blocks' table"
        );
    }

    /// A table's decoded blocks count their tables whole after ICs dropped
    /// most of them.
    #[test]
    fn the_decoded_bytes_count_tombstones() {
        const PAGES: u64 = 512;
        let mut ram = vec![0u128; (PAGES << 12) as usize / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), PAGES << 12) };
        // Full at 224 keys in 256 buckets.
        let keys = clustered_keys(&mem, PAGES, 256);
        let mut d = interp::block::Cache::new(1 << 20);
        let mut n = 0;
        while n < 200 || d.capacity() > d.len() {
            assert!(d.get(keys[n], &mem).is_some());
            n += 1;
        }
        let whole = d.bytes();
        for &k in &keys[16..n] {
            d.drop_page(k >> 12);
        }
        assert!(
            d.capacity() < n / 2,
            "no tombstones: room for {} keys",
            d.capacity()
        );
        assert_eq!(d.bytes(), whole, "the decoded blocks' tables");
    }

    /// The map's clock doesn't wrap into the keep rules: a key last reported
    /// 256 ticks ago isn't recent, nor one a prune kept long ago (needed then)
    /// once its clock comes round again.
    #[test]
    fn the_map_clock_does_not_wrap_into_recent() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let s = &mut Stats::default();
        let (old, kept) = (0x1000, 0x2000);
        for k in [old, kept] {
            let _ = c.miss(&mut t, k, k, &mem, 1, Some(4));
        }
        c.info(kept, || 4).idx = 7;
        c.added = 256 << TICK_SHIFT;
        c.prune(s);
        assert!(!c.map.contains_key(&old), "256 ticks ago: not recent");
        c.info(kept, || 4).idx = 0;
        c.added = (1 << 16 | 5) << TICK_SHIFT;
        c.prune(s);
        assert!(
            !c.map.contains_key(&kept),
            "kept 2^16 ticks ago: not recent"
        );
    }

    /// A prune keeps what the cache needs (compiled, queued, tiering
    /// blocks), the keys reported in the last [`RECENT_TICKS`] and those
    /// counted [`KEEP_HITS`] times reported in the last [`WARM_TICKS`], with
    /// their counts; the rest go, from the page index too, so an IC still
    /// finds the blocks kept.
    #[test]
    fn a_prune_keeps_what_matters() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let mut t = Table::new(&mut c);
        let s = &mut Stats::default();
        let (compiled, queued, tiering, hot, warm, cold, now) =
            (0x1000, 0x1004, 0x1008, 0x2000, 0x2004, 0x3000, 0x2008);
        for k in [compiled, queued, tiering, hot, warm, cold] {
            let _ = c.miss(&mut t, k, k, &mem, 1, Some(4));
        }
        c.info(compiled, || 4).idx = 7;
        c.info(queued, || 4).queued = true;
        c.info(tiering, || 4).tiering = true;
        let _ = c.miss(&mut t, hot, hot, &mem, 600, Some(4));
        let _ = c.miss(&mut t, warm, warm, &mem, 600, Some(4));
        c.linkers.insert(compiled, vec![0x5000]);
        c.linkers.insert(cold, vec![0x5000]);
        let at = |c: &mut Cache, tick: u64| c.added = tick << TICK_SHIFT;
        // Reported then, kept now: everything.
        c.prune(s);
        let keys = |c: &Cache| {
            let mut k: Vec<u64> = c.map.keys().copied().collect();
            k.sort();
            k
        };
        assert_eq!(keys(&c), [compiled, queued, tiering, hot, warm, cold]);
        // No longer recent: the cold key goes, the warm ones stay.
        at(&mut c, RECENT_TICKS as u64);
        c.prune(s);
        assert_eq!(keys(&c), [compiled, queued, tiering, hot, warm]);
        // `hot` reports again; `warm` doesn't for WARM_TICKS and goes, with
        // its count; `now`, a cold key just reported, stays.
        let _ = c.miss(&mut t, hot, hot, &mem, 1, Some(4));
        at(&mut c, WARM_TICKS as u64);
        let _ = c.miss(&mut t, now, now, &mem, 1, Some(4));
        c.prune(s);
        assert_eq!(keys(&c), [compiled, queued, tiering, hot, now]);
        assert_eq!(c.map[&hot].hits, 602, "its count kept");
        assert_eq!(c.pages.own.len(), 2);
        assert_eq!(c.pages.own[&1], [0, 4, 8], "compiled, queued, tiering");
        assert_eq!(c.pages.lists, 2 * 3 + 2 * 2, "shrunk to fit");
        assert_eq!(c.linkers.keys().copied().collect::<Vec<_>>(), [compiled]);
        assert_eq!(s.prunes, 3);
        // An IC on page 1 still drops the compiled block.
        c.invalidate(0x1000, s);
        assert_eq!(keys(&c), [hot, now]);
        // Run again, a pruned key counts from what its report brings (one here).
        let _ = c.miss(&mut t, cold, cold, &mem, 1, Some(4));
        assert_eq!(c.map[&cold].hits, 1);
    }

    /// A prune that would leave more than half of [`MAP_KEYS`] keeps only
    /// the needed keys, and flushes if even those are too many.
    #[test]
    fn a_prune_of_hot_keys_falls_back() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        // Warm, not recent, too many: the needed and the recent ones stay.
        c.added = (RECENT_TICKS as u64) << TICK_SHIFT;
        for k in 0..(MAP_KEYS / 2 + 10) as u64 {
            let i = c.info(k << 2, || 4);
            (i.hits, i.age) = (KEEP_HITS, 0);
        }
        c.info(1 << 40, || 4).idx = 9;
        c.info(1 << 41, || 4).age = RECENT_TICKS;
        c.prune(s);
        assert_eq!(c.map.len(), 2, "the compiled and the recent one");
        // Recent, too many: the needed ones.
        for k in 0..(MAP_KEYS / 2 + 10) as u64 {
            c.info(k << 2, || 4).age = RECENT_TICKS;
        }
        c.prune(s);
        assert_eq!(c.map.len(), 1, "only the compiled one");
        assert_eq!(s.flushes, 0);
        for k in 0..(MAP_KEYS / 2 + 10) as u64 {
            c.info(k << 2, || 4).idx = 9;
        }
        c.prune(s);
        assert!(c.map.is_empty());
        assert_eq!((s.flushes, s.prunes), (1, 3));
    }

    /// Without room in the heap the cache flushes and frees its maps.
    #[test]
    fn a_rescue_frees_the_maps() {
        let mut c = Cache::new(Config::DEFAULT);
        let s = &mut Stats::default();
        for k in 0..10_000u64 {
            c.info(k << 2, || 4).idx = 9;
        }
        c.rescue(s);
        assert!(c.map.capacity() == 0 && c.pages.own.capacity() == 0 && c.pages.bytes() == 0);
        assert_eq!((s.flushes, s.rescues, s.map_rescues), (1, 1, 1));
    }

    /// Module bytes held for tables that haven't taken them stay under
    /// [`HELD_MAX`]: the oldest go, and a table that lacked them flushes the
    /// cache when its dispatcher catches up. Bytes every table has taken go
    /// at once.
    #[test]
    fn held_module_bytes_are_capped() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut c = Cache::new(Config::DEFAULT);
        let (mut t, mut u) = (Table::new(&mut c), Table::new(&mut c));
        (t.xmiss, u.xmiss) = (true, true);
        let log = |c: &mut Cache, mib: usize| {
            c.log.push(Logged {
                slot: MISS_SLOTS,
                n: 1,
                seq: 0,
                bytes: vec![0u8; mib << 20].into(),
                tiers: Vec::new(),
            });
            c.held += (mib as u64) << 20;
            c.shed();
        };
        log(&mut c, 1);
        t.sync(&mut c, &mem);
        assert_eq!(c.held, 1 << 20, "u hasn't taken it");
        u.sync(&mut c, &mem);
        assert_eq!((c.held, c.freed), (0, 1));
        assert_eq!(c.gauge.0[G_HELD].load(Ordering::Relaxed), 0);
        // u falls behind by more than HELD_MAX: the oldest bytes go.
        log(&mut c, 40);
        t.sync(&mut c, &mem);
        log(&mut c, 40);
        assert_eq!((c.held, c.freed), (40 << 20, 2));
        t.sync(&mut c, &mem);
        assert!(!t.lagging && t.installed == 3, "t took both in time");
        let epoch = c.epoch;
        u.catch_up(&mut c, &mem);
        assert_eq!((u.stats.lag_flushes, u.stats.flushes), (1, 1));
        assert!(!u.lagging && c.epoch == epoch + 1 && c.held == 0 && u.todo.is_empty());
    }

    /// The modules [`Cache::install`] emits count in the held bytes until
    /// every table has taken them, and past [`HELD_MAX`] the oldest go there
    /// too (the test above logs its modules by hand).
    #[test]
    fn installed_modules_count_in_the_held_bytes() {
        let mut ram = vec![0u128; 0x2000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x2000) };
        for at in [0x1000, 0x1010, 0x1020] {
            mem.write(at, 4, 0x9100_0400).unwrap(); // add x0, x0, #1
            mem.write(at + 4, 4, 0xd65f_03c0).unwrap(); // ret
        }
        let mut c = Cache::new(Config::DEFAULT);
        let (mut t, mut u) = (Table::new(&mut c), Table::new(&mut c));
        c.xmiss = Some(1);
        (t.xmiss, t.base, u.xmiss, u.base) = (true, 1, true, 1);
        let emit = |c: &mut Cache, t: &mut Table, k: u64| {
            c.info(k, || 2).queued = true;
            c.pending.push((k, k));
            let regions = c.plan(&mem);
            c.install(t, regions, &mem, c.budget()).expect("installed");
            c.log.last().unwrap().bytes.len() as u64
        };
        let held = |c: &Cache| {
            c.log[c.freed..]
                .iter()
                .map(|l| l.bytes.len() as u64)
                .sum::<u64>()
        };
        let a = emit(&mut c, &mut t, 0x1000);
        assert!(a > 0 && c.held == a, "held {} for a module of {a}", c.held);
        t.sync(&mut c, &mem);
        assert_eq!(c.held, a, "u hasn't taken it");
        u.sync(&mut c, &mem);
        assert_eq!((c.held, c.freed), (0, 1));
        // u falls behind: an install past HELD_MAX drops the oldest bytes.
        c.log.push(Logged {
            slot: c.next,
            n: 0,
            seq: 0,
            bytes: vec![0u8; HELD_MAX as usize].into(),
            tiers: Vec::new(),
        });
        c.held += HELD_MAX;
        t.sync(&mut c, &mem);
        let b = emit(&mut c, &mut t, 0x1010);
        assert_eq!((c.freed, c.held), (2, b), "the big one went");
        assert_eq!(c.held, held(&c));
        let d = emit(&mut c, &mut t, 0x1020);
        assert_eq!((c.held, held(&c)), (b + d, b + d));
        u.catch_up(&mut c, &mem);
        assert_eq!(u.stats.lag_flushes, 1, "u lacked the big one");
    }

    /// A table's decoded blocks start over at their key bound too (blocks of
    /// one micro-op, or none, fill the map before the arena).
    #[test]
    fn decoded_keys_are_bounded() {
        let mut ram = vec![0u128; 0x10000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x10000) };
        for a in (0..0x10000).step_by(4) {
            mem.write(a, 4, 0x1400_0001).unwrap(); // b .+4
        }
        let mut d = interp::block::Cache::new(1024 * interp::block::KEY_UOPS);
        for a in (0..0x10000u64).step_by(4) {
            assert_eq!(d.get(a, &mem).map(<[_]>::len), Some(1));
        }
        assert_eq!(d.clears, 0x4000 / 1024 - 1);
        assert!(d.bytes() > 0);
        d.rescue();
        assert_eq!((d.rescues, d.clears, d.bytes()), (1, 0x4000 / 1024, 0));
        // ICs leave tombstones: with 1,700 keys live of a bound of 1,792, a
        // page decoded and an old one dropped at a time, its table never
        // doubles past the 2,048 buckets that hold them (1,792 at 7/8).
        let mut ram = vec![0u128; (8 << 20) / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 8 << 20) };
        for p in 0..2048u64 {
            mem.write(p << 12, 4, 0x1400_0001).unwrap(); // b .+4
        }
        let mut d = interp::block::Cache::new(1792 * interp::block::KEY_UOPS);
        let mut most = 0;
        for p in 0..50_000u64 {
            assert!(d.get((p % 2048) << 12, &mem).is_some());
            if p >= 1700 {
                d.drop_page((p - 1700) % 2048);
            }
            most = most.max(d.capacity());
        }
        assert!(most <= 1792, "{most}");
    }

    /// A table's decoded blocks at the size that holds their key bound, with
    /// no room and exactly half its keys, start over rather than double
    /// (as the block map: [`a_full_table_at_half_its_keys_prunes`]).
    #[test]
    fn decoded_keys_at_half_start_over() {
        const PAGES: u64 = 4096;
        let mut ram = vec![0u128; (PAGES << 12) as usize / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), PAGES << 12) };
        for p in 0..PAGES {
            mem.write(p << 12, 4, 0xd400_0001).unwrap(); // svc #0: no micro-ops
        }
        // 1,792 keys at most: 2,048 buckets, half of them 896.
        let mut d = interp::block::Cache::new(1792 * interp::block::KEY_UOPS);
        let half = grows_past(1792);
        let key = |p: u64| (p % PAGES) << 12;
        let (mut new, mut old) = (0, 0);
        // Filled, then most dropped: tombstones.
        while d.len() < 1791 {
            assert!(d.get(key(new), &mem).is_none());
            new += 1;
            assert_eq!(d.clears, 0, "started over at {} keys", d.len());
        }
        assert_eq!(d.capacity(), 1792);
        while d.len() >= half {
            d.drop_page(old % PAGES);
            old += 1;
        }
        // Then to no room at exactly half. A key dropped gives its room back or leaves a tombstone by the run of
        // full slots around it, counted in groups of the table's SIMD width (16 with SSE2, 8 on aarch64 and wasm32):
        // so the steps aren't fixed, the room left steers them (a new key while there's room, or below half; else an
        // old one dropped).
        loop {
            let (n, cap) = (d.len(), d.capacity());
            if cap == n && n == half {
                break;
            }
            if cap > n || n < half {
                assert!(d.get(key(new), &mem).is_none());
                new += 1;
                assert_eq!(d.clears, 0, "started over at {} keys", d.len());
            } else {
                d.drop_page(old % PAGES);
                old += 1;
            }
            assert!(
                new - old < PAGES && new < 10_000_000,
                "never ran out of room"
            );
        }
        assert_eq!((d.len(), d.clears), (half, 0));
        assert!(d.get(key(new), &mem).is_none());
        assert!(d.capacity() <= 1792, "doubled to {}", d.capacity());
        assert_eq!(d.clears, 1);
    }

    /// Module numbers wrap (u32), and 0 is a module the worker didn't take.
    #[test]
    fn the_ready_word_compares_with_wrapping() {
        assert!(reached(0, 0) && reached(5, 5) && reached(5, 1));
        assert!(!reached(5, 6) && !reached(0, 1));
        assert!(reached(3, u32::MAX) && !reached(u32::MAX, 3));
    }

    #[test]
    fn helpers_retire_or_exit_like_the_interpreter() {
        let mut ram = vec![0u128; 0x1000 / 16];
        // SAFETY: `ram` outlives `mem` and is 16-byte aligned.
        let mem = unsafe { Mem::new(ram.as_mut_ptr().cast(), 0x1000) };
        let mut v = Vcpu::new(Cpu::default());
        v.jit.mem = &mem;
        v.cpu.x[2] = 5;
        let p: *mut Vcpu = &mut *v;
        // add x1, x2, #3 at 0x40: retires, PC past it.
        assert_eq!(unsafe { jit_exec_flat(p, 0x91000c41, 0x40) }, 0);
        assert_eq!((v.cpu.x[1], v.cpu.pc, v.jit.exit), (8, 0x44, None));
        // ldr x0, [x2] with x2 past RAM: a fault, PC back on it.
        v.cpu.x[2] = 0x10_0000;
        let p: *mut Vcpu = &mut *v;
        assert_eq!(unsafe { jit_exec_mmu(p, 0xf9400040, 0x44) }, 1);
        assert!(matches!(v.jit.exit, Some(Exit::Fault(_))));
        assert_eq!(v.cpu.pc, 0x44);
    }
}
