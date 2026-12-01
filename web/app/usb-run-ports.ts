// The running machine's USB ports on the page (docs/usb.md "The ports' states"): what is on each connector, the
// requests to the device worker (`usb-attach` and `usb-detach`, each answered by a `usb-state` carrying its id:
// web/usb-device.ts), and the device locks' claims of the attaches (web/app/usb-live.ts `UsbLocks`).
import type { PadState } from '../usb-gamepad.ts';
import type { UsbFromWorker, UsbIdentity, UsbProblem, UsbSpeed, UsbToWorker, UsbVirtual } from '../usb-device.ts';
import { fromWire, MsgError, type Params } from '../msg.ts';
import { USB_CONNECTORS } from './shape.ts';
import type { UsbLocks } from './usb-live.ts';
import { deviceName, usbLock } from './usb-ports.ts';
import { problemText, type ProblemWords } from './usb-problems.ts';

/** A connector of the running machine. */
export type Connector = {
  device: UsbIdentity | UsbVirtual;
  name: string;
  entry?: string;
  state: 'attaching' | 'attached' | 'detaching';
  speed?: UsbSpeed;
  problems?: UsbProblem[];
};

/**
 * Why an attach failed: its message (the headline), and, where the device worker said which problems, their `words` for
 * the page to show under it with their remedies folded (UsbProblems.svelte; usb-problems.ts `errorView`).
 */
export class UsbError extends MsgError {
  readonly problems: UsbProblem[];
  readonly words: ProblemWords[];
  constructor(key: string, params?: Params, problems: UsbProblem[] = [], words: ProblemWords[] = []) {
    super(key, params);
    this.name = 'UsbError';
    this.problems = problems;
    this.words = words;
  }
}

/**
 * The ports are emptied for a save (`UsbPorts.detachAll`, Snapshot and Suspend: docs/usb.md "Snapshot and Suspend"):
 * nothing goes on them until it gives them back (`refill`).
 */
export class UsbEmptiedError extends UsbError {
  constructor() {
    super('usb:usb-run-ports.saving');
    this.name = 'UsbEmptiedError';
  }
}

/** Another machine (in another tab) holds the device's lock: the page asks to take it (web/app/areas/usb-attach.ts `attach`). */
export class UsbHeldError extends Error {
  constructor() {
    super('held');
    this.name = 'UsbHeldError';
  }
}

/** What tells devices apart on the ports: a host device's lock, or one of ours by its fields. */
const deviceKey = (d: UsbIdentity | UsbVirtual) => (d.api === 'virtual' ? JSON.stringify(d) : usbLock(d));

/** A request to the device worker waiting for its answer (`req`: the id its `usb-state` carries back). */
type Pending = { req: number; resolve(): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> };

/**
 * The running machine's ports (docs/usb.md "The ports' states"): what is attached where, and the requests to the device
 * worker (one at a time per connector, each matched to its answer by its id). A device the worker reports gone by
 * itself (unplugged) is `onGone`'s; any change is `onChange`'s. Closed with its run (`close`), for good: nothing goes on
 * it after.
 */
export class UsbPorts {
  readonly connectors: (Connector | undefined)[] = Array.from({ length: USB_CONNECTORS }, () => undefined);
  private port: MessagePort;
  private locks: UsbLocks;
  private pending = new Map<number, Pending>();
  /** Each connector record's detach under way (`detach`). */
  private detaches = new WeakMap<Connector, Promise<void>>();
  private reqs = 0;
  /** The run ended (`close`): every attach is refused. */
  private closed = false;
  /** What was on the ports when they closed: their devices' locks go once the run's worker has closed them. */
  private stopped: Connector[] = [];
  /** Emptied for a save (`detachAll`) until `refill`: an attach meanwhile fails with a `UsbEmptiedError`. */
  emptied = false;
  /**
   * The connectors kept, after a save gave the ports back (`refill`), for the devices it attaches again one at a time:
   * only that device goes on one (by its key, `deviceKey`) until it is attached or `unreserve`d.
   */
  private reserved = new Map<number, string>();
  onChange: () => void = () => undefined;
  /** The guest set the LEDs of the keyboard on connector `c` (the built-in one's: bit 0 Num, 1 Caps, 2 Scroll Lock). */
  onLeds: (c: number, leds: number) => void = () => undefined;
  /** The guest's rumble on the game pad of ours on connector `c` (each motor 0–1; web/usb-gamepad.ts). */
  onRumble: (c: number, strong: number, weak: number) => void = () => undefined;
  /** `reason`: why it went (`usb-state` detached); `error`: the device worker's error, when it failed by itself. */
  onGone: (c: number, was: Connector, reason?: 'unplugged' | 'guest' | 'page', error?: Error) => void = () => undefined;

