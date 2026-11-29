// FIX loop 3 (#286): Playwright's protocol log for tests/browser.test.ts only, one file per process.
if (process.argv.some((a) => a.endsWith('tests/browser.test.ts'))) {
  process.env.DEBUG = 'pw:protocol,pw:browser,pw:error';
  process.env.DEBUG_FILE = `${process.env.FIX3_DIR}/pw-${process.pid}.log`;
}
