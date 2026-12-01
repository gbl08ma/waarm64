// Locks on things one running machine has at a time (a USB device, docs/usb.md "The page"; a network connection,
// docs/networking/adapters.md §2.3; a shared folder, docs/shares.md, which several can read): a Web Lock per thing, held
// while this page's machine has it. Other tabs ask
// who holds one (`<topic>-who`, answered `<topic>-held` with the machine's name) and ask the holder to let it go
// (`<topic>-release`), over the store's channel. Without Web Locks (Node's tests may lack them) every take succeeds.
// A drop lets go of what is held: a take still waiting for the browser lands afterwards, so its caller checks after
// the take that it still wants the lock (the USB claims, NetClaims' `stopped`, PageFolders' attachments).
import type { Note, Store } from './store.ts';

export class Locks {
  /** The locks this page holds: what lets each go, and the request's promise (settled once the browser released it). */
  private held = new Map<string, { release: () => void; done: Promise<unknown> }>();
  /** The locks let go here that the browser may still report held (Web Locks release asynchronously). */
  private releasing = new Map<string, Promise<unknown>>();
  /** How many locks were let go here: `heldElsewhere` reads again if one was during its query. */
  private drops = 0;
  private store: Store;
  private topic: string;
  private me: () => string;
  private release: (lock: string) => void;
  /** Who waits for the name of a lock's holder: each ask its own, so asks at once don't take each other's answer. */
  private answers = new Map<string, Set<(name: string) => void>>();
  private off: () => void;

  /** `topic`: the notes' prefix; `me`: the name of this page's machine; `release`: lets go of what another tab asks for. */
  constructor(store: Store, topic: string, me: () => string, release: (lock: string) => void) {
    [this.store, this.topic, this.me, this.release] = [store, topic, me, release];
    this.off = store.onNote((n: Note) => {
      const lock = typeof n.lock === 'string' ? n.lock : '';
      if (n.topic === `${topic}-who` && this.held.has(lock))
        store.tell({ topic: `${topic}-held`, lock, name: this.me() });
      else if (n.topic === `${topic}-held`)
        for (const answer of [...(this.answers.get(lock) ?? [])]) answer(String(n.name));
      else if (n.topic === `${topic}-release` && this.held.has(lock)) this.release(lock);
    });
  }

  mine(lock: string) {
    return this.held.has(lock);
  }

  /** The takes on their way (the browser's answer): a second take of the same lock meanwhile shares the first's. */
  private taking = new Map<string, Promise<boolean>>();

  /**
   * Takes `lock` if no one holds it (`shared`: or others only read): false if another machine does. Two takes at once
   * share one request (the page doesn't contend with itself), and a lock let go here is asked for again only once the
   * browser has released it (until then it would refuse the page its own lock).
   */
  take(lock: string, o: { shared?: boolean } = {}): Promise<boolean> {
    if (this.held.has(lock)) return Promise.resolve(true);
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a probe: no Web Locks in Node's tests
    if (!globalThis.navigator?.locks) return Promise.resolve(true);
    const key = `${o.shared ? 'shared' : 'exclusive'}:${lock}`;
    const was = this.taking.get(key);
    if (was) return was;
    const asked = this.request(lock, o).finally(() => this.taking.delete(key));
    this.taking.set(key, asked);
    return asked;
  }
  private async request(lock: string, o: { shared?: boolean }) {
    await this.releasing.get(lock);
    if (this.held.has(lock)) return true;
    let release!: () => void;
    const kept = new Promise<void>((resolve) => {
      release = resolve;
    });
    let done!: Promise<unknown>;
    const got = await new Promise<boolean>((resolve) => {
      done = navigator.locks.request(lock, { ifAvailable: true, mode: o.shared ? 'shared' : 'exclusive' }, (l) => {
        resolve(!!l);
        return l ? kept : undefined;
      });
    });
    if (got) this.held.set(lock, { release, done });
    return got;
  }

  drop(lock: string) {
    const h = this.held.get(lock);
    if (!h) return;
    this.held.delete(lock);
    this.drops++;
    h.release();
    const settled = h.done.catch(() => undefined);
    this.releasing.set(lock, settled);
    void settled.then(() => {
      if (this.releasing.get(lock) === settled) this.releasing.delete(lock);
    });
  }
  dropAll() {
    for (const l of [...this.held.keys()]) this.drop(l);
  }

  /**
   * The locks another tab holds now: those held anywhere, less this page's, once this page's let-go locks are released
   * (until then the browser still reports them, and a machine that just stopped would look like another tab's).
   */
  async heldElsewhere(): Promise<Set<string>> {
    for (let tries = 0; ; tries++) {
      await Promise.all(this.releasing.values());
      const drops = this.drops;
      const all = await heldLocks();
      if (drops === this.drops || tries >= 3)
        return new Set([...all].filter((l) => !this.held.has(l) && !this.releasing.has(l)));
    }
  }

  /** The name of the machine that holds `lock` in another tab (undefined if none answers in time). */
  holder(lock: string, ms = 400): Promise<string | undefined> {
    return new Promise((resolve) => {
      const waiting = this.answers.get(lock) ?? new Set();
      this.answers.set(lock, waiting);
      const done = (name?: string) => {
        clearTimeout(t);
        waiting.delete(answer);
        if (!waiting.size && this.answers.get(lock) === waiting) this.answers.delete(lock);
        resolve(name);
      };
      const answer = (name: string) => done(name);
      const t = setTimeout(done, ms);
      waiting.add(answer);
      this.store.tell({ topic: `${this.topic}-who`, lock });
    });
  }

  /** Asks the tab that holds `lock` to let it go, then takes the lock (false if it isn't let go within `ms`). */
  async takeFrom(lock: string, o: { shared?: boolean; ms?: number } = {}): Promise<boolean> {
    const ms = o.ms ?? 8000;
    this.store.tell({ topic: `${this.topic}-release`, lock });
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await this.take(lock, o)) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  close() {
    this.dropAll();
    this.off();
  }
}

/** The locks held now by anyone (every tab of this origin). */
export async function heldLocks(): Promise<Set<string>> {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- a probe: no Web Locks in Node's tests
  if (!globalThis.navigator?.locks) return new Set();
  const q = await navigator.locks.query();
  return new Set((q.held ?? []).flatMap((l) => (l.name ? [l.name] : [])));
}
