// How a worker's own workers end (docs/host-code.md §2.1). A module of its own, naming no worker's file: those that
// import it run in workers that web/warm-workers.ts names, and a worker whose bundle names its own file breaks the
// page's build (Vite emitted no vCPU, compile or device worker).
/**
 * Ends `w`, a worker this thread started. `ending`: the caller says this thread ends next (its owner's `terminate`
 * follows: the machine worker's stop or failed start, a disk job's end); in a browser worker `w` is then left to that
 * end, which ends it with this one. Otherwise (the thread goes on: a failed resume that boots again, the snapshot round
 * trips of the tests; or the page and Node, where nothing ends it for us) it is terminated here. An {@link Ending}
 * holds `w` until its thread's outcome is known. Chromium (155, 157 and 158 measured) strands a worker that terminates
 * a worker of its own just before it is terminated itself (within ~1 s; a `self.close()` instead strands it too):
 * neither thread exits, and their memories (a machine's guest RAM) stay until the page goes (bench/boot/REPORT.md
 * "Workers stranded at a machine's end", "FIX loop 7"; https://github.com/gbl08ma/waarm64/issues/330). A terminate in
 * the middle of the thread's life strands nothing.
 */
export function endWithOwner(w: { terminate(): void }, ending: boolean | Ending) {
  if (ending instanceof Ending) return ending.end(w);
  if (ending && typeof WorkerGlobalScope !== 'undefined') return;
  w.terminate();
}

/**
 * The end of the workers a start ends before it knows whether its thread ends next: the machine worker's start, whose
 * failure is the thread's end (the page terminates it) while a failed resume boots again and a boot goes on; each held
 * (`end`) until `settle` says which, then ended as {@link endWithOwner} says. One ended after `settle` is ended at
 * once; `settle` counts once.
 */
export class Ending {
  #held: { terminate(): void }[] = [];
  #ending: boolean | undefined;
  end(w: { terminate(): void }) {
    if (this.#ending === undefined) this.#held.push(w);
    else endWithOwner(w, this.#ending);
  }
  /** `ending`: the thread ends next (the start failed, or was stopped); false, it goes on (the machine runs). */
  settle(ending: boolean) {
    this.#ending ??= ending;
    for (const w of this.#held.splice(0)) endWithOwner(w, this.#ending);
  }
}

/**
 * How a close ends what it started (`endWithOwner`): `ending`, this thread ends right after it; an {@link Ending},
 * as its thread's outcome says.
 */
export type CloseOptions = { ending?: boolean | Ending };
