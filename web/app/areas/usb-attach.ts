// USB on the running machine (docs/usb.md "The page"): a machine with a controller attaches its remembered devices
// when it runs, by their identities (the device worker opens them: web/usb-device.ts). A device is one machine's at a
// time (its Web Lock, web/app/usb-live.ts); Snapshot and Suspend empty the ports first. The built-in keyboard is
// plugged in while the guest has no driver on its virtio keyboard; a device plugged in is attached or offered.
import { msg, MsgError, msgOf, t, text, type Said } from '../../i18n.ts';
import type { UsbIdentity, UsbVirtual } from '../../usb-device.ts';
import { ask } from '../ask.svelte.ts';
import { listPads } from '../gamepads.ts';
import { KEYBOARD_CONNECTOR, type UsbEntry } from '../shape.ts';
import { findDevices, isGranted, type Api } from '../usb-live.ts';
import { UsbEmptiedError, UsbError, UsbHeldError, UsbPorts } from '../usb-run-ports.ts';
import { deviceName, identityKey, identityOf as usbIdentity, usbLock } from '../usb-ports.ts';
import type { Messages } from '../run/messages.ts';
import { usbDetails } from '../run/messages.ts';
import type { PageMachine } from '../run/page-machine.svelte.ts';
import type { Run } from '../run/run.ts';
import { takeHeld } from './held.ts';
import { keys } from './keys.svelte.ts';
import type { UsbEntries } from './usb-entries.ts';
import { isKeyboard, padOf, type UsbView } from './usb-view.ts';
import { usb } from './usb.svelte.ts';

const KEYBOARD = { api: 'virtual', kind: 'keyboard' } as const;
export type Unplugged = { connector: number; device: UsbIdentity | UsbVirtual; entry?: string }[];

/**
 * Why an attach failed, under a headline of the caller's: the ports' own (web/app/usb-live.ts `failed`) and `attach`'s
 * say the same.
 */
const whyNotAttached = (err: unknown) =>
  (msgOf(err)?.key === 'usb:usb-run-ports.notAttached' || msgOf(err)?.key === 'usb:usb-attach.attachFailed') &&
  !(err instanceof UsbError)
    ? (err as Error).cause
    : err;

/** An attach's error for the message bar (`again`: an attach after a snapshot): a `UsbError` with problems names the device itself. */
export const attachFailed = (name: string, err: unknown, again = false): Said =>
  err instanceof UsbError && err.words.length
    ? { headline: text(err.msg), details: err.words.map((w) => w.text), from: [err.msg] }
    : usbDetails(
        again ? msg('usb:usb-attach.attachFailed.again', { name }) : msg('usb:usb-attach.attachFailed', { name }),
        whyNotAttached(err),
      );

export class UsbRun {
  readonly #m: PageMachine;
  readonly #messages: Messages;
  readonly #view: UsbView;
  readonly #entries: UsbEntries;
  /** The last device that was unplugged while attached (re-enumeration: the next new device takes its connector). */
  lastGone: { connector: number; api: Api; atStart: boolean; name: string; at: number } | undefined;
  #keyboardSync: Promise<void> = Promise.resolve();
  /**
   * The quiet attaches (at start, a device plugged in) that came while a save held the ports empty (`emptyPorts`):
   * made when it gives them back (`plugBack`).
   */
  #later: { ports: UsbPorts; entries: UsbEntry[] } | undefined;
  /**
   * The last save's `plugBack` (it isn't awaited: the machine runs on meanwhile). The next save's `emptyPorts` waits for
   * it, or the devices not attached again yet would be in neither save's list and stay off.
   */
  #back: Promise<void> = Promise.resolve();
  /** Re-plugs the device just gone, from its offer (web/app/areas/usb-actions.ts). */
  replug: (api: Api, o: { connector: number; atStart: boolean }) => Promise<void> = () => Promise.resolve();