  constructor(port: MessagePort, locks: UsbLocks) {
    [this.port, this.locks] = [port, locks];
    port.onmessage = (e: MessageEvent<UsbFromWorker>) => this.heard(e.data);
  }

  private heard(m: UsbFromWorker) {
    switch (m.type) {
      case 'usb-leds':
        return this.onLeds(m.connector, m.leds);
      case 'usb-rumble':
        return this.onRumble(m.connector, m.strong, m.weak);
      case 'usb-state':
        return m.req === undefined ? this.byItself(m) : this.answered(m, m.req);
    }
  }

  /**
   * A request's answer: attached, detached or failed. Only the request still waiting on the connector takes it: an
   * answer to one settled already (an attach a detach overtook, one that timed out) is dropped.
   */
  private answered(m: Extract<UsbFromWorker, { type: 'usb-state' }>, req: number) {
    const p = this.pending.get(m.connector);
    if (p?.req !== req) return;
    clearTimeout(p.timer);
    this.pending.delete(m.connector);
    const c = this.connectors[m.connector];
    if (m.state === 'attached') {
      if (c) Object.assign(c, { state: 'attached', speed: m.speed, problems: m.problems });
      p.resolve();
    } else {
      this.free(m.connector);
      if (m.state === 'error') p.reject(this.failure(m, c));
      else p.resolve();
    }
    this.onChange();
  }

  /**
   * A connector's device went by itself (unplugged; no request's answer). A request on the connector has its own answer
   * coming (a detach's), except an attach whose device went while opening (the worker answers none): it is over.
   */
  private byItself(m: Extract<UsbFromWorker, { type: 'usb-state' }>) {
    if (m.state === 'attached') return;
    const c = this.connectors[m.connector];
    const p = this.pending.get(m.connector);
    if (p && c?.state === 'detaching') return;
    if (p) {
      clearTimeout(p.timer);
      this.pending.delete(m.connector);
    }
    this.free(m.connector);
    if (p) p.resolve();
    else if (c)
      this.onGone(
        m.connector,
        c,
        m.state === 'detached' ? m.reason : undefined,
        m.state === 'error' ? this.error(m) : undefined,
      );
    this.onChange();
  }

  private error(m: Extract<UsbFromWorker, { state: 'error' }>) {
    return m.error ? fromWire(m.error) : new Error(m.message);
  }
  /** An attach's failure: the problems' words where known, else the worker's error under the attach's headline. */
  private failure(m: Extract<UsbFromWorker, { state: 'error' }>, c: Connector | undefined) {
    const d = c && 'vendorId' in c.device ? c.device : undefined;
    const words = d ? (m.detail ?? []).map((x) => problemText(x, d)) : [];
    // The attach's headline names the device; why is its problems' words, or the worker's error (a cause: #164).
    return c && words.length
      ? new UsbError('usb:usb-run-ports.notAttached', { name: c.name }, m.detail, words)
      : c
        ? new MsgError('usb:usb-run-ports.notAttached', { name: c.name }, { cause: this.error(m) })
        : this.error(m);
  }

  /** Empties `connector`; its device's lock goes with its record's claim (the record is the claim). */
  private free(connector: number) {
    const c = this.connectors[connector];
    if (c && c.device.api !== 'virtual') this.locks.drop(usbLock(c.device), c);
    this.connectors[connector] = undefined;
  }

