// The run's guest agent (docs/devices.md "The guest's agent"): its link over the vsock (web/app/agent-link.ts), and the
// guest's clock set to the browser's (docs/frontend.md "The guest's clock") whenever it may have fallen behind: at
// each agent's HELLO (a boot, the agent started again, a restore: the restored guest's agent connects again), after a
// save's pause (`syncClock`, web/app/areas/snapshot-actions.ts), and when the host's own sleep shows (the wall clock
// moving away from `performance.now()`, which the guest's counter follows and which may not count a host's sleep); and
// the screen's size, which the agent's session follows (DISPLAY: the guest's compositor or X server set to it); and the
// guest's graphical session as the agent says it (DESKTOP), as `body[data-desktop]` for the tests' waits (nothing the
// user sees: docs/devices.md "The desktop's state"); and the guest's OS as the agent names it (OS), for the status bar; whether it powers the guest off when asked (`canPower`);
// and the cards connected (CARDS, at each HELLO and change: docs/devices.md "A card nothing else manages").
import { CAP, DESKTOP, type GuestOs } from '../../agent-frame.ts';
import { AgentLink, pageCaps } from '../agent-link.ts';
import type { RenewOwed } from '../renew-owed.ts';
import type { KeyboardLayout } from '../keyboard.ts';
import { clockSync, dropCaches } from '../settings.ts';
import type { ClipboardShare } from '../clipboard.ts';
import type { AgentChannels } from '../run/start-message.ts';

type Size = { width: number; height: number };
/**
 * Where the page shows what the agent says (web/app/areas/agent-shown.ts: the status bar's OS, the toolbar's power):
 * `canPower` at each HELLO and connection's end, `ended` at the run's end (a pending power-off or reboot ends with it,
 * not with the connection: the guest's shutdown stops the agent first, web/app/run/soft-power.ts).
 */
export type AgentShown = { os(os: GuestOs | undefined): void; canPower(can: boolean): void; ended(): void };
const NOT_SHOWN: AgentShown = { os: () => undefined, canPower: () => undefined, ended: () => undefined };
/** The cards connected now (their MACs) and a way to hear of their changes (web/app/net-settled.ts `NetSettled`). */
export type CardsSource = { macs(): string[]; listen(f: () => void): void };
/** What follows each run's link from its start to its end (web/app/areas/grow-actions.ts: the disks grown in the guest). */
export type LinkFollower = { follow(link: AgentLink): void; end(): void };
/** The serial terminal's fit (web/app/areas/serial-terminal.ts `follow`): each size it takes told, or 80×25 without. */
export type ConsoleFit = { follow(tell: ((cols: number, rows: number) => void) | undefined): void; unfit(): void };

/**
 * What a run asks of its agent (web/app/run/runner.ts): its link begun and ended; a restore's renewals (`template`: its
 * identity too), the identity's the machine's once the restore `loaded` (web/app/renew-owed.ts).
 */
export type RunAgent = {
  begin(ch: AgentChannels, up: () => void): ClipboardShare | undefined;
  end(): void;
  restored(template: boolean): void;
  loaded(): Promise<void>;
  /** A disk's write found the browser's storage full (web/app/areas/trim-actions.ts `full`). */
  storageFull(): void;
};

/** `body[data-desktop]`'s words for DESKTOP's states (absent: no agent). */
const DESKTOP_WORDS: Record<number, string> = {
  [DESKTOP.NONE]: 'none',
  [DESKTOP.WAYLAND]: 'wayland',
  [DESKTOP.X11]: 'x11',
};

/** How long the guest's caches may take to drop before a snapshot goes on without (a `sync` of what it hasn't written). */
export const DROP_WAIT_MS = 15_000;

/** How often the page compares the wall clock with `performance.now()`. */
export const SLEEP_CHECK_MS = 10_000;
/** How far they may move apart between two checks before the guest's clock is set again. */
export const SLEEP_GAP_MS = 2_000;

export class AgentActions {
  #link: AgentLink | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  /** The screen's size the guest was last asked for (web/app/areas/screen-view.ts `sent`; none: no virtio-gpu). */
  readonly #size: () => Size | undefined;
  /** The keyboard layout the run gives its guest (web/app/areas/keys.svelte.ts `layout`; none: its own). */
  readonly #layout: () => KeyboardLayout | undefined;

  readonly #shown: AgentShown;
  readonly #follower: LinkFollower | undefined;
  /** The run's adapters connected now, and their changes (web/app/net-settled.ts). */
  readonly #cards: CardsSource | undefined;
  readonly #console: ConsoleFit | undefined;
  /** A template's renewal the machine owes, past one run (web/app/renew-owed.ts). */
  readonly #owed: RenewOwed | undefined;

  constructor(
    size: () => Size | undefined,
    layout: () => KeyboardLayout | undefined,
    shown = NOT_SHOWN,
    follower?: LinkFollower,
    cards?: CardsSource,
    console?: ConsoleFit,
    owed?: RenewOwed,
  ) {
    this.#size = size;
    this.#layout = layout;
    this.#shown = shown;
    this.#follower = follower;
    this.#cards = cards;
    this.#console = console;
    this.#owed = owed;
    cards?.listen(() => this.cards());
  }

