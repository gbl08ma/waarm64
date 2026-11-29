// The machine worker (docs/frontend.md): boots one of web/app/machine.ts's
// machines under the JIT, realtime with a worker per vCPU (web/vm.ts), and runs
// it until it stops, talking to the page through web/app/protocol.ts. It
// drains the serial console after every `runAsync` (which returns as soon as
// there's new output) and posts the text, and draws the screen on the page's
// canvas (transferred) on its own animation frames; serial input comes in on a
// port straight to the VM, and the keyboard and tablet ports go to the device
// worker. What stops a machine from starting or running is sorted into a
// `Problem` with an error a user can act on (docs/frontend.md "Errors"; web/app/worker-errors.ts): the worker renders
// no words, it posts messages (web/msg.ts) and errors (`toWire`) for the page to say. This module holds the run's state,
// the start and the run loop; what a start fetches and makes is web/app/worker-start.ts's, snapshots and suspension
// web/app/worker-snapshot.ts's.
import { bootVm, type Memories, type Restore, type Vm } from '../vm.ts';
import { compileCore, Exit, PSCI_SYSTEM_OFF } from '../core.ts';
import { msg, MsgError } from '../msg.ts';
import { dropSuspend } from '../overlay.ts';
import { lzCodec } from '../lz.ts';
import type { SnapshotHeader } from '../snapshot-file.ts';
import type { RestorePhases } from '../snapshot.ts';
import type { DeviceSpec } from '../devices.ts';
import { firmwareFiles } from './firmware-files.ts';
import { MACHINES, readiness, type Machine } from './machine.ts';
import { Signal } from './memory.ts';
import type { ToWorker } from './protocol.ts';
import { finishSpecs, lateCaps, startCaps, type StartMessage } from './worker-devices.ts';
import { explain, notResumed } from './worker-errors.ts';
import { sessionOf, type Session } from './worker-header.ts';
import { asked } from './worker-profile.ts';
import { stopRam } from './worker-ram.ts';
import { answerLoaded, post, postLoaded, state } from './worker-post.ts';
import { flashLoaded, keepFlash } from './worker-flash.ts';
import { limitJit, status, watchKeyboard } from './worker-status.ts';
import { checkSnapshot, saveSnapshot, spareBuffer, suspend, TAIL, type Running } from './worker-snapshot.ts';
import { saveSettled } from './worker-saving.ts';
import {
  loadPhases,
  bootOptions,
  checkSplit,
  devicesOf,
  fetchParts,
  ioOf,
  openRestore,
  releasing,
  planOf,
  showScreen,
  handOver,
  starting,
  suspendedCopy,
  warming,
  type Plan,
} from './worker-start.ts';

const PANIC = 'Kernel panic - not syncing'; // i18n-ignore: the guest kernel's line

let vm: Vm | undefined;
/** The VM being booted: it may hold the overlay before `bootVm` returns it. */
let booting: Promise<Vm> | undefined;
let stopping = false;
/** Whether the machine is being stopped: read after an `await`, which `stopping` may have changed across. */
const stopped = () => stopping;
/** The machine this worker was started for. */
let current: Machine | undefined;
/** The OPFS directory of the machine's variable store and suspended copy (the start message's `home`). */
let home: string | undefined;
/** `?stageroom=`'s room for a file save's staging file (docs/frontend.md "Query parameters"). */
let stageRoom: number | undefined;
let up: (() => void) | undefined; // the run's: says `running` once (from the guest's sign: `up`)