  constructor(d: { machine: PageMachine; messages: Messages; view: UsbView; entries: UsbEntries }) {
    [this.#m, this.#messages, this.#view, this.#entries] = [d.machine, d.messages, d.view, d.entries];
  }

  /** It runs here with its controller: devices attach now. */
  running() {
    return usb.running;
  }

  /** A run's ports, followed by the area. */
  ports(port: MessagePort) {
    const p = new UsbPorts(port, this.#entries.locks);
    p.onChange = () => this.#view.refresh();
    p.onLeds = (c, l) => {
      if (c === KEYBOARD_CONNECTOR) keys.ledBits.usb = l;
    };
    p.onRumble = (c, strong, weak) => this.#view.pads.rumble(c, strong, weak);
    p.onGone = (connector, was, reason, error) => {
      if (reason === 'unplugged' && was.device.api !== 'virtual') {
        // It may come back as another device (a bootloader, after a firmware upload): the offer to attach that one there.
        const api = was.device.api;
        const entry = this.#entries.list().find((e) => e.id === was.entry);
        const gone = { connector, api, atStart: entry?.atStart ?? false, name: was.name, at: Date.now() };
        this.lastGone = gone;
        usb.offer({
          id: `gone-${connector}`,
          text: msg('usb:usb-attach.offer.gone', { name: was.name, connector: connector + 1 }),
          label: t('usb:usb-attach.offer.pick'),
          run: () => this.replug(api, gone),
        });
      } else if (error) {
        this.#messages.notify(usbDetails(msg('usb:usb-attach.detached', { name: was.name }), error), 'error');
      }
    };
    return p;
  }

  /**
   * Attaches entry `e` on its connector; a device another machine holds is offered to be detached there first (`quiet`:
   * skipped, with a note). While a save holds the ports empty, a quiet one waits for the save to give them back
   * (`plugBack`); another fails, saying so.
   */
  async attach(e: UsbEntry, o: { quiet?: boolean } = {}) {
    try {
      await this.#attach(e, o);
    } catch (err) {
      const p = this.#m.run?.usb;
      if (!(err instanceof UsbEmptiedError && o.quiet && p)) throw err;
      if (this.#later?.ports !== p) this.#later = { ports: p, entries: [] };
      if (!this.#later.entries.some((x) => x.id === e.id)) this.#later.entries.push(e);
    }
  }
  async #attach(e: UsbEntry, o: { quiet?: boolean }) {
    const p = this.#m.run?.usb;
    const name = deviceName(e);
    if (!p || !this.running())
      throw new MsgError('usb:usb-attach.attachFailed', { name }, { cause: new MsgError('usb:usb-actions.stopped') });
    if (p.connectorOf(e.id) >= 0) return;
    const attach = (from = false) => p.attach(e.connector, usbIdentity(e), e.id, undefined, { from });
    const locks = this.#entries.locks;
    let who: string | undefined;
    const confirm = async () => {
      who = await locks.holder(usbLock(e));
      if (o.quiet) {
        this.#messages.notify(
          who ? msg('usb:usb-attach.held.left', { name, who }) : msg('usb:usb-attach.held.left.unknown', { name }),
        );
        return false;
      }
      const question = who
        ? msg('usb:usb-attach.held.confirm', { name, who })
        : msg('usb:usb-attach.held.confirm.unknown', { name });
      return ask.confirm(question, { title: t('usb:usb-attach.held.title'), ok: t('usb:usb-attach.held.ok') });
    };
    // The other tab is asked to let it go only by the attach, once nothing here refuses it (the ports emptied for a
    // save or closed with their run, the connector taken meanwhile): its machine doesn't lose the device for nothing.
    await takeHeld(attach, UsbHeldError, confirm, () =>
      attach(true).catch((err: unknown) => {
        if (!(err instanceof UsbHeldError)) throw err;
        throw who
          ? new MsgError('usb:usb-attach.held.kept', { name, who })
          : new MsgError('usb:usb-attach.held.kept.unknown', { name });
      }),
    );
  }

  /**
   * Another tab wants the device of `lock`: it is detached here; one a stopped run still holds goes once its worker has
   * closed it (`UsbLocks.closing`), then as the ports are then (a start since may have attached it again).
   */
  async letGo(lock: string, waited = false): Promise<void> {
    const p = this.#m.run?.usb;
    const at = p?.connectors.findIndex((c) => c && c.device.api !== 'virtual' && usbLock(c.device) === lock) ?? -1;
    const c = p?.connectors[at];
    if (!p || !c) {
      if (waited) return this.#entries.locks.drop(lock);
      await this.#entries.locks.closing(lock);
      return this.letGo(lock, true);
    }
    await p.detach(at).catch(() => undefined); // it goes either way: the other tab takes it
    this.#messages.notify(msg('usb:usb-attach.taken', { name: c.name }));
  }

  /** The screen's key for the built-in keyboard: false when it isn't plugged in (the serial console takes it then). */
  readonly keyboardKey = (code: string, down: boolean): boolean => {
    const p = this.#m.run?.usb;
    const c = p?.connectors[KEYBOARD_CONNECTOR];
    if (!p || !isKeyboard(c) || c?.state !== 'attached') return false;
    p.key(KEYBOARD_CONNECTOR, code, down);
    return true;
  };
  /** Plugs the built-in keyboard in or out, as the guest's virtio keyboard is live or not. */
  syncKeyboard(r: Run) {
    this.#keyboardSync = this.#keyboardSync.then(async () => {
      const p = r.usb;
      if (!p || !r.live() || !this.running() || p.emptied) return; // a save's ports: `plugBack` syncs it after
      const c = p.connectors[KEYBOARD_CONNECTOR];
      if (keys.live && isKeyboard(c))
        await p.detach(KEYBOARD_CONNECTOR).catch(() => undefined); // the guest has its own
      else if (!keys.live && !c)
        await p
          .attach(KEYBOARD_CONNECTOR, KEYBOARD)
          .catch((err: unknown) =>
            this.#messages.notify(usbDetails(msg('usb:usb-attach.keyboardFailed'), whyNotAttached(err)), 'error'),
          );
    });
    return this.#keyboardSync;
  }

