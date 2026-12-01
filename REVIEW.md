# Review: alignment and Device memory, reserved FP words, the JIT host's keeping, the serial terminal's hold

Static review of origin/main at 8316d82d (FIX loops 70, 72, 73). Nothing was built or run. Each finding was
checked against the code. The architecture's rules come from the Arm pseudocode as I recall it:
`AArch64.FirstStageTranslate` in v8.0, and `AArch64.S1Translate` / `AArch64.S1DisabledOutput` /
`AArch64.S1HasAlignmentFault` in the current ARM ARM. I couldn't fetch the ARM ARM here, so check the order
against DDI0487 before fixing.

## 1. A misaligned access, or DC ZVA, to a Device page it may not access takes a Permission fault where the architecture gives an Alignment fault (medium)

**Where:** `core/src/mmu.rs:1090` (`Mmu::miss`): `if !w.allows(el, u) { return Err(Permission) }` comes *before*
`if w.device() && device_check && misaligned { return Err(Align) }`. `docs/cpu.md:236` states that order too ("after
the walk and its permission check").

**Sequence (MMU on):** a stage 1 page or block with a Device-nGnRnE MAIR attribute that is read-only at EL1 (AP[2] = 1),
then `str w0, [x1]` with x1 = page + 2, or `dc zva, x1` on that page. The same goes for an EL0 `ldr x0, [x1]` at
page + 4 on a Device page that EL0 can't access.
- Architecture: the Alignment fault caused by memory type is raised in stage 1 translation once the walk succeeds,
  and *before* the permission check. v8.0's `AArch64.FirstStageTranslate` runs "Check for unaligned data accesses to
  Device memory" (DCZVA included) before `AArch64.CheckPermission`. Current pseudocode `AArch64.S1Translate` runs
  `if AArch64.S1HasAlignmentFault(...) then Fault_Alignment elsif AArch64.S1HasPermissionsFault(...) then
  Fault_Permission`. The result is DFSC 0b100001: ESR 0x96000061 for the store, or 0x96000021 for the EL0 load,
  taken to EL1.
- waarm64: a Permission fault (DFSC 0b0011xx at the walk's level). Linux reports this to a user process as SIGSEGV
  instead of SIGBUS (BUS_ADRALN), for example on a misaligned access to a read-only UIO or `/dev/mem` mapping.

Every path reaches this: the interpreters, the block interpreter (Device entries never hit), and the JIT (Device
TLB entries miss, so `jit_exec_mmu` runs). It also reaches the page-crossing pieces of `span` (`split`), and
`host_aligned`'s DC ZVA (`zva` is passed as `split`). A Device entry already cached in the TLB is checked for
alignment first (`miss`'s cached path), so the order depends on whether an earlier permitted access filled the
entry. That alone is a sign the walk path's order is unintended.

`Bus::q_aligned` (mmu.rs:1340-1361) adds a second effect. For `str q0, [x1]` at a read-only Device page + 8,
`span` returns the Permission fault, `q_aligned` ignores it, and the high half's 8-byte write (8-aligned) then
faults with Permission at **x1 + 8**. The architecture gives an Alignment fault at x1.

**How sure:** about 80%. The code order is certain. The architectural order comes from the pseudocode as recalled
above.

**Confirming test:** a case in `tests/baremetal/devalign.c`'s MMU-on section. Map a second alias of RAM as
Device-nGnRnE and read-only (`AP[2]` = 1, `3UL << 53` as the alias has). Then
`faults(FEW, "str w0, [x1]", ro + 2, ALIGN_WRITE, …)`, `zva_faults(FEW, ro, …)` and
`faults(FEW, ".inst 0x3d800020", ro + 8, ALIGN_WRITE, …)` (str q0, FAR = ro + 8). Check it against the M4 with
`oracle.sh` first. As a unit test in `core/src/mmu/tests.rs`: a walk to a read-only Device page, then
`Mmu::write(c, va + 2, 4, …)` expecting `FaultKind::Align`.

## 2. With the MMU off, a misaligned access or DC ZVA above the PA range takes an Alignment fault where the architecture gives an Address size fault at level 0 (low)

**Where:** `core/src/mmu.rs:1216` (`Mmu::span`) checks `checks_all` (Device, `is_vm`) alignment before any address
check. `mmu.rs:1333` (`host_aligned`'s `zva` refusal) and `mmu.rs:1345` (`q_aligned`) do the same. The
Address size fault comes only later, from `flat_fault` on the way out of `Mem::host`.

**Sequence:** a VM's vCPU at EL1 with SCTLR_EL1.M = 0 and A = 0. Run `ldr x0, [x1]` with x1 = `1 << 40 | 4`, which
is past `PA_BITS` = 40. Or run `dc zva, x1` with x1 = `1 << 40`.
- Architecture: with stage 1 disabled, `AArch64.S1DisabledOutput` checks `va<addrtop:PAMax>` first and gives
  `Fault_AddressSize` at level 0. Only after that does it check `S1HasAlignmentFault`, the Device memory type's
  check, which DC ZVA's is too. (v8.0's `TranslateAddressS1Off` raises the Address size fault, and
  `FirstStageTranslate` checks Device alignment only `if !IsFault(...)`.) Expected ESR: 0x96000000 for the load,
  0x96000040 for DC ZVA.
- waarm64: ESR 0x96000021 / 0x96000061 (Alignment). An *aligned* access at the same address does get the Address
  size fault (`flat_fault`), so only the misaligned ones differ.

SCTLR_EL1.A = 1 is different, and the code is right there: `AArch64.CheckAlignment` faults before translation.
Only the memory-type check is out of order. Loop 73 made this reachable: before it, a VM's MMU-off accesses ran
unchecked on `Flat` unless A was set.

**How sure:** about 75% on the architecture (the same recall caveat). The code order is certain.

**Confirming test:** in devalign.c's MMU-off part,
`faults(FEW, "ldr x0, [x1]", (1UL << 40) + 4, 0x96000000UL, …)` and the DC ZVA one, checked on the M4 (its PARange
differs, so take an address past its PA size there). Or a unit test: `Mmu::read(c, 1 << 40 | 4, 8)` with
`c.features |= FEATURE_GICV3`, M = 0, expecting `FaultKind::AddressSize(0)`.

## 3. The bare-metal tests' "the JIT compiles it" loops mostly don't run compiled code in the plain JIT mode, the one `scripts/ci.sh` runs (low)

**Where:** `tests/baremetal/fpundef.c:3,7` (`ROUNDS 16`, "Each case runs in a loop, so the JIT compiles it") and
`tests/baremetal/devalign.c:5-6,13` (`HOT 1500`, "which the JIT compiles (its threshold is 1,000 dispatches)").

**Why it lets a defect through:** in `Config::DEFAULT` a block joins a batch only past 1,000 dispatches
(`jit/mod.rs:221`). The batch is emitted only once its blocks have run `BATCH_STEPS` = 50,000 interpreted steps
(`jit/mod.rs:533`, `Cache::due`).
- fpundef: 16 rounds never reach the threshold, so in JIT mode 1 every case runs in the interpreters.
- devalign: each `HOT` macro is its own code. Its loop blocks join only at about iteration 1,000, and the remaining
  ~500 iterations add roughly 10-20k steps (the loop's ~20-40 instructions; the exception handler's blocks are
  compiled once the first HOT case has filled a batch). So a HOT case's blocks are emitted only when the steps
  accumulated over *several* HOT cases reach 50k. Some of the later cases may never run compiled. Which cases do
  (12 `ldr x`, 14 `ldp`, 16 `str`, 25 `ldr q` at +8, 30 `dc zva`) depends on step counts I didn't measure.
  Confidence: medium.

The plain JIT is what the `bare-metal … : JIT` and `parallel: … (JIT)` cases run in `scripts/ci.sh`. JIT-stress and
JIT-check compile everything, but they run only under `WAARM64_JIT_VARIANTS=1` (`scripts/ci-jit.sh`). A regression
in the flat bus's Device guard (`emit.rs:3666-3676`, for example a Q treated as two 8-byte halves, `align` 7) or in
the `DC_ZVA if … device: true` refusal (`emit.rs:2927`) therefore passes `ci.sh`, and loop 73's push tier, unless
ci-jit.sh also runs. The commit's planted bugs were "each caught", presumably by ci-jit.sh.

**Confirming test:** run devalign.bin in JIT mode 1 with the JIT's stats printed (`helper_ops` for the faulting
words, or modules emitted per case), or plant the guard bug and run only `bare-metal devalign.bin: JIT`. To fix,
either make the loops long enough to fill a batch (HOT ≥ ~5,000, ROUNDS ≥ ~1,200), or run these two files in the
tests' forced mode (threshold 0) from ci.sh. Also correct the comments.

## 4. The serial terminal never refits while the guest reports its cursor position more than once a second (low; arguably by design)

**Where:** `web/app/areas/serial-terminal.ts:99,159-173`. Each cursor position report moves `#reported` forward.
The held timer's callback calls `#resize` again, which computes `wait` from the newest `#reported` and re-arms.

**Sequence:** an agent's HELLO, or a box resize, while the guest's foreground program asks `CSI 6n` at least once a
second. Line editors that query the cursor at every prompt do this: crossterm/reedline (nushell), PSReadLine, some
zsh/fish setups. Holding Enter is enough. The terminal keeps its old size, and the guest is told no new size, until
the queries pause for a whole second. A program that polls the cursor continuously starves the refit indefinitely.
Nothing is lost, and the last wanted size wins once the queries stop.

**How sure:** certain that it happens. Whether it matters is a product call.

**Confirming test:** in `tests/page-console.test.ts`'s stub-agent setup, have the guest write `ESC [6n` every 500 ms
for 5 s while the box grows. `data-size` stays at the old size throughout. A cap fixes it (for example,
hold at most 1 s past the *first* report of a run of them, or at most N seconds in total).

## Checked and found fine

- **The VM's MMU-off regime choice.** `interp::steps`, `jit::steps` (`is_vm` → `Mmu`), the block interpreter
  (`Fast::ctx` is null with M = 0, so every fast path, `K::Fp`, `K::Zva`, `K::Ldx/Stx` and `K::LdLit` included, goes to
  `run`/`exec_at_op`), `Regime for Mmu::key` (flat key with M = 0), and `Io`, which forwards `q_aligned`
  and `host_aligned`. `Cache::features` carries `FEATURE_GICV3` (vm.rs:833), so a VM's flat blocks get
  `device: true`. There are no access groups on the flat bus (`plan` returns none), so no follower escapes the guard.
- **The JIT's guard is never looser than the architecture.** Every `access()` caller's `len` is the transfer's total
  (pairs `2*len`; LD1-LD4 `n*len`; LDnR `n*eb`; Q 16), and the lowest power of two dividing it is always ≥ the
  element size, so the guard only sends extra cases to the helper, where the interpreter decides per element
  (`ldst_fp::multiple`/`single_structure` per element; a Q is one 16-byte element; a pair, per register).
- **DC ZVA:** `ZVA_BLOCK` (64) matches the JIT's hard-coded 64/!63. `host_aligned` is never called with len 64 for
  anything else (no LS64). The EL0 DZE trap comes before the memory check. The fault address is the block's
  aligned address (`AArch64.DataMemZero` reports the aligned vaddress).
- **Priorities within item 1's area besides findings 1 and 2.** SCTLR_EL1.A and the exclusives' or atomics' own
  alignment come before translation (`span`, `host_aligned`). Watchpoints come after a translation-derived Device
  alignment fault (`Watch::plain` translates first), as `AArch64.TranslateAddress` runs `CheckDebug` only if
  there is no fault.
- **`fp_enabled_or_reserved`:** every arm whose handler can find its own reserved fields uses it (scalar FP, moves,
  the `simd_int`/`simd_fp` handler arm). The other arms decide UNDEFINED before `fp_enabled` (FRINTTS, DotProd, RDM,
  FCMA, FHM, and the SIMD&FP loads/stores through `single_size`/`multiple`/`single_structure` then `base`). The FP16
  arm's handlers have no reserved forms for H. The clone runs the same handler with only CPACR changed, so it can't
  reach a state the real run couldn't. The JIT inlines no reserved word, so its `fp_guard` path ends in
  `jit_exec_*` and the interpreter.
- **`web/jit-host.ts` / `web/jit-compile-worker.ts`.** The timers re-arm from the oldest entry and tolerate an early
  fire (they re-arm for the remainder) and an empty map. `gone`'s wrap-aware maximum is used consistently in
  `install`'s -2 test. An out-of-order arrival pruned above a module not yet arrived only makes that table compile
  the module itself. Old-epoch modules a table never installs go at its next install (keys ≤ seq) or at the keep's
  end.
- **The serial terminal's hold.** `unfit()` clears the hold for a new run. A held size is superseded by the last one
  wanted. `follow(tell)` tells the current (unheld) size at once, and the held size after `SETTLE_MS` once taken.
  Replayed reports neither go to the guest nor start a hold.