self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  switch (m.type) {
    case 'start':
      start(m).catch((err: unknown) => {
        // A failed start is this worker's end: the page terminates it next (web/app/run/run.ts `close`), and the
        // warm workers end with it, with those the start ended (a terminate here, just before, stranded both threads
        // in Chromium: #286, https://github.com/gbl08ma/waarm64/issues/330).
        starting.settle(true);
        warming.end({ ending: true });
        if (stopping) return;
        const [problem, error] = explain(err, MACHINES[m.config.machine], { restoring, ramMiB });
        state(vm ? 'crashed' : 'failed', { error, problem });
      });
      break;
    case 'snapshot':
      void saveSnapshot(running(), m.id, m.handle, m.keep, m.whole, m.stage);
      break;
    case 'suspend':
      void suspend(running(), m.id);
      break;
    case 'snapshot-spare':
      return spareBuffer(m.id, m.buffer);
    case 'snapshot-check':
      void checkSnapshot(running(), m.id, m.what);
      break;
    case 'caps':
      return lateCaps.got(m.caps);
    case 'wake':
      return vm?.wake();
    case 'up':
      return up?.();
    case 'recorded':
      return answerLoaded();
    case 'stop':
      stopping = true;
      answerLoaded(); // a start waiting for the page's answer to `loaded` ends (`stopped`)
      starting.settle(true); // what the start ended goes with this worker
      stopRam(); // at once: its idle end, due meanwhile, would terminate it just before this worker's end
      void (async () => {
        // A save in progress ends first (a staged file's copy goes on after the resume), within the page's wait for it.
        await saveSettled();
        // A machine still booting is closed once it's there (its device worker may have the overlay open).
        const v = vm ?? (await booting?.catch(() => undefined));
        if (v && current) await shutdown(v);
        post({ type: 'stopped' });
      })();
      break;
    default:
      asked(vm, m); // the profilers, the heap, the disks' compaction
  }
};

/** Stops `v` and keeps its variable store (firmware machines); once per machine. */
let closed: Promise<void> | undefined;
const shutdown = (v: Vm) =>
  (closed ??= (async () => {
    // The vCPUs stop at once; the flash isn't written after that. The page terminates this worker next: its own
    // workers are left to that end (web/worker-end.ts `endWithOwner`).
    await v.close({ ending: true });
    await keepFlash(v, home);
  })());

/** The RAM of the machine being started, MiB (the page's choice, or a snapshot's). */
let ramMiB = 0;
/** What this machine is, for a snapshot's header (docs/frontend.md "Snapshots"). */
let session: Session | undefined;
/** The core, compiled once: `bootVm` and the snapshot codec both take the module. */
let core: WebAssembly.Module | undefined;
let codecP: ReturnType<typeof lzCodec> | undefined;
const codec = () => {
  if (!core) throw new Error('the snapshot codec before the core is compiled');
  return (codecP ??= lzCodec(core));
};
/** The tail of the serial output posted so far: a snapshot carries it, so a restored terminal isn't empty. */
let serialTail = '';
/** The machine was suspended: its run loop ends without a word (the state is `suspended`). */
let isSuspended = false;
/** `bootVm` has the snapshot: the disk's overlay may be replaced. */
let restoring = false;
/** The running machine's device specs, by slot. */
let liveSpecs: DeviceSpec[] = [];

/** Whether the disk in `slot` is a stored disk written in place (its overlay is its store: `disks/<id>`). */
const inPlace = (slot: number) => {
  const d = liveSpecs.at(slot);
  return d?.type === 'blk' && !!d.overlay?.startsWith('disks/');
};

/** The running machine for a snapshot or a suspension; none while it boots, stops or has stopped. */
function running(): Running | undefined {
  const [v, machine] = [vm, current];
  if (!v || !session || !machine || stopping || closed) return undefined;
  return {
    vm: v,
    session,
    machine,
    home,
    serial: () => serialTail,
    inPlace,
    stopping: stopped,
    codec,
    close: () => {
      isSuspended = true;
      return shutdown(v);
    },
    stageRoom,
  };
}

/** The machine a snapshot (or a suspended copy) says, with its restore. */
async function fromSnapshot(m: StartMessage, machine: Machine, snapshot: Blob, resume: boolean) {
  // The snapshot's RAM (the machine's from here, for a failure to get its memory: `Reached`).
  const r = await openRestore(snapshot, m, machine, resume, await codec(), warming.pooled, (p) => (ramMiB = p.ramMiB));
  // Its guest's leases renewed once the page's connections are up; a template's identity too (web/snapshot-file.ts `asTemplate`).
  post({ type: 'restored', template: !resume && r.header.template === true });
  ramMiB = r.plan.ramMiB;
  serialTail = r.serial;
  return r;
}

/**
 * What a start fetches and makes before the machine: the core compiled, the kernel and initrd, the firmware
 * configuration (web/app/firmware-files.ts: the credentials, the units' OEM strings, the agent) and the saved variable
 * store; none when the machine is stopped meanwhile.
 */
