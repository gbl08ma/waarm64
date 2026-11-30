// Driving a guest's serial console from a Playwright page whose `window.harness` has
// `output()`, `error()` and `send(text)` (tests/browser/tailnet.html, netguest.html).
import type { Page } from 'playwright-core';

const harness = <T>(page: Page, f: string) => page.evaluate(`window.harness.${f}`) as Promise<T>;
export const output = (page: Page) => harness<string>(page, 'output()');

/** Waits until the serial output (from `from`) matches; on failure says why, with `context()`'s extra words. */
export async function shows(page: Page, re: RegExp, ms: number, from = 0, context: () => Promise<string> = async () => '') {
  const deadline = Date.now() + ms;
  for (;;) {
    const out = (await output(page)).slice(from);
    const m = re.exec(out);
    if (m) return m;
    const err = await harness<string | undefined>(page, 'error()');
    if (err) throw new Error(`the machine worker failed: ${err}`);
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${re}${await context()}; the serial output ends: ${out.slice(-1500)}`);
    await page.waitForTimeout(250);
  }
}

// Each call's markers are its own (a module's base, random, and a count), so an end marker an earlier command printed
// late (one whose `run` timed out while it ran on) is never taken for this one's.
const MARKER_BASE = 100_000 + Math.floor(Math.random() * 800_000);
let calls = 0;

/**
 * Runs a shell command on the serial console; resolves with its output. The markers are built by the shell
 * (`$((n-1+1))`), so the echoed command line never matches them, only what ran (bash echoes the end line after the
 * command has run, so the output can't be cut by the echo). That echo, the prompt and the end line after the output,
 * isn't the output: it's cut off, so a command that prints nothing gives '' (it used to give the prompt's line, which a
 * wait for a non-empty answer took for one: tests/net-tailcat.test.ts's lease under load).
 *
 * The command runs in a subshell with its stdin from /dev/null: a command that reads stdin (`head`, `read`, `ssh`
 * without `-n`) would otherwise read the end line typed ahead, and `run` waited out its timeout; and the subshell isn't
 * interactive, so a job it starts with `&` prints no `[1] <pid>` or `[1]+ Done` into the answer. So `cd` and variables
 * don't carry to the next `run`. A job left running past the command still writes to the console; start one that
 * stays (a server) detached, its output redirected. `cmd` must be whole: an unbalanced quote takes the end line in.
 */
export async function run(page: Page, cmd: string, ms = 60_000, context?: () => Promise<string>) {
  const n = MARKER_BASE + ++calls;
  const from = (await output(page)).length;
  // `stty -echo` first: the end line typed ahead arrives while the command runs, when the terminal (not readline) would
  // echo what comes in, so a slow guest put part of it among the output ("D$((40+2))__", seen under ci-net.sh's load);
  // readline doesn't echo the lines it reads then either (`commandOutput`).
  const marker = (what: string) => `echo __${what}$((${n - 1}+1))__`;
  await page.evaluate((c) => (window as never as { harness: { send(s: string): void } }).harness.send(c), `stty -echo 2>/dev/null; ${marker('BEGIN')}; ( ${cmd}\n) </dev/null\n${marker('END')}\n`);
  await shows(page, new RegExp(`__BEGIN${n}__\\r?\\n[\\s\\S]*__END${n}__\\r?\\n`), ms, from, context);
  const out = (await output(page)).slice(from).replace(/\r/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  const begin = out.indexOf(`__BEGIN${n}__\n`) + `__BEGIN${n}__\n`.length;
  return commandOutput(out.slice(begin, out.indexOf(`__END${n}__`, begin)));
}

const END_ECHO = 'echo __END$((';
/**
 * What `run`'s command printed, from what the console showed between its markers: without the shell's prompt for the
 * end line that follows it, on a line of its own or after output that didn't end its line. With `stty -echo` readline
 * doesn't echo that line, so the prompt ends the last line (`root@localhost:~# ` and the newline readline writes when
 * it reads it); a shell that echoes puts `echo __END$((n-1+1))__` after the prompt. Left in, the prompt was a command's
 * answer when it printed nothing.
 */
export function commandOutput(between: string): string {
  const echoed = between.lastIndexOf(END_ECHO);
  const at = echoed >= 0 ? echoed : between.endsWith('\n') ? between.length - 1 : between.length;
  const line = between.lastIndexOf('\n', at - 1) + 1;
  const prompt = /root@[^\s:]+:\S*# $/.exec(between.slice(line, at)); // loginRoot's shell
  if (prompt) return between.slice(0, line + prompt.index);
  return echoed >= 0 ? between.slice(0, line) : between;
}

/**
 * Logs root in on the serial console (Debian's `login.noauth`): waits for the prompt, then for a shell, and keeps the
 * kernel's messages off the console (`dmesg -n 1`) so they don't land among `run`'s answers. A guest
 * restored from a booted-Debian fixture (tests/debian-fixture.ts) then takes the host's time: its clock stood still
 * since the fixture was made.
 */
export async function loginRoot(page: Page, loginMs = 240_000, context?: () => Promise<string>) {
  await shows(page, /\S+ login: /, loginMs, 0, context);
  await page.evaluate(() => (window as never as { harness: { send(s: string): void } }).harness.send('root\n'));
  await shows(page, /root@\S+:~# /, 60_000, 0, context);
  // The kernel's messages off the console (they stay in dmesg): one among a command's output was its answer's first
  // line ("hrtimer: interrupt took 37770016 ns" before an upload's answer, under load: #287).
  await run(page, 'dmesg -n 1', 30_000, context);
  if (await page.evaluate(() => (window as never as { harness: { restored?(): boolean } }).harness.restored?.() ?? false)) {
    await run(page, `date -u -s @${(Date.now() / 1000).toFixed(3)} > /dev/null`, 30_000, context);
  }
}