  private request(connector: number, m: Extract<UsbToWorker, { type: 'usb-attach' | 'usb-detach' }>, ms: number) {
    // A detach while the attach is still opening: the attach is settled now, as the worker forgets it (it lets the
    // device go when it opens and answers nothing; a later attach on the connector waits for that).
    const was = this.pending.get(connector);
    if (was) {
      clearTimeout(was.timer);
      was.resolve();
    }
    const req = ++this.reqs;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.get(connector)?.req !== req) return;
        this.pending.delete(connector);
        // An attach given up on may still end in the device worker: it is detached (which cancels it there), and the
        // connector and the device's lock are kept until that's answered, as for the user's detach.
        if (m.type === 'usb-attach') void this.detach(connector).catch(() => undefined);
        this.onChange();
        reject(new UsbError('usb:usb-run-ports.noAnswer'));
      }, ms);
      this.pending.set(connector, { req, resolve, reject, timer });
      this.port.postMessage({ ...m, req } satisfies UsbToWorker);
    });
  }

  /** The connector entry `id` is attached on (or being attached), if any. */
  connectorOf(entry: string) {
    return this.connectors.findIndex((c) => c?.entry === entry);
  }
  /** Whether connector `i` is free for a new device: nothing on it, and not kept for a device a save attaches again. */
  isFree(i: number) {
    return !this.connectors[i] && !this.reserved.has(i);
  }
  /** Whether `device` is on a connector (or being attached on one). */
  has(device: UsbIdentity | UsbVirtual) {
    const key = deviceKey(device);
    return this.connectors.some((c) => c && deviceKey(c.device) === key);
  }
  /** The entries attached now. */
  attachedEntries() {
    return new Set(this.connectors.flatMap((c) => (c?.entry && c.state === 'attached' ? [c.entry] : [])));
  }
  /** What is on the ports now, named (for Snapshot's question). */
  attached() {
    return this.connectors.flatMap((c, i) => (c ? [{ connector: i, ...c }] : []));
  }

  /**
   * Attaches `device` on `connector`, taking its lock first: a `UsbHeldError` when another machine has it, or, `from`,
   * once that machine's tab let it go (the user's "Detach it there"; a `UsbHeldError` if it didn't in time). Rejects with
   * the device worker's reason, in words; with a `UsbEmptiedError` while a save holds the ports empty. Resolves at once
   * when the device is already there (being attached by another of the page's paths).
   *
   * Every refusal is checked before the lock is asked for (nothing taken, nothing asked of another tab) and again after
   * its wait, where the attach's own claim on the lock goes with it.
   */
  async attach(
    connector: number,
    device: UsbIdentity | UsbVirtual,
    entry?: string,
    ms = 30_000,
    o: { from?: boolean } = {},
  ): Promise<void> {
    const c: Connector = { device, name: deviceName(device), entry, state: 'attaching' };
    const refusal = (waited: boolean): Error | 'there' | undefined => {
      if (this.closed) return new UsbError('usb:usb-run-ports.stopped');
      if (this.emptied) return new UsbEmptiedError();
      const on = this.connectors[connector];
      if (on && on.state !== 'detaching' && deviceKey(on.device) === deviceKey(device)) return 'there';
      if (on && !waited)
        return new UsbError('usb:usb-run-ports.connectorTaken', { connector: connector + 1, name: on.name });
      const kept = this.reserved.get(connector);
      if (on || (kept !== undefined && kept !== deviceKey(device)))
        return new UsbError('usb:usb-run-ports.connectorInUse', { connector: connector + 1 });
    };
    const before = refusal(false);
    if (before === 'there') return;
    if (before) throw before;
    if (device.api !== 'virtual') {
      const lock = usbLock(device);
      const take = o.from ? this.locks.takeFrom(lock, { by: c }) : this.locks.take(lock, { by: c });
      if (!(await take)) throw new UsbHeldError();
      const after = refusal(true);
      if (after) {
        this.locks.drop(lock, c);
        if (after === 'there') return;
        throw after;
      }
    }
    this.reserved.delete(connector);
    this.connectors[connector] = c;
    this.onChange();
    await this.request(connector, { type: 'usb-attach', connector, device }, ms);
  }

  /** A key of the page's for the built-in keyboard on `connector` (`code` '': release them all); no answer. */
  key(connector: number, code: string, down: boolean) {
    this.port.postMessage({ type: 'usb-key', connector, code, down } satisfies UsbToWorker);
  }

  /** The page's game pad's state for the game pad of ours on `connector` (web/app/gamepads.ts); no answer. */
  pad(connector: number, pad: PadState) {
    this.port.postMessage({ type: 'usb-pad', connector, pad } satisfies UsbToWorker);
  }

  /**
   * Detaches what is on `connector` (the guest sees an unplug); resolves once the worker says it's off. A detach of a
   * connector already detaching is that detach (a save's `detachAll`, another tab's ask, a second click): a second
   * request would end the first's wait at once, and its end would free the connector and let go of the device's lock
   * before the worker has closed the device.
   */
  detach(connector: number, ms = 10_000): Promise<void> {
    const c = this.connectors[connector];
    if (!c) return Promise.resolve();
    const was = this.detaches.get(c);
    if (was) return was;
    const d = this.detachNow(connector, c, ms);
    this.detaches.set(c, d);
    return d;
  }
  private async detachNow(connector: number, c: Connector, ms: number) {
    c.state = 'detaching';
    this.onChange();
    try {
      await this.request(connector, { type: 'usb-detach', connector }, ms);
    } finally {
      if (this.connectors[connector] === c) this.free(connector);
      this.onChange();
    }
  }

  /**
   * Empties the ports for a save (Snapshot, Suspend: docs/usb.md "Snapshot and Suspend") and keeps them so until
   * `refill`; returns what was attached or being attached, to attach it again.
   */
  async detachAll(): Promise<{ connector: number; device: UsbIdentity | UsbVirtual; entry?: string }[]> {
    this.emptied = true;
    const was = this.attached()
      .filter((c) => c.state !== 'detaching')
      .map((c) => ({ connector: c.connector, device: c.device, entry: c.entry }));
    // A device that fails to detach is let go of anyway (the run stops or resumes without it): nothing to report.
    await Promise.all(this.connectors.flatMap((c, i) => (c ? [this.detach(i).catch(() => undefined)] : [])));
    return was;
  }

  /**
   * The save that emptied the ports (`detachAll`) gives them back: devices can be attached again. The connectors of
   * `back`, the devices it attaches again in turn, are kept for them until each is attached or `unreserve`d.
   */
  refill(back: { connector: number; device: UsbIdentity | UsbVirtual }[] = []) {
    for (const c of back) this.reserved.set(c.connector, deviceKey(c.device));
    this.emptied = false;
  }
  /** Connector `connector`'s device won't come back (or, with none, none of the save's): it is free again. */
  unreserve(connector?: number) {
    if (connector === undefined) this.reserved.clear();
    else this.reserved.delete(connector);
  }

  /**
   * The machine stopped: nothing is attached any more, and nothing goes on these ports again. The devices' locks go once
   * `closed` settles (the run's close: its device worker has closed the devices, or the workers were ended), not
   * before: until then the stopping worker may still hold a device opened and claimed (docs/usb.md "The ports' states").
   */
  close(closed: Promise<unknown>) {
    // A second close (a stop during a panic's tail, whose own close comes sooner): the first of them lets go.
    if (this.closed) {
      for (const c of this.stopped) if (c.device.api !== 'virtual') this.locks.dropAfter(usbLock(c.device), c, closed);
      return;
    }
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new UsbError('usb:usb-run-ports.stopped'));
    }
    this.pending.clear();
    this.reserved.clear();
    for (let i = 0; i < USB_CONNECTORS; i++) {
      const c = this.connectors[i];
      if (c && c.device.api !== 'virtual') this.locks.dropAfter(usbLock(c.device), c, closed);
      if (c) this.stopped.push(c);
      this.connectors[i] = undefined;
    }
    this.port.onmessage = null;
    this.port.close();
    this.onChange();
  }
}
