// The live side of a machine's USB devices on the page (docs/usb.md "The page"): the browser's
// granted devices (WebUSB's `navigator.usb`, WebHID's `navigator.hid`), the grants this browser has seen (a grant
// can't be told from a device that isn't plugged in, so the page keeps the list) and the device locks (a Web Lock per
// identity, held while a machine has the device; who holds one and "let it go" go over the store's channel). The
// running machine's ports are web/app/usb-run-ports.ts's, the matching web/app/usb-ports.ts's, the words
// web/app/usb-problems.ts's; web/app/areas/usb-*.ts drive these for the page's machine.
import type { UsbIdentity } from '../usb-device.ts';
import { MsgError } from '../msg.ts';
import type { UsbEntry } from './shape.ts';
import { Locks } from './locks.ts';
import type { Store } from './store.ts';
import { identityAt, identityKey, matchDevices, usbLock, type SeenDevice } from './usb-ports.ts';

/** A `USBDevice` or a `HIDDevice`, as far as the page uses one (lib.dom has neither). */
export type HostDevice = SeenDevice & { forget?(): Promise<void>; collections?: unknown[] };
type BrowserApi = {
  getDevices(): Promise<HostDevice[]>;
  requestDevice(o: { filters: object[] }): Promise<HostDevice | HostDevice[]>;
  addEventListener(type: 'connect' | 'disconnect', f: (e: Event & { device: HostDevice }) => void): void;
};
export type Api = 'usb' | 'hid';

/** `navigator.usb` or `navigator.hid`, if this browser has it (Chromium: both; a page needs a secure context). */
export const browserApi = (api: Api) =>
  (globalThis.navigator as unknown as Record<Api, BrowserApi | undefined> | undefined)?.[api];
export const hasApi = (api: Api) => !!browserApi(api);

/** The devices of `api` this origin may use and that are plugged in, in the browser's order. */
export async function listDevices(api: Api): Promise<HostDevice[]> {
  try {
    return (await browserApi(api)?.getDevices()) ?? [];
  } catch {
    return [];
  }
}

/**
 * The browser's chooser (needs a click): every device it may show, or those `filters` match. Undefined when the user
 * cancels; a HID device may come as several `HIDDevice`s (one per interface), all returned.
 */
export async function requestDevices(api: Api, filters: object[] = []): Promise<HostDevice[]> {
  const b = browserApi(api);
  if (!b) throw api === 'usb' ? new MsgError('usb:usb-live.noWebUsb') : new MsgError('usb:usb-live.noWebHid');
  try {
    const r = await b.requestDevice({ filters });
    return Array.isArray(r) ? r : [r];
  } catch (e) {
    if ((e as DOMException).name === 'NotFoundError' || (e as DOMException).name === 'AbortError') return [];
    throw e;
  }
}

/** The filter that finds an entry's device in the chooser: its IDs (and serial number: WebUSB's filters take one, WebHID's don't). */
export const filterFor = (e: Pick<UsbEntry, 'api' | 'vendorId' | 'productId' | 'serialNumber'>) => ({
  vendorId: e.vendorId,
  productId: e.productId,
  ...(e.api === 'usb' && e.serialNumber ? { serialNumber: e.serialNumber } : {}),
});

/** The identity of `device` among `api`'s granted devices now (its index among serial-less twins). */
export async function identityOfDevice(api: Api, device: HostDevice): Promise<UsbIdentity> {
  const all = await listDevices(api);
  const at = all.indexOf(device);
  return at < 0 ? identityAt(api, [device], 0) : identityAt(api, all, at);
}

// The grants this browser has given (identity keys): WebUSB and WebHID say only which granted devices are plugged in.
const GRANTED = 'waarm64.usbGranted';
const grants = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(GRANTED) ?? '[]') as string[];
  } catch {
    return [];
  }
};
const keepGrants = (keys: string[]) => {
  try {
    localStorage.setItem(GRANTED, JSON.stringify([...new Set(keys)]));
  } catch {
    /* not kept */
  }
};
export const isGranted = (key: string) => grants().includes(key);
export const granted = (...keys: string[]) => keepGrants([...grants(), ...keys]);
export const ungranted = (key: string) => keepGrants(grants().filter((k) => k !== key));

/** What an entry is now, for the USB tab and the menu. */
export type EntryState = 'attached' | 'plugged' | 'unplugged' | 'held' | 'ungranted';
export type EntryView = { entry: UsbEntry; state: EntryState; holder?: string };

