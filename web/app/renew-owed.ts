// A template's renewal owed by the machine, not by one run (docs/devices.md "A template's identity"): a restore of a
// template makes its run's link owe RENEW once it loaded, and the guest's disk holds the template's identity (its
// machine id, random seed, SSH host keys) until the agent's RENEWED. A boot before that (Restart, the guest's own
// reboot, Off then Start, a resume that boots instead, the tab closed and the machine started again) is a new run with a
// new link: it owes the renewal still. So the debt is the machine's: known to this page from the restore's `loaded` to
// RENEWED, and kept in a stored machine's record (`MachineRecord.renewOwed`) for its next load; each run's link owes
// RENEW from its start while the machine does, and a save flags its copy as a template's while it does (with or
// without an agent: web/app/areas/agent-actions.ts `owesRenew`). The debt is the disk's that holds the identity: a
// stored machine's boot overlay (its record names it), a machine not stored's own overlay. Another disk or overlay
// chosen is another identity, which owes nothing; the same one chosen again owes it still.
import type { AgentLink } from './agent-link.ts';
import type { MachineRecord } from './shape.ts';
import type { Store } from './store.ts';

/** The machine the page holds and where it keeps its debt (a stored machine's record; none for one not stored). */
export type OwedMark = {
  /** Which machine and disk the page holds now (its record's id and boot overlay; `TRANSIENT` and its disk's overlay for one not stored). */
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
  /**
   * The run's restore said whether it's a template's (`restored`): its link's and the machine's debt once it loaded
   * (`loaded`). A restore that boots instead never loads, and its run owes what the machine does.
   */
  #restored: { key: string; template: boolean; link: AgentLink | undefined } | undefined;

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
   * The run restored a snapshot or a suspended copy (the worker's `restored`, before its `loaded`): from its `loaded`,
   * its link owes RENEW where it's a template's (`template`), else nothing (the identity is the snapshot's own).
   */
  restored(template: boolean, link: AgentLink | undefined) {
    this.#restored = { key: this.#mark.key(), template, link };
  }

  /** The run's restore loaded (before its vCPUs run): its debt, or none, is its link's and the machine's from now on. */
  async loaded() {
    const r = this.#restored;
    this.#restored = undefined;
    if (!r) return;
    r.link?.renew(r.template);
    await this.#set(r.key, r.template);
  }

  async #set(key: string, owed: boolean) {
    this.#known.set(key, owed);
    await this.#mark.write(key, owed).catch((e: unknown) => console.warn('waarm64: the renewal owed not kept:', e));
  }
}

/** A key's start that no record's id has (web/app/shape.ts `newId`): a machine not stored, by its own disk's overlay. */
const TRANSIENT = 'transient:';
/** Between a stored machine's record id and its boot overlay in its key (no record's id has it). */
const OVERLAY = '|';

/**
 * A stored machine's mark in its record (`renewOwed`: the boot overlay that owes, `true` for one without), through the
 * store; none for a machine not stored, known by its own disk. `disk`: the boot disk's overlay (web/app/run/page-disks.ts
 * `overlayName`; none for a machine without one).
 */
export function recordMark(
  m: { readonly stored?: { record: MachineRecord } },
  store: Pick<Store, 'update'>,
  disk: () => string | undefined,
): OwedMark {
  /** What overlay `overlay` owing (`owed`) or not makes of record `r`; none: nothing to write. */
  const write = (r: MachineRecord | undefined, overlay: string, owed: boolean): MachineRecord | undefined => {
    const at = overlay || (true as const);
    if (!r || (owed ? r.renewOwed === at : r.renewOwed !== at && r.renewOwed !== true)) return undefined; // another overlay's stays
    return { ...r, renewOwed: owed ? at : undefined };
  };
  return {
    key: () => (m.stored ? `${m.stored.record.id}${OVERLAY}${disk() ?? ''}` : `${TRANSIENT}${disk() ?? ''}`),
    read: () => {
      const owed = m.stored?.record.renewOwed;
      return owed === true || (owed !== undefined && owed === disk()); // `true`: a record from before it named one
    },
    write: async (key, owed) => {
      if (key.startsWith(TRANSIENT)) return;
      const at = key.indexOf(OVERLAY);
      const overlay = key.slice(at + 1);
      await store.update('machines', key.slice(0, at), (r) => write(r, overlay, owed));
    },
  };
}
