// The worker of the introduction's guest (intro/guest.ts starts it; docs/frontend.md "The introduction"): the small
// machine in the first screen's frame. It fetches the core and the guest's one file (images/build.sh intro: a kernel
// with its initramfs inside, gzipped), boots it under the JIT on one vCPU, draws its framebuffer on the frame's canvas
// and passes its serial port's output on. Nothing of the page's machine is here: no devices, no disk, no network,
// nothing kept in the browser. What it does with the page's pause, resume and stop: intro/guest-control.ts.
import { compileCore } from '../../core.ts';
import { CORE } from '../../deflate.ts';
import { showFramebuffer } from '../../display.ts';
import { bootVm, type Vm } from '../../vm.ts';
import { warmWorkers } from '../../warm-workers.ts';
import { Ending } from '../../worker-end.ts';
import { guestControl, type Booted } from './guest-control.ts';
import type { FromGuest, GuestStart, ToGuest } from './guest-protocol.ts';

/** The guest's file (images/build.sh intro). */
const IMAGE = new URL('../../../target/images/intro/intro.img.gz', import.meta.url).href;
/** Its RAM: the kernel and BusyBox take ~6 MiB of it. */
const RAM = 64 << 20;

const post = (m: FromGuest) => self.postMessage(m);

/** A file whole, or an error that names it. */
async function file(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${new URL(url).pathname}: HTTP ${r.status}`);
  return r;
}

/** The guest's image: gunzipped here, unless a server that knew better already did (the gzip's two magic bytes). */
async function image() {
  const bytes = new Uint8Array(await (await file(IMAGE)).arrayBuffer());
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const plain = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(plain).arrayBuffer());
}

/** Boots the machine, and draws its framebuffer on the frame's canvas once its screen starts. */
async function boot(m: GuestStart, stopped: () => boolean): Promise<Booted | undefined> {
  // A start that fails or is stopped is this worker's end (the page terminates it next): the workers it made are left
  // to that end, as it ends them (a terminate just before strands both threads in Chromium:
  // https://github.com/gbl08ma/waarm64/issues/330). Held until it is known (`Ending`): a warm worker that failed to load.
  const starting = new Ending();
  // The machine's own workers load while the files come.
  const warm = warmWorkers(1, true, starting);
  let v: Vm;
  try {
    const [core, kernel] = await Promise.all([
      file(CORE)
        .then((r) => r.arrayBuffer())
        .then(compileCore),
      image(),
    ]);
    if (stopped()) {
      starting.settle(true);
      warm?.end({ ending: true });
      return undefined;
    }
    v = await bootVm(core, {
      ramSize: RAM,
      kernel,
      cmdline: `console=ttyAMA0 quiet waarm64.cols=${m.cols} waarm64.rows=${m.rows}`,
      framebuffer: { width: m.width, height: m.height },
      jit: 1,
      parallel: true,
      realtime: true,
      serialIn: m.serial,
      warm,
      ending: starting,
    });
  } catch (err) {
    starting.settle(true);
    warm?.end({ ending: true });
    throw err;
  }
  // The machine runs, unless a stop came meanwhile (its vCPU and compile workers are taken at its first run).
  starting.settle(stopped());
  const fb = v.framebuffer;
  if (!fb) throw new Error('the machine has no framebuffer');
  let shown: ReturnType<typeof showFramebuffer> | undefined;
  return {
    vm: v,
    screen: {
      // One context for the canvas's life: a pause stops the drawing, a resume starts it again.
      start: () => {
        if (shown) shown.start();
        else shown = showFramebuffer(m.screen, v.memory, fb, () => post({ type: 'screen' }));
      },
      stop: () => shown?.stop(),
    },
  };
}

const handle = guestControl(post, boot);
self.onmessage = (e: MessageEvent<ToGuest>) => handle(e.data);
