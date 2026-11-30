// A link's RENEW (docs/devices.md "A template's identity"; web/app/agent-link.ts `renew`): owed until the agent's
// RENEWED, sent at the HELLO of an agent that renews, once a connection (one that ends before RENEWED, a reset or the
// agent's restart, sends it again at the next).
import { CAP, decodeRenewed } from '../agent-frame.ts';

/** RENEW's random bytes. */
export const RENEW_BYTES = 64;

export class Renewal {
  /** RENEW is owed. A save meanwhile is flagged as a template (web/app/areas/snapshot-actions.ts). */
  owes = false;
  /** Sent on this connection. */
  #sent = false;
  /** What the agent's RENEWED said (the tests read it). */
  renewed?: { done: number; failed: number };
  /** The agent's RENEWED came: nothing is owed any more (web/app/renew-owed.ts clears the machine's mark). */
  onRenewed?: () => void;

  /** Owed (`owed`) from now on, not sent yet. */
  owe(owed: boolean) {
    this.owes = owed;
    this.#sent = false;
  }
  /** A new connection, or its end: not sent on it. */
  opened() {
    this.#sent = false;
  }
  /** RENEW through `send` (its payload: what it sent), if owed, not sent on this connection, and the agent renews (`caps`). */
  send(caps: number | undefined, send: (payload: Uint8Array) => boolean) {
    if (!this.owes || this.#sent || caps === undefined || !(caps & CAP.RENEW)) return;
    this.#sent = send(crypto.getRandomValues(new Uint8Array(RENEW_BYTES)));
  }
  /** The agent's RENEWED (its payload). */
  done(payload: Uint8Array) {
    this.renewed = decodeRenewed(payload);
    this.owes = false;
    this.onRenewed?.();
  }
}
