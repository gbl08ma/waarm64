// Playwright's protocol log for a test file (#286), imported before playwright-core so its logger sees the variables:
// every CDP command and event the file's browser exchanged, written to target/ci/pw-protocol-<pid>.log and kept only
// when a test asks (`keepProtocolLog`), e.g. when a Playwright call didn't return; deleted at the file's end otherwise.
// A stall then names the command that got no reply. A run that sets DEBUG itself keeps its own log.
import { mkdirSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL(`../target/ci/pw-protocol-${process.pid}.log`, import.meta.url));
const ours = !process.env.DEBUG && !process.env.DEBUG_FILE;
if (ours) {
  mkdirSync(new URL('../target/ci/', import.meta.url), { recursive: true });
  process.env.DEBUG = 'pw:protocol,pw:browser,pw:error';
  process.env.DEBUG_FILE = path;
}
let kept = '';

/** Keeps the log past the file's end; returns where it is (for the test's notes). */
export function keepProtocolLog(why: string) {
  if (!ours) return 'the run\'s own DEBUG_FILE';
  kept ||= why;
  return path;
}

/** At the file's end: the log deleted unless a test kept it. */
export function endProtocolLog() {
  if (!ours) return;
  if (kept) console.log(`# Playwright's protocol log kept (${kept}): ${path}`);
  else try { unlinkSync(path); } catch { /* not written */ }
}