  /**
   * A run's agent over its channel (none: the machine has no agent); `clipboard`, and the screen's size if there is
   * one (`display`): what the page's HELLO says (web/app/agent-link.ts `pageCaps`); `up` at each agent's HELLO (a sign that the guest is up). Under `?agentstub`
   * (web/app/run/dev-knobs.ts) the channel's device end is the tests' to play.
   */
  begin(ch: AgentChannels, up: () => void): AgentLink | undefined {
    this.end();
    const port = ch.agent?.port1;
    const size = this.#size();
    const link = (this.#link = port && new AgentLink(port, pageCaps(ch.clipboard, !!size)));
    window.__agent = link; // the tests' hooks
    window.__agentStub = ch.agentStub ? ch.agent?.port2 : undefined;
    this.#owed?.begin(link); // a boot of a machine whose identity is still a template's owes RENEW too
    if (!link) return undefined;
    const desktop = (d: number) => {
      document.body.dataset.desktop = DESKTOP_WORDS[d] ?? 'none';
    };
    desktop(link.desktop);
    link.onDesktop = desktop;
    link.onOs = (os) => this.#shown.os(os);
    link.onClose.push(
      () => this.#shown.canPower(false),
      () => this.#console?.follow(undefined),
    );
    if (size) link.display(size);
    link.onHello.push(
      up,
      () => this.syncClock(),
      () => this.keymap(this.#layout()),
      (h) => this.#shown.canPower((h.caps & CAP.POWER) !== 0),
      () => this.cards(),
      // The serial terminal fits its box for an agent that sets the guest's size to it (CONSOLE), else stays 80×25.
      (h) => this.#console?.follow(h.caps & CAP.CONSOLE ? (cols, rows) => link.console(cols, rows) : undefined),
    );
    this.#follower?.follow(link);
    let offset = Date.now() - performance.now();
    this.#timer = setInterval(() => {
      const now = Date.now() - performance.now();
      if (Math.abs(now - offset) > SLEEP_GAP_MS) this.syncClock();
      offset = now;
    }, SLEEP_CHECK_MS);
    return link;
  }

  /** The run ended (web/app/run/runner.ts `ended`): its link closed, the sleep check stopped. */
  end() {
    this.#link?.close();
    this.#link = undefined;
    this.#console?.unfit();
    clearInterval(this.#timer);
    this.#timer = undefined;
    window.__agent = undefined;
    delete document.body.dataset.desktop;
    this.#shown.os(undefined);
    this.#shown.ended();
    this.#follower?.end();
  }

  /** The screen's size the guest is asked for now (a new window size, settled): the agent's session takes it too. */
  display(size: Size) {
    this.#link?.display(size);
  }

  /**
   * The keyboard layout for the guest's running session (KEYMAP: the agent applies it where the session hasn't it), at
   * each agent's HELLO and when the setting is saved while the machine runs; false: not sent (no layout, no agent).
   */
  keymap(l: KeyboardLayout | undefined): boolean {
    return !!l && !!this.#link?.keymap(l);
  }

  /**
   * The run's adapters connected changed (or the agent said HELLO): the agent is told which cards are connected (CARDS),
   * and brings up one nothing in the guest manages (agent/src/card.rs).
   */
  cards() {
    if (this.#cards) this.#link?.cards(this.#cards.macs());
  }

  /** The run's link, if it has one. */
  get link(): AgentLink | undefined {
    return this.#link;
  }

  /**
   * The guest was restored (a snapshot, a suspended copy): from a template (`template`), its agent renews its identity
   * (web/app/agent-link.ts `renew`); from another, nothing is owed.
   */
  restored(template: boolean) {
    // The machine's debt reaches its link at the restore's `loaded`.
    if (this.#owed) this.#owed.restored(template, this.#link);
    else this.#link?.renew(template);
  }
  /** The restore loaded: what it owes is the machine's (web/app/renew-owed.ts `loaded`). */
  async loaded() {
    await this.#owed?.loaded();
  }

  /**
   * Whether the guest's identity is still a template's: its run's link owes RENEW (web/app/agent-link.ts `owesRenew`),
   * or the machine does (web/app/renew-owed.ts), with or without an agent. A save's flag (web/app/areas/snapshot-actions.ts).
   */
  owesRenew(): boolean {
    return !!this.#link?.owesRenew || !!this.#owed?.owes();
  }

  /**
   * Has the guest drop its clean caches (DROP), right before a snapshot or Suspend, under Preferences' switch; resolves
   * once it did, or failed, or the agent can't (none, no `CAP.DROP`), or `DROP_WAIT_MS` passed.
   */
  async dropCaches(): Promise<void> {
    if (dropCaches()) await this.#link?.dropCaches(DROP_WAIT_MS);
  }

  /** Sets the guest's clock to the browser's, under Preferences' switch; false: not sent (off, or no agent yet). */
  syncClock(): boolean {
    return clockSync() && !!this.#link?.time();
  }
}
