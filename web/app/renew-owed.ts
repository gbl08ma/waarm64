// A template's renewal owed by the machine, not by one run (docs/devices.md "A template's identity"): a restore of a
// template makes its run's link owe RENEW, and the guest's disk holds the template's identity (its machine id, random
// seed, SSH host keys) until the agent's RENEWED. A boot before that (Restart, the guest's own reboot, Off then Start,
// a resume that boots instead, the tab closed and the machine started again) is a new run with a new link: it owes the
// renewal still. So the debt is the machine's: known to this page from the restore's `loaded` to RENEWED, and kept in a
// stored machine's record (`MachineRecord.renewOwed`) for its next load; each run's link owes RENEW from its start
// while the machine does. A machine not stored is known by its own disk (the overlay that holds the identity): another
// disk chosen on the page is another machine, which owes nothing; the same disk chosen again owes it still.
import type { AgentLink } from './agent-link.ts';
import type { MachineRecord } from './shape.ts';
import type { Store } from './store.ts';

/** The machine the page holds and where it keeps its debt (a stored machine's record; none for one not stored). */
export type OwedMark = {
  /** Which machine the page holds now (its record's id; `TRANSIENT` and its disk's overlay for one not stored). */
  key(): string;
  /** Whether its record says it owes the renewal (as the page loaded it). */
  read(): boolean;
  /** Its record says `owed` from now on (machine `key`; nothing for one not stored). */
  write(key: string, owed: boolean): Promise<void>;
};

export class RenewOwed {
  readonly #mark: OwedMark;
  /** What this page knows each machine (by `key`) owes, past what its record said at its loading. */
  readonly #known = new Map<string, boolean>();
  /** The run's restore said whether it's a template's (`restored`): the machine's debt once it loaded (`loaded`). */
  #restored: { key: string; template: boolean } | undefined;

  constructor(mark: OwedMark) {
    this.#mark = mark;
  }

  /** Whether the machine the page holds owes its renewal. */
  owes(): boolean {
    return this.#known.get(this.#mark.key()) ?? this.#mark.read();
  }

  /** A run's link (none: no agent): it owes RENEW from its start while the machine does; its RENEWED ends the debt. */
  begin(link: AgentLink | undefined) {
    this.#restored = undefined;
    if (!link) return;
    const key = this.#mark.key();
    link.renewal.onRenewed = () => void this.#set(key, false);
    if (this.owes()) link.renew();
  }

  /**
   * The run restored a snapshot or a suspended copy (the worker's `restored`, before its `loaded`): its link owes RENEW
   * where it's a template's (`template`), else nothing (the identity is the snapshot's own).
   */
  restored(template: boolean, link: AgentLink | undefined) {
    this.#restored = { key: this.#mark.key(), template };
    link?.renew(template);
  }

  /** The run's restore loaded (before its vCPUs run): its debt, or none, is the machine's from now on. */
  async loaded() {
    const r = this.#restored;
    this.#restored = undefined;
    if (r) await this.#set(r.key, r.template);
  }

  async #set(key: string, owed: boolean) {
    this.#known.set(key, owed);
    await this.#mark.write(key, owed).catch((e: unknown) => console.warn('waarm64: the renewal owed not kept:', e));
  }
}

/** A key's start that no record's id has (web/app/shape.ts `newId`): a machine not stored, by its own disk's overlay. */
const TRANSIENT = 'transient:';

/**
 * A stored machine's mark in its record (`renewOwed`), through the store; none for a machine not stored, known by its
 * own disk (`disk`: its overlay, web/app/run/page-disks.ts `overlayName`; none for a machine without one).
 */
export function recordMark(
  m: { readonly stored?: { record: MachineRecord } },
  store: Pick<Store, 'update'>,
  disk: () => string | undefined,
): OwedMark {
  const write = (r: MachineRecord | undefined, owed: boolean) =>
    r && !!r.renewOwed !== owed ? { ...r, renewOwed: owed ? (true as const) : undefined } : undefined;
  return {
    key: () => m.stored?.record.id ?? `${TRANSIENT}${disk() ?? ''}`,
    read: () => !!m.stored?.record.renewOwed,
    write: async (key, owed) => {
      if (!key.startsWith(TRANSIENT)) await store.update('machines', key, (r) => write(r, owed));
    },
  };
}
