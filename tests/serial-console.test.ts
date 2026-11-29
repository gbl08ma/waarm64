// What `run` (tests/serial-console.ts) takes for a command's output, from consoles as Debian's shell writes them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandOutput } from './serial-console.ts';

const P = 'root@localhost:~# ';

test("a command's output is what it printed, without the prompt for the end line", () => {
  // `stty -echo` (run's own): readline doesn't echo the end line, so the prompt ends the console before the marker. A
  // command that printed nothing gave the prompt as its answer (#287's upload).
  assert.equal(commandOutput(`${P}\n`), '');
  assert.equal(commandOutput(`fe80::/64 dev eth0\n${P}\n`), 'fe80::/64 dev eth0\n');
  assert.equal(commandOutput(`no newline${P}\n`), 'no newline');
  assert.equal(commandOutput(`a\nb\nroot@localhost:/tmp# \n`), 'a\nb\n');
  // A shell that echoes: the end line after the prompt.
  assert.equal(commandOutput(`${P}echo __END$((40+2))__\n`), '');
  assert.equal(commandOutput(`2097152 abc\n${P}echo __END$((40+2))__\n`), '2097152 abc\n');
  assert.equal(commandOutput(`no newline${P}echo __END$((40+2))__\n`), 'no newline');
  // Output that only looks like a prompt mid-way stays.
  assert.equal(commandOutput(`${P}\nafter\n`), `${P}\nafter\n`);
  assert.equal(commandOutput(''), '');
});
