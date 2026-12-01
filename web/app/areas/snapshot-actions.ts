// Snapshots (docs/frontend.md "Snapshots", docs/machines.md §5.2): the running machine, RAM and disk changes and all,
// saved to a file or kept in the browser, and Suspend (docs/frontend.md "Suspend"). Restoring and loading one is
// web/app/areas/snapshot-restore.ts.
import { describe, msg, MsgError, t, type Msg } from '../../i18n.ts';
import type { SnapshotDisk } from '../../snapshot.ts';
import { SNAPSHOT_VERSION } from '../../snapshot-file.ts';
import { ask } from '../ask.svelte.ts';
import { askPersist } from '../storage-report.ts';
import type { ToWorker } from '../protocol.ts';
import { newId } from '../shape.ts';
import { snapshotPath } from '../store.ts';
import type { Core } from '../run/core.ts';
import { progressText, withNote } from '../run/messages.ts';
import type { Run } from '../run/run.ts';
import { download, savePicker } from './disk-export.ts';
import { dropDownload, holdStaging, keepForDownload, removeStale } from '../../snapshot-stage.ts';
import { snapshotNumbers, suspendNumbers, type Done } from './snapshot-numbers.ts';
import { isLive, power } from './power.svelte.ts';

/** What `emptyPorts` detached, to attach again after. */
export type Unplugged = Awaited<ReturnType<NonNullable<Run['usb']>['detachAll']>>;
export type SnapshotDeps = Core & {
  /** Snapshot and Suspend need the USB ports empty (web/app/areas/usb-actions.ts). */
  emptyPorts(r: Run, what: 'snapshot' | 'suspend', before?: () => Promise<boolean>): Promise<Unplugged | undefined>;
  plugBack(r: Run, was: Unplugged | undefined): Promise<void>;
  /** The bytes a snapshot would hold for the 3D resources (the GPU worker's count; web/app/areas/snapshot-asks.ts). */
  askBytes(r: Run): Promise<number>;
  /** The error a snapshot or a suspend would end with now for a device's reason (the worker's `snapshot-check`, snapshot-asks.ts), or none. */
  refusal(r: Run, what: 'snapshot' | 'suspend'): Promise<unknown>;
  /**
   * The guest agent (web/app/areas/agent-actions.ts): it sets the guest's clock (a save's pause held it still), and has
   * the guest drop its clean caches right before a save (Preferences' switch: its memory is free for the balloon's hint);
   * a save while it owes a template's renewal is a template (docs/devices.md "A template's identity").
   */
  agent: { syncClock(): void; dropCaches(): Promise<void>; owesRenew(): boolean };
};

export const SNAPSHOT_SUFFIX = '.waarm64snap';
/** Past this, a snapshot says how much the 3D state adds to it and asks first (docs/graphics.md "Snapshots with 3D in use"). */
const GRAPHICS_WARN = 64 << 20;

/** The words of a snapshot saved to a file, or kept in the browser. */
const SAVED = { file: 'snapshots:snapshot-actions.saved', kept: 'snapshots:snapshot-actions.kept' } as const;
/** A snapshot file's name: the machine's and the time's. */
function fileName(machine: string, d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  return `${machine}-${stamp}${SNAPSHOT_SUFFIX}`;
}

export class SnapshotActions {
  readonly #d: SnapshotDeps;
  /** A save prepares (a device's refusal, the questions, the ports emptied) before it sets `power.saving`. */
  #preparing = false;
  /** What the last save was (one at a time): while `power.saving`, the one in progress. */
  #kind: 'snapshot' | 'suspend' | undefined;
  /** Made once, at the page's start: a crashed save's staging files (no page holds them) are removed then. */
  constructor(d: SnapshotDeps) {
    this.#d = d;
    void removeStale().catch((e: unknown) => console.warn('waarm64: stale snapshot staging files:', e));
  }