/** Finds each entry's device among the granted ones now; the entries found are remembered as granted. */
export async function findDevices(entries: UsbEntry[]): Promise<Map<string, HostDevice>> {
  const out = new Map<string, HostDevice>();
  for (const api of ['usb', 'hid'] as const) {
    if (!entries.some((e) => e.api === api)) continue;
    const all = await listDevices(api);
    for (const [id, at] of matchDevices(entries, api, all)) out.set(id, all[at]);
  }
  granted(...entries.filter((e) => out.has(e.id)).map((e) => identityKey(e)));
  return out;
}

/** Each entry's state; `attached`: the entries this page's machine has on a port now (its ids). */
export async function entryStates(entries: UsbEntry[], attached: Set<string>, locks: UsbLocks): Promise<EntryView[]> {
  const found = await findDevices(entries);
  const held = await locks.heldElsewhere();
  return Promise.all(
    entries.map(async (entry): Promise<EntryView> => {
      if (attached.has(entry.id)) return { entry, state: 'attached' };
      const lock = usbLock(entry);
      if (held.has(lock)) return { entry, state: 'held', holder: await locks.holder(lock) };
      if (found.has(entry.id)) return { entry, state: 'plugged' };
      return { entry, state: isGranted(identityKey(entry)) ? 'unplugged' : 'ungranted' };
    }),
  );
}

/**
 * The device locks of this page (docs/usb.md "Device locks": one machine at a time per device), held while a device is
 * attached here. A lock is held for its claims (`by`): each attach on the ports claims it with its connector's record,
 * and lets go of only its own claim (`drop(lock, by)`), so an attach that ends late (a stopped run's, a refused one)
 * can't let go of a lock another attach of the same device has. Without `by`, a take is a bare probe and a drop lets
 * go of the lock and every claim (another tab took it, the page closes). A stopped run's claims go once its device
 * worker has closed the devices (`dropAfter`), and another tab's ask for such a lock waits for that (`closing`).
 */
export class UsbLocks extends Locks {
  readonly #claims = new Map<string, Set<object>>();
  /** The claims of stopped runs still waiting for their devices' close (`dropAfter`), by lock: let go of once they are. */
  readonly #closing = new Map<string, Promise<unknown>>();
  /** `me`: the name of this page's machine; `release`: detaches the device whose lock another tab asks for. */
  constructor(store: Store, me: () => string, release: (lock: string) => void) {
    super(store, 'usb', me, release);
  }
  override async take(lock: string, o: { shared?: boolean; by?: object } = {}): Promise<boolean> {
    for (;;) {
      if (!(await super.take(lock, o))) return false;
      if (!o.by) return true;
      // A claim's last drop may have let it go between the browser's grant and here: then it is asked for again.
      if (!this.mine(lock)) continue;
      const claims = this.#claims.get(lock) ?? new Set();
      this.#claims.set(lock, claims.add(o.by));
      return true;
    }
  }
  /** Asks the tab that holds `lock` to let it go, then takes it (for the claim `by`). */
  override takeFrom(lock: string, o: { shared?: boolean; ms?: number; by?: object } = {}): Promise<boolean> {
    return super.takeFrom(lock, o); // its takes are this class's, with `o.by`
  }
  /**
   * Lets go of claim `by` once `closed` settles: a stopped run's device, the lock kept until its worker has closed the
   * device (web/app/usb-run-ports.ts `close`), so another tab's open can't find it still claimed.
   */
  dropAfter(lock: string, by: object, closed: Promise<unknown>) {
    const gone = closed.then(
      () => this.drop(lock, by),
      () => this.drop(lock, by),
    );
    const all = Promise.all([this.#closing.get(lock), gone]);
    this.#closing.set(lock, all);
    void all.then(() => {
      if (this.#closing.get(lock) === all) this.#closing.delete(lock);
    });
  }
  /** Resolves once `lock`'s claims of stopped runs are let go of (`dropAfter`): at once without any. */
  async closing(lock: string): Promise<void> {
    await this.#closing.get(lock);
  }
  override drop(lock: string, by?: object) {
    const claims = this.#claims.get(lock);
    if (by && (!claims?.delete(by) || claims.size)) return; // not this claim's, or others' still
    this.#claims.delete(lock);
    super.drop(lock);
  }
}