  /** At a start, a resume or a restore: the entries attached at start that are plugged in go on; those without a grant here are offered one. */
  async attachAtStart(r: Run, allow: (e: UsbEntry) => Promise<void>) {
    await this.syncKeyboard(r);
    const entries = this.#entries.list();
    const found = await findDevices(entries);
    for (const e of entries) {
      if (!r.live() || !this.running()) return; // it stopped by itself (a Suspend): nothing to attach to
      if (!found.has(e.id)) {
        if (!isGranted(identityKey(e)))
          usb.offer({
            id: `allow-${e.id}`,
            text: msg('usb:usb-attach.offer.ungranted', { name: deviceName(e) }),
            label: t('usb:usb-attach.offer.allow'),
            run: () => allow(e),
          });
        continue; // not plugged in: skipped without a word
      }
      if (!e.atStart) continue;
      await this.attach(e, { quiet: true }).catch((err: unknown) =>
        this.#messages.notify(attachFailed(deviceName(e), err), 'error'),
      );
    }
    this.#view.refresh();
  }

  /**
   * Snapshot and Suspend need the ports empty (docs/usb.md "Snapshot and Suspend"): once the last save's devices are
   * back (`#back`), with devices attached it asks, naming them, and detaches them (asked again if more were attached
   * during the question). `before`: a step of the save's between the question and the detach (Snapshot to a file's
   * picker: after a No, none is picked), false to give up. Returns what was attached (to attach again after), or
   * undefined when the user says no or `before` gives up.
   */
  async emptyPorts(
    r: Run,
    what: 'snapshot' | 'suspend',
    before?: () => Promise<boolean>,
  ): Promise<Unplugged | undefined> {
    await this.#back;
    const p = r.usb;
    if (!p) return (await (before?.() ?? true)) ? [] : undefined;
    // The built-in keyboard goes out and back in without a question (the firmware's keyboard; Linux has its own).
    const key = (c: { connector: number; name: string }) => `${c.connector}:${c.name}`;
    let named = new Set<string>();
    let step = before;
    for (;;) {
      const on = p.attached().filter((c) => !isKeyboard(c));
      if (on.every((c) => named.has(key(c)))) {
        if (!step) return p.detachAll();
        if (!(await step())) return undefined;
        step = undefined; // asked again only if more were attached during it
        continue;
      }
      if (!(await this.#askEmpty(on, what))) return undefined;
      named = new Set(on.map(key));
    }
  }
  /** Asks whether the devices `on` may be unplugged for the save (`what`). */
  #askEmpty(on: { name: string }[], what: 'snapshot' | 'suspend') {
    const names = on.map((c) => c.name);
    const count = names.length;
    const list =
      count === 1
        ? msg('usb:usb-attach.empty.one', { name: names[0] })
        : msg('usb:usb-attach.empty.list', { first: names.slice(0, -1), last: names.at(-1) });
    const question =
      what === 'suspend'
        ? msg('usb:usb-attach.empty.suspend', { count, list })
        : msg('usb:usb-attach.empty.snapshot', { count, list });
    return ask.confirm(question, { title: t('usb:usb-attach.empty.title'), ok: t('usb:usb-attach.empty.ok') });
  }
  /**
   * The save gives the ports back (the machine runs on after a snapshot): what `emptyPorts` detached is attached again,
   * then what would have been meanwhile (`attach`'s quiet ones), then the built-in keyboard as the guest needs it.
   */
  plugBack(r: Run, was: Unplugged | undefined) {
    const back = this.#plugBack(r, was);
    this.#back = back.catch(() => undefined);
    return back;
  }
  async #plugBack(r: Run, was: Unplugged | undefined) {
    const p = r.usb;
    // Their connectors are kept for the devices coming back (a game pad switched on meanwhile takes another).
    p?.refill((was ?? []).filter((c) => !isKeyboard(c)));
    try {
      await this.#plugBackIn(r, was);
    } finally {
      p?.unreserve();
    }
  }
  async #plugBackIn(r: Run, was: Unplugged | undefined) {
    const p = r.usb;
    const kept = this.#later;
    const later = kept && kept.ports === p ? kept.entries : [];
    if (later === kept?.entries) this.#later = undefined;
    const on = () => r.live() && this.running() && !!r.usb;
    for (const c of was ?? []) {
      if (!on()) return;
      if (isKeyboard(c)) continue;
      await this.#again(r, c);
      p?.unreserve(c.connector);
    }
    for (const e of later) {
      if (!on()) return;
      await this.attach(e, { quiet: true }).catch((err: unknown) =>
        this.#messages.notify(attachFailed(deviceName(e), err), 'error'),
      );
    }
    if (on()) await this.syncKeyboard(r);
    this.#view.refresh();
  }
  /**
   * Attaches `c` again after a save, unless it is the host's pad that left meanwhile, or it is on already (the user's
   * Attach, a pad's switch, while the devices before it came back). A device another tab's machine
   * took during the save stays there, said as a quiet attach's is (`held.left`).
   */
  async #again(r: Run, c: Unplugged[number]) {
    const pad = padOf(c);
    if (pad !== undefined && !listPads().some((x) => x.index === pad)) return;
    if (r.usb?.has(c.device)) return;
    const name = deviceName(c.device);
    try {
      await r.usb?.attach(c.connector, c.device, c.entry);
    } catch (err) {
      if (!(err instanceof UsbHeldError) || c.device.api === 'virtual')
        return this.#messages.notify(attachFailed(name, err, true), 'error');
      const who = await this.#entries.locks.holder(usbLock(c.device));
      this.#messages.notify(
        who ? msg('usb:usb-attach.held.left', { name, who }) : msg('usb:usb-attach.held.left.unknown', { name }),
      );
    }
  }
}
