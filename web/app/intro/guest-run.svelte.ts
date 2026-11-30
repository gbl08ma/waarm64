// The introduction's guest as the first screen shows it (IntroGuest.svelte): its state, the tour's mark it is at, its
// counters, and the terminal its serial port is on. One run at a time; a run's canvas is its own (intro/guest.ts).
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { MARKS, type GuestStats, type Mark } from './guest-protocol.ts';
import { canRunGuest, startGuest, type Guest } from './guest.ts';

/** The guest's framebuffer and its terminal: the frame is drawn for these (a narrow window's terminal: `columns`). */
export const SCREEN = { width: 512, height: 320 } as const;
export const TERMINAL = { cols: 64, rows: 8 } as const;
/** The terminal's font size: xterm.js takes a number (a cell ~7 px wide: 64 columns in the frame's 512). */
const FONT_SIZE = 12;
/** The fewest columns a narrow window's terminal is given. */
const MIN_COLS = 20;

/**
 * The columns that fit `box` in `font`: 64, or as many as fit in a narrow window (told to the guest at its boot, so
 * its lines wrap where the terminal's do; a window resized later keeps the run's).
 */
function columns(box: HTMLElement, font: string) {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return TERMINAL.cols;
  ctx.font = `${FONT_SIZE}px ${font}`;
  const cell = ctx.measureText('W'.repeat(32)).width / 32;
  const style = getComputedStyle(box);
  const room = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  if (!(cell > 0) || !(room > 0)) return TERMINAL.cols;
  return Math.max(MIN_COLS, Math.min(TERMINAL.cols, Math.floor(room / (cell + 0.01))));
}

/** A token's value, for xterm.js, which takes colors as strings. */
const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export class GuestRun {
  /**
   * `unable`: this browser can't run it, or it failed (the plate shows instead). `waiting`: not started (the visitor
   * asked for less motion: a click starts it). `starting`: fetched and booting, nothing drawn yet. `running`. `off`:
   * the guest powered itself off.
   */
  state = $state<'unable' | 'waiting' | 'starting' | 'running' | 'off'>(canRunGuest() ? 'waiting' : 'unable');
  /** The tour's last mark (none before the first picture's). */
  mark = $state<Mark>();
  stats = $state<GuestStats>();
  /** Counts the runs: the frame's canvas is made anew for each (a canvas is handed to a worker once). */
  run = $state(0);
  #guest?: Guest;
  #term?: Terminal;
  #paused = false;

  /**
   * Starts a run on `canvas` with its terminal in `box`. `leave`: Esc in the terminal, which gives the keyboard back
   * (where it goes is the caller's).
   */
  start(canvas: HTMLCanvasElement, box: HTMLElement, leave: () => void) {
    if (this.state === 'unable' || this.#guest) return;
    this.state = 'starting';
    this.mark = this.stats = undefined;
    const fontFamily = token('--font-mono');
    const size = { cols: columns(box, fontFamily), rows: TERMINAL.rows };
    const term = (this.#term = new Terminal({
      ...size,
      scrollback: 500,
      fontFamily,
      fontSize: FONT_SIZE,
      theme: { background: token('--well-bg'), foreground: token('--text'), cursor: token('--accent') },
    }));
    term.open(box);
    // Not a stop of the Tab key: a terminal keeps every key it is given (Tab among them, and the first key ends the
    // tour), so the keyboard's way down the page passes it by. A click gives it the keyboard, or the frame's button
    // (`focus`); Esc gives it back, a key the guest's shell can do without (its arrows and keys come as other keys).
    if (term.textarea) term.textarea.tabIndex = -1;
    term.attachCustomKeyEventHandler((e) => {
      if (e.key !== 'Escape' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return true;
      if (e.type === 'keydown') leave();
      return false;
    });
    // The tour's marks (images/intro/tour): an OSC 777 `waarm64;<mark>`, in the order of the text around them.
    term.parser.registerOscHandler(777, (data) => {
      const mark = MARKS.find((m) => data === `waarm64;${m}`);
      if (mark) this.mark = mark;
      return true;
    });
    const guest = (this.#guest = startGuest({
      canvas,
      ...SCREEN,
      ...size,
      onOutput: (text) => term.write(text),
      onScreen: () => {
        if (this.#guest === guest) this.state = 'running';
      },
      onStats: (stats) => (this.stats = stats),
      onEnd: (state, detail) => {
        if (this.#guest !== guest) return;
        if (state === 'failed') console.warn("The introduction's machine didn't run:", detail);
        void this.stop(state === 'off' ? 'off' : 'unable');
      },
    }));
    term.onData((d) => guest.send(d));
    if (this.#paused) guest.pause();
  }

  /** Gives the terminal the keyboard (the frame's button: a way in for a keyboard alone). */
  focus() {
    this.#term?.focus();
  }

  /** Pauses the run (scrolled away, a hidden tab, the visitor's Pause), and lets it go on. */
  pause(paused: boolean) {
    if (paused === this.#paused) return;
    this.#paused = paused;
    if (paused) this.#guest?.pause();
    else this.#guest?.resume();
  }

  /** Ends the run and frees what it took (`then`: what the frame shows after). */
  async stop(then: 'waiting' | 'off' | 'unable' = 'waiting') {
    // The worker first: whatever the page's own cleanup does, the machine ends.
    const stopped = this.#guest?.stop();
    this.#guest = undefined;
    this.#term?.dispose();
    this.#term = undefined;
    if (this.state !== 'unable') this.state = then;
    this.run++;
    await stopped;
  }
}