async function prepare(m: StartMessage, machine: Machine, snapshot: boolean) {
  const parts = await fetchParts(m, machine, snapshot, stopped);
  if (stopped()) return undefined;
  const wasm = await compileCore(parts.wasm);
  core = wasm;
  const flash = flashLoaded(await parts.flash);
  const files = firmwareFiles(m, await parts.agent);
  const firmware = files ? { flash, fwCfg: files } : undefined;
  return { core: wasm, kernel: parts.kernel, initrd: parts.initrd, firmware, heads: parts.heads };
}

async function start(m: StartMessage, note?: unknown): Promise<void> {
  const t0 = performance.now();
  const machine: Machine = (current = MACHINES[m.config.machine]);
  home = m.home;
  stageRoom = m.config.dev.stageRoom;
  state('loading');
  const resume = await suspendedCopy(m, home);
  const snapshot: Blob | undefined = m.snapshot ?? resume;
  warming.begin(!snapshot, starting);
  /** A suspended machine that can't be resumed is dropped, and the machine boots (saying why, as a note: no problem). */
  const bootInstead = async (err: unknown) => {
    if (home) await dropSuspend(home).catch(() => undefined); // the boot goes on, as when it was dropped
    restoring = false;
    return start(
      { ...m, resume: false },
      new MsgError('machine:worker.notResumed', undefined, {
        cause: new MsgError('machine:worker.notResumed.cause', undefined, { cause: err }),
      }),
    );
  };
  const parts = await prepare(m, machine, !!snapshot);
  if (!parts || stopped()) return;
  const prepared = performance.now();
  ramMiB = m.config.ram.mib;
  let plan = planOf(m, machine);
  let restore: Restore | undefined;
  let specs: DeviceSpec[] | undefined;
  let header: SnapshotHeader | undefined;
  let restored: RestorePhases | undefined;
  /** A restore's memories, made and filled with RAM by its one pass. */
  let memories: Memories | undefined;
  /** The restore's load's pool closed (it is by `fill`'s end; a start that ends before that closes it here). */
  let release: (() => void) | undefined;
  if (snapshot) {
    try {
      const r = await fromSnapshot(m, machine, snapshot, !!resume);
      ({ plan, restore, specs, header, phases: restored, release, memories } = r);
    } catch (err) {
      if (resume && !stopped()) return bootInstead(err);
      throw err;
    }
    restoring = !resume;
  }
  const made = await releasing(release, async () => {
    const caps = await startCaps(m, lateCaps.later); // a 3D start's that came after it: nothing touched yet
    if (stopped()) return undefined;
    checkSplit(plan, m, machine, !!snapshot);
    const devices = (liveSpecs = finishSpecs(devicesOf(plan, m, machine, specs), { caps, heads: parts.heads }));
    session = sessionOf(m, plan);
    booting = bootVm(parts.core, {
      ...bootOptions(m, machine, plan, parts, devices, restore, warming.take()),
      memories,
    });
    try {
      return { devices, v: (vm = await booting) };
    } catch (err) {
      if (resume && !stopped() && !handOver.done) return { instead: err };
      // Once the device worker has the start message's ports and canvas (transferred), no boot can be made from them
      // here: the start fails, its suspended copy kept for Resume or Boot instead (the page's next start sends new ones).
      throw resume && !stopped() ? notResumed(err, machine, { restoring: false, ramMiB }) : err;
    }
  });
  restore = undefined; // the boot's: this start awaits the machine's run, and kept it for the machine's life
  if (!made || stopped()) return; // `stop` closes it
  if ('instead' in made) return bootInstead(made.instead);
  const { devices, v } = made;
  await booted(v, m, { header, resume: !!resume, note });
  // A start from a snapshot says where its time went, once it runs (for tools: `#message[data-load]`), and its vCPUs
  // wait for the page's answer: the page records a restore's disks as the machine's first, so the guest writes nothing
  // before that record, and a record refused (the storage full) leaves the restore whole to undo (docs/machines.md §5.2).
  if (restored && !stopped()) await postLoaded(loadPhases(t0, prepared, restored));
  if (stopped()) return; // stopped while the page answered `loaded`: `stop` closes it
  starting.settle(false); // the machine runs: what the start ended goes now
  const marker = m.config.dev.guestReadyOnly ? undefined : machine.ready; // `?ready=guest`: only the guest's signs
  return run({ ...machine, ready: marker }, plan, ioOf(plan, m, machine, devices), !!snapshot);
}

/**
 * The booted machine before it runs: a resumed one's suspended copy is dropped, a restore's variable store is kept again, the framebuffer is shown; and its state posted
 * (booting, with the boot's `note`; or running where it was, the terminal as it was).
 */
