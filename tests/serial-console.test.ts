// What `run` (tests/serial-console.ts) takes for a command's output, from consoles as Debian's shell writes them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { commandOutput, run, shows } from './serial-console.ts';

const P = 'root@localhost:~# ';

test("a command's output is what it printed, without the prompt for the end line", () => {
  // `stty -echo` (run's own): readline doesn't echo the end line, so the prompt ends the console before the marker. A
  // command that printed nothing gave the prompt as its answer (#287's upload).
  assert.equal(commandOutput(`${P}\n`), '');
  assert.equal(commandOutput(`fe80::/64 dev eth0\n${P}\n`), 'fe80::/64 dev eth0\n');
  assert.equal(commandOutput(`no newline${P}\n`), 'no newline');
  assert.equal(commandOutput(`a\nb\nroot@localhost:/tmp# \n`), 'a\nb\n');
  // A shell that echoes: the end line after the prompt.
  assert.equal(commandOutput(`${P}echo __END$((123455+1))__\n`), '');
  assert.equal(commandOutput(`2097152 abc\n${P}echo __END$((123455+1))__\n`), '2097152 abc\n');
  assert.equal(commandOutput(`no newline${P}echo __END$((123455+1))__\n`), 'no newline');
  // Output that only looks like a prompt mid-way stays.
  assert.equal(commandOutput(`${P}\nafter\n`), `${P}\nafter\n`);
  assert.equal(commandOutput(''), '');
});

// `run` against a real interactive bash in a pty (`script`), as the guest's serial console runs one: what a stale end
// marker, a command reading stdin and a background job do to an answer. Its terminal is the harness guests' (`vt220`,
// systemd's for a serial getty) with readline's bracketed paste on, as Debian's bash has it: `ESC[?2004h` at each
// prompt and `ESC[?2004l` after each line read, which `run` strips (readline turns it off for `TERM=dumb`, and some
// hosts' inputrc off for all).
type Shell = { page: Page; end(): Promise<void> };
async function shell(): Promise<Shell> {
  const dir = mkdtempSync(join(tmpdir(), 'serial-console-'));
  writeFileSync(join(dir, 'rc'), "PS1='root@localhost:~# '; PS2='> '\n");
  writeFileSync(join(dir, 'inputrc'), 'set enable-bracketed-paste on\n');
  const env = { PATH: process.env.PATH, TERM: 'vt220', HOME: dir, INPUTRC: join(dir, 'inputrc') };
  const sh = spawn('script', ['-qfec', `bash --noprofile --rcfile ${dir}/rc -i`, '/dev/null'], { env });
  // Its end, whenever it comes (also before `end`, or a `script` that can't start): `end` never waits for a past event.
  const exited = new Promise<void>((r) => {
    sh.once('exit', () => r());
    sh.once('error', () => r());
  });
  sh.stdin.on('error', () => {}); // EPIPE once it ended: its end says so
  const end = async () => {
    // The shell's end of input ends it (and `script`) at once; a SIGTERM keeps `script` up for 2 s.
    sh.stdin.end();
    const kill = setTimeout(() => sh.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(kill);
    rmSync(dir, { recursive: true, force: true });
  };
  let out = '';
  sh.stdout.on('data', (d: Buffer) => (out += d.toString()));
  const harness = { output: () => out, error: () => undefined, send: (s: string) => sh.stdin.write(s) };
  const page = {
    evaluate: async (f: string | ((a: unknown) => unknown), arg?: unknown) => {
      if (typeof f === 'string') return f === 'window.harness.output()' ? harness.output() : undefined;
      (globalThis as { window?: unknown }).window = { harness };
      return f(arg);
    },
    waitForTimeout: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  } as unknown as Page;
  try {
    await shows(page, /root@localhost:~# (\x1b\[\?2004h)?$/, 10_000);
    assert.ok(out.includes('\x1b[?2004h'), "the shell's prompt has no bracketed paste: the tests below wouldn't cover its stripping");
  } catch (e) {
    await end(); // a shell that never showed its prompt doesn't keep the file running
    throw e;
  }
  return { page, end };
}

test("an answer is its own command's, not an earlier command's late end", async () => {
  const s = await shell();
  try {
    await assert.rejects(run(s.page, 'sleep 1; echo late', 200), /timed out/);
    assert.equal(await run(s.page, 'sleep 0.3; echo mine', 10_000), 'mine\n');
  } finally {
    await s.end();
  }
});

test("a command that reads stdin doesn't take the end line", async () => {
  const s = await shell();
  try {
    assert.equal(await run(s.page, 'head -c 1 >/dev/null; echo ok', 5_000), 'ok\n');
    assert.equal(await run(s.page, 'read -r x; echo "got [$x]"', 5_000), 'got []\n');
  } finally {
    await s.end();
  }
});

test("a background job's notices aren't in the answer", async () => {
  const s = await shell();
  try {
    assert.equal(await run(s.page, 'sleep 0.2 & echo started; wait; echo done', 5_000), 'started\ndone\n');
  } finally {
    await s.end();
  }
});
