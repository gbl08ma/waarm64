// node --test's global setup (`--test-global-setup=./tests/dev-server.ts`: scripts/ci.sh, scripts/ci-fast.sh, `npm
// test`): one dev server (mode test) for the whole run, in the runner's process, its port given to the test files'
// processes in WAARM64_DEV_SERVER, where `startServer()` returns it (tools/serve.ts `SHARED_SERVER`). Each page module
// is then compiled once a run instead of once a test file (docs/testing.md "The shared dev server"). A file run on its
// own (`node --test tests/x.test.ts`) starts its own server, as before.
import type { Server } from 'node:http';
import { SHARED_SERVER, startServer } from '../tools/serve.ts';

let server: Server | undefined;

export async function globalSetup() {
  delete process.env[SHARED_SERVER]; // a server of our own, not one an outer run shares
  server = await startServer();
  process.env[SHARED_SERVER] = String((server.address() as { port: number }).port);
}

export async function globalTeardown() {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
}