async function booted(v: Vm, m: StartMessage, o: { header?: SnapshotHeader; resume: boolean; note: unknown }) {
  // The resumed machine is about to write its disk: its suspended copy is void from here.
  if (o.resume && home) await dropSuspend(home);
  if (o.header) await keepFlash(v, home); // the restore deleted the copy beside the overlay: the bank the machine has goes back
  showScreen(v, m);
  if (!o.header) return state('booting', { error: o.note });
  if (serialTail) post({ type: 'serial', data: serialTail, replay: true }); // what the terminal showed when it was saved
  state('running', { note: o.resume ? msg('machine:worker.resumed') : undefined });
}

/**
 * Runs the booted machine until it stops: its serial output posted and watched for the guest's ready marker and a
 * panic (or the guest's own sign: `up`), its status posted every second. `restore`: from a snapshot, where the machine was (running already).
 */
async function run(machine: Machine, plan: Plan, io: Parameters<typeof status>[6], restore: boolean): Promise<void> {
  if (!vm) return;
  const { ncpus } = plan;
  const t0 = performance.now();
  const ready = readiness(machine.ready, restore, () => state('running')); // restored: where it was, no marker to wait for
  up = ready.up;
  let panicked = false;
  let tail = ''; // the last output, for markers split across drains
  let loopAt = performance.now(); // the run loop's last iteration
  let loopMax = 0;
  const output = (text: string) => {
    if (!text) return;
    post({ type: 'serial', data: text });
    serialTail = (serialTail + text).slice(-TAIL);
    // The panic is looked for in the new text with the end of the old (a line split between drains), before that end is
    // cut to 256 characters: a loaded host drains the panic line and its whole stack trace at once, and a cut first lost it.
    const seen = tail + text;
    tail = seen.slice(-256);
    ready.serial(text);
    const at = seen.indexOf(PANIC);
    // The guest hangs (or resets, with panic=N: the page keeps the crash on show rather than restarting).
    if (!panicked && at >= 0 && seen.includes('\n', at)) {
      panicked = true;
      state('crashed', {
        error: new MsgError('machine:worker.panic', undefined, {
          cause: new MsgError('machine:worker.panic.cause', undefined, { cause: seen.slice(at).split('\n')[0].trim() }),
        }),
        problem: 'panic',
      });
    }
  };
  // Once a second on a timer, not from the loop: a stuck loop then shows in `loopAgeMs` rather than as silence.
  let ticks = 0;
  const signal = new Signal();
  const timer = setInterval(() => {
    // A tab can close without a shutdown: the variable store is kept as it changes (every 5 s at most).
    if (machine.firmware && ++ticks % 5 === 0) void keepFlash(vm!, home);
    const now = performance.now();
    const st = status(vm!, ncpus, ramMiB, now - t0, loopMax, now - loopAt, io, signal);
    limitJit(vm!, st);
    post({ type: 'status', status: st });
    loopMax = 0;
  }, 1000);
  const kbdTimer = watchKeyboard(vm, plan.here);
  try {
    for (;;) {
      const r = await vm.runAsync(1e9); // while a snapshot pauses the VM this keeps returning BUDGET
      if (stopping || isSuspended) return;
      output(vm.drain());
      const now = performance.now();
      loopMax = Math.max(loopMax, now - loopAt);
      loopAt = now;
      if (r.kind === Exit.BUDGET || r.kind === Exit.TX_FULL) continue;
      // Every vCPU has stopped.
      output(vm.drain());
      await shutdown(vm);
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by `output`, a closure the types don't follow
      if (panicked)
        return; // said
      else if (r.kind === Exit.PSCI) state(r.x[0] === PSCI_SYSTEM_OFF ? 'off' : 'rebooting');
      else
        state('crashed', {
          error:
            r.kind === Exit.UNIMPLEMENTED
              ? new MsgError('machine:worker.stopped.unimplemented', undefined, {
                  cause: new MsgError('machine:worker.stopped.unimplemented.cause', { pc: vm.pc().toString(16) }),
                })
              : new MsgError('machine:worker.stopped.exit', { exit: r.kind }),
          problem: 'emulator',
        });
      return;
    }
  } finally {
    up = undefined;
    clearInterval(timer);
    clearInterval(kbdTimer);
  }
}