  /**
   * A save (`f`, a snapshot or a suspend: `kind`), unless another prepares: a second asked meanwhile (a double press, a
   * shortcut) is none, or both would empty the ports and the one that gives up would attach back the devices during the
   * other's save. A Suspend's is said (`suspend`): it may be Home's Suspend and open, which waits on it.
   */
  async #alone<T>(kind: 'snapshot' | 'suspend', f: () => Promise<T>) {
    if (this.#preparing) return undefined;
    this.#preparing = true;
    this.#kind = kind;
    try {
      return await f();
    } finally {
      this.#preparing = false;
    }
  }
  /** The run `r`, still the page's, running and not busy: a snapshot can be taken of it. */
  #ready(r: Run) {
    return r.live() && !power.busy && isLive(power.state);
  }
  /**
   * The USB ports emptied for a save (`emptyPorts`, with the save's `before` step between its question and the detach),
   * if the run is still `#ready` after: what was detached. Undefined when the user said no, `before` gave up, or the
   * machine moved on during the question (a stop, another save): then what was detached is attached again at once, the
   * built-in keyboard too.
   */
  async #emptied(r: Run, what: 'snapshot' | 'suspend', before?: () => Promise<boolean>) {
    const unplugged = await this.#d.emptyPorts(r, what, before);
    if (!unplugged || this.#ready(r)) return unplugged;
    await this.#d.plugBack(r, unplugged);
    return undefined;
  }
  /**
   * Right before a save: the guest's input is held until it ends (`#over`; web/input.ts `hold`): input during the pause
   * would only complete into a guest that can't run. `power.paused` with it, until the guest runs again or has stopped.
   */
  #holdInput(r: Run) {
    r.input.hold(true);
    power.paused = true; // the screen and the terminal say so (web/app/StateVeil.svelte)
  }
  /** Right before a save (input held): the guest's caches dropped, under Preferences' switch, said as the save's first phase. */
  async #dropCaches() {
    this.#progress(msg('snapshots:worker-snapshot.phase.freeing'), 0);
    await this.#d.agent.dropCaches();
  }
  /** A save's phase in the state's words: with how far it is while that's known. */
  readonly #progress = (phase: Msg, f: number) =>
    this.#d.messages.stateText(f > 0 && f < 1 ? progressText(phase, f) : phase);

  /**
   * Whether a device refuses the snapshot or the suspend (`what`) now (Vulkan in use, a video decoding): then it is
   * said as the save's failure would be, before anything touches the machine (its USB ports, its input).
   */
  async #refused(r: Run, what: 'snapshot' | 'suspend', runsOn: string) {
    const e = await this.#d.refusal(r, what);
    if (!e) return false;
    this.#say(r, e, runsOn);
    return true;
  }

  /** Whether to take the snapshot: yes, unless the 3D state is large and the user says no. */
  async #graphicsOk(r: Run) {
    const bytes = await this.#d.askBytes(r);
    return (
      bytes < GRAPHICS_WARN ||
      ask.confirm(t('snapshots:snapshot-actions.large.confirm', { size: bytes }), {
        title: t('snapshots:snapshot-actions.large.title'),
        ok: t('snapshots:snapshot-actions.large.ok'),
      })
    );
  }

  /**
   * The snapshot written by the worker: its messages (`chunk`: the file's bytes, without a handle or a keep, which it
   * copies) until it's done; flagged as a template while the agent owes its renewal.
   */
  #write(
    r: Run,
    send: Omit<Extract<ToWorker, { type: 'snapshot' }>, 'id'>,
    o: { chunk?: (data: Uint8Array) => void; resumed?: () => void } = {},
  ) {
    const flagged = { ...send, template: this.#d.agent.owesRenew() };
    return new Promise<Done>((resolve, reject) => {
      r.save(flagged, {
        progress: this.#progress,
        chunk: o.chunk ?? (() => undefined),
        resumed: o.resumed,
        done: (m) => resolve(m as Done),
        error: reject,
      });
    });
  }
  /**
   * The machine runs again (the pause is over; a staged file's copy may go on, still the save in progress): the guest's
   * input and devices go back on, and its clock, held during the pause, is set. Once a save.
   */
  #resumed(r: Run, unplugged: Unplugged, once: { done: boolean }) {
    if (once.done) return;
    once.done = true;
    power.paused = false;
    r.input.hold(false);
    if (r.live() && isLive(power.state)) this.#d.agent.syncClock(); // a machine stopped meanwhile has none
    void this.#d.plugBack(r, unplugged);
  }
  /** The save is over (it worked or not): it was resumed (`#resumed`, if not yet), and another save may start. */
  #over(r: Run, unplugged: Unplugged, once = { done: false }) {
    power.saving = false;
    this.#resumed(r, unplugged, once);
  }
  /** Says a snapshot was saved, if the machine runs on. */
  #saved(r: Run, how: 'file' | 'kept', name: string, done: Done) {
    if (!r.live() || !isLive(power.state)) return;
    this.#d.messages.setState(power.state);
    const words = { name, size: done.bytes, seconds: (done.pausedMs / 1000).toFixed(1) };
    // A disk written in place that the snapshot pins without its blocks: it restores only until the guest writes it
    // again (docs/machines.md §4.4), said where it was taken.
    const disks = this.#d.machine.stored?.disks;
    const inPlace = done.pins.flatMap((p) =>
      how === 'kept' && p.overlay?.startsWith('disks/') && p.blocks === 0
        ? [disks?.get(p.overlay.slice('disks/'.length))?.name ?? p.overlay]
        : [],
    );
    const said = inPlace.length
      ? msg('snapshots:snapshot-actions.kept.inPlace', { ...words, disks: inPlace, count: inPlace.length })
      : undefined;
    this.#d.messages.notify(said ?? msg(SAVED[how], words));
  }
  /**
   * Says a save's error `e`, if the run is still the page's: with `runsOn` (what the page did about it) while the
   * machine runs on, bare once it stopped by itself (the guest powered off, it crashed: the run stays the page's until
   * the next stop, web/app/run/runner.ts `ended`), whose state says so.
   */
  #say(r: Run, e: unknown, runsOn: string) {
    if (r.live()) this.#d.messages.notify(isLive(power.state) ? withNote(e, runsOn) : describe(e), 'error');
  }
  /** The save failed: the state's words back over its phases while the machine runs on (a stopped one's stay); `#say`. */
  #failed(r: Run, e: unknown, runsOn: string) {
    if (r.live() && isLive(power.state)) this.#d.messages.setState(power.state);
    this.#say(r, e, runsOn);
  }

  /**
   * Saves a snapshot of the running machine: to a file (the picker, or a download), or, for a stored machine by
   * default, kept in the browser under a name (docs/machines.md §5.2). `whole`: a disk written in place goes into the
   * file whole (§4.4; a kept snapshot pins its generation instead).
   */
  async save(o: { toFile?: boolean; whole?: boolean } = {}) {
    const m = this.#d.machine;
    const r = m.run;
    if (!r || power.busy || !isLive(power.state)) return;
    const d = new Date();
    const s = m.stored;
    // A stored machine's is kept at once, named by the time (Snapshot is the toolbar's panic button: renamed later, on the Home page).
    if (s && !o.toFile) return this.keep(d.toLocaleString());
    const suggestedName = fileName(s ? s.record.name.replace(/[^\w.-]+/g, '-') : m.name, d);
    return this.#alone('snapshot', async () => {
      if (await this.#refused(r, 'snapshot', t('snapshots:snapshot-actions.runsOn.noFile'))) return;
      const ready = await this.#toFile(r, suggestedName);
      if (ready) await this.#saveFile(r, o.whole, suggestedName, ready);
    });
  }

  /**
   * Asked first, a large 3D state and the USB devices to unplug (a No: no file picked, as Chromium creates or empties the
   * picked file when the picker closes); then the picker (a cancel: none); then the USB ports emptied.
   */
  async #toFile(r: Run, suggestedName: string) {
    // The questions' OK is a click: the picker after them has its user activation.
    if (!(await this.#graphicsOk(r)) || !this.#ready(r)) return undefined;
    // The picker next, as a disk's Export does. The machine isn't stopped, so nothing is asked.
    const type = {
      description: t('snapshots:snapshot-actions.fileType'),
      accept: { 'application/octet-stream': [SNAPSHOT_SUFFIX] },
    };
    // Cancelled (false), or the machine moved on while the picker was open: given up.
    let handle: FileSystemFileHandle | undefined | false;
    const picked = async () => (handle = await savePicker(suggestedName, type)) !== false && this.#ready(r);
    const unplugged = await this.#emptied(r, 'snapshot', picked);
    return unplugged && handle !== false && { handle, unplugged };
  }

  async #saveFile(
    r: Run,
    whole: boolean | undefined,
    suggestedName: string,
    { handle, unplugged }: { handle: FileSystemFileHandle | undefined; unplugged: Unplugged },
  ) {
    const o = { whole };
    power.saving = true;
    const parts: Blob[] = [];
    const once = { done: false };
    // The last download's staging file goes first (its room is this save's); then this save's name, its lock held until
    // the file is gone (web/snapshot-stage.ts; none: written directly).
    await dropDownload();
    const stage = await holdStaging().catch(() => undefined);
    let downloaded = false;
    try {
      this.#holdInput(r);
      await this.#dropCaches();
      // Without a staging file, each chunk copied into a Blob at once (its buffer goes back to the worker:
      // web/app/run/worker-messages.ts).
      const done = await this.#write(
        r,
        { type: 'snapshot', handle, whole: o.whole, stage: stage?.name },
        {
          chunk: (data) => parts.push(new Blob([data as Uint8Array<ArrayBuffer>])),
          resumed: () => this.#resumed(r, unplugged, once),
        },
      );
      if (!handle) {
        download(done.file ?? new Blob(parts), suggestedName);
        downloaded = !!done.file;
      }
      parts.length = 0;
      snapshotNumbers('file', done, { staging: done.staging });
      this.#saved(r, 'file', handle?.name ?? suggestedName, done);
    } catch (e) {
      this.#failed(r, e, t('snapshots:snapshot-actions.runsOn.noFile'));
    } finally {
      // A download's staged file is read by the browser after the click: kept until the next file save.
      if (stage && downloaded) keepForDownload(stage);
      else void stage?.release();
      this.#over(r, unplugged, once);
    }
  }

  /** Keeps a snapshot of the running stored machine in the browser (its file in OPFS first, then its record). */
  keep(name: string) {
    return this.#alone('snapshot', () => this.#keep(name));
  }
  async #keep(name: string) {
    const m = this.#d.machine;
    const r = m.run;
    const s = m.stored;
    if (!r || !s || power.busy || !isLive(power.state)) return;
    if (await this.#refused(r, 'snapshot', t('snapshots:snapshot-actions.runsOn.nothingKept'))) return;
    if (!(await this.#graphicsOk(r)) || !this.#ready(r)) return;
    const unplugged = await this.#emptied(r, 'snapshot');
    if (!unplugged) return;
    power.saving = true;
    const id = newId();
    try {
      const about = r.about ?? (await m.about());
      if (!about) throw new Error('no stored machine');
      await askPersist();
      const done = await m.store.writing(async () => {
        this.#holdInput(r);
        await this.#dropCaches();
        const done = await this.#write(r, { type: 'snapshot', keep: snapshotPath(s.record.id, id) });
        const pins = done.pins.map(({ slot, overlay, generation, blocks, ram }: SnapshotDisk) => ({
          slot,
          overlay,
          generation,
          blocks,
          ram,
        }));
        const { shape, shapeHash, urls, bases } = about;
        await m.store.put('snapshots', {
          id,
          machine: s.record.id,
          name,
          created: Date.now(),
          bytes: done.bytes,
          shape,
          shapeHash,
          urls,
          pins,
          ...(bases ? { bases } : {}),
          coreVersion: SNAPSHOT_VERSION, // this page's core wrote it (tests/snapshot-plan.test.ts pins the two)
        });
        return done;
      });
      snapshotNumbers('kept', done, { id });
      this.#saved(r, 'kept', name, done);
    } catch (e) {
      this.#failed(r, e, t('snapshots:snapshot-actions.runsOn.nothingKept'));
    } finally {
      this.#over(r, unplugged);
    }
  }

  // Suspend: the machine stops with its memory kept beside its disk in this browser; the next start (this page opened
  // again, Start) resumes it. Nothing is asked: nothing is lost.
  /**
   * Suspends the running machine. True: its save started (the `suspended` state ends it, or its failure, said). False:
   * none did: a save prepares or runs (said as the worker's refusal would: `cantSuspend` in web/app/worker-snapshot.ts),
   * a device refused (said), the user said no to unplugging its USB devices, or the machine wasn't running or moved on.
   */
  async suspend() {
    const r = this.#d.machine.run;
    if (r && (this.#preparing || power.saving)) {
      const cause = new MsgError(
        this.#kind === 'suspend'
          ? 'machine:worker-snapshot.suspend.suspending.cause'
          : 'machine:worker-snapshot.suspend.busy.cause',
      );
      const e = new MsgError('machine:worker-snapshot.suspend.busy', undefined, { cause });
      this.#say(r, e, t('machine:snapshot-actions.runsOn'));
      return false;
    }
    return (await this.#alone('suspend', () => this.#suspend())) ?? false;
  }
  async #suspend() {
    const m = this.#d.machine;
    const r = m.run;
    if (!r || power.busy || !isLive(power.state)) return false;
    if (await this.#refused(r, 'suspend', t('machine:snapshot-actions.runsOn'))) return false;
    // Its devices are unplugged first; the next start attaches the ones attached at start (docs/usb.md "The page").
    const unplugged = await this.#emptied(r, 'suspend');
    if (!unplugged) return false;
    power.saving = true;
    this.#holdInput(r);
    await this.#dropCaches();
    if (!r.live()) {
      power.saving = power.paused = false;
      return false;
    }
    r.save(
      { type: 'suspend', template: this.#d.agent.owesRenew() },
      {
        progress: this.#progress,
        chunk: () => undefined,
        // The `suspended` state that follows ends it (web/app/run/worker-messages.ts); for tools, its numbers.
        done: (m) => {
          if (m.type === 'suspend-done') suspendNumbers(m);
        },
        // It runs on, its clock held during the pause (if it came to one) set as a snapshot's resume does (unless it
        // stopped by itself meanwhile: `#failed`).
        error: (e) => {
          power.saving = power.paused = false;
          r.input.hold(false);
          if (r.live() && isLive(power.state)) this.#d.agent.syncClock();
          this.#failed(r, e, t('machine:snapshot-actions.runsOn'));
          void this.#d.plugBack(r, unplugged);
        },
      },
    );
    return true;
  }
}
