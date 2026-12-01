// Device memory's alignment: with the MMU off every data access is to
// Device-nGnRnE memory, so a load or store not aligned to its size takes an
// alignment fault, and DC ZVA (for Normal memory only) takes one at any
// alignment; with the MMU on, the same for RAM mapped Device. The fault
// priority: past the PA size with the MMU off, the address size fault comes
// first; with it on, the alignment fault comes ahead of a permission fault.
// Each case runs in a loop: FEW rounds, or HOT ones for one case of each kind.
// The plain JIT's batches compile few of them in so short a test, so its
// JIT-stress run, which compiles every block on sight, is in scripts/ci.sh too.
// qemu-cpu: max
// compiled
#include "lib.h"

#define RAM 0x40000000UL
#define ALIAS 0x80000000UL // RAM again, mapped Device-nGnRnE
#define RO 0xc0000000UL // and again, Device-nGnRnE and read-only
#define HIGH (1UL << 52) // past the PA size (ours: 40 bits; the M4's; TCG max's 52)
#define FEW 4
#define HOT 1500

static u64 l1[512] __attribute__((aligned(4096)));
static volatile u64 buf[16] __attribute__((aligned(64)));

static volatile u64 n_exc, last_esr, last_far;

void on_exception(struct frame *f, u64 vec) {
  (void)vec;
  n_exc++;
  last_esr = f->esr;
  last_far = f->far;
  f->elr += 4;
}

// `body` (an asm statement on x1, set to `addr`) takes no exception, `n` times.
#define quiet(n, body, addr, code)                                                 \
  for (int k_ = 0; k_ < (n); k_++) {                                            \
    u64 n0 = n_exc;                                                                \
    __asm__ volatile("mov x1, %0\n" body : : "r"(addr) : "x0", "x1", "x2", "memory"); \
    check(n_exc == n0, code);                                                      \
  }

// `body` takes one alignment fault, with this ESR, at `addr` (FAR), `n` times.
#define faults(n, body, addr, esr, code)                                           \
  for (int k_ = 0; k_ < (n); k_++) {                                            \
    u64 n0 = n_exc;                                                                \
    __asm__ volatile("mov x1, %0\n" body : : "r"(addr) : "x0", "x1", "x2", "memory"); \
    check(n_exc == n0 + 1 && last_esr == (esr) && last_far == (addr), code);       \
  }

// DC ZVA's fault: FAR is an address in the block (the M4 gives the
// register's), so only the ESR is checked.
#define zva_faults(n, addr, esr, code)                                             \
  for (int k_ = 0; k_ < (n); k_++) {                                            \
    u64 n0 = n_exc;                                                                \
    __asm__ volatile("dc zva, %0" : : "r"(addr) : "memory");                       \
    check(n_exc == n0 + 1 && last_esr == (esr), code);                             \
  }

#define ALIGN_READ 0x96000021UL
#define ALIGN_WRITE 0x96000061UL
#define SIZE_READ 0x96000000UL // an address size fault, level 0
#define SIZE_WRITE 0x96000040UL
#define PERM_WRITE 0x9600004dUL // a permission fault, level 1

static void fill(void) {
  for (int k = 0; k < 16; k++) buf[k] = 0x0101010101010101UL * (k + 1);
}

static int intact(void) {
  for (int k = 0; k < 16; k++)
    if (buf[k] != 0x0101010101010101UL * (k + 1)) return 0;
  return 1;
}

int main(void) {
  u64 b = (u64)buf;
  fill();

  // The MMU off: loads and stores aligned to their size, and bytes, are quiet.
  quiet(FEW, "ldrb w0, [x1]", b + 1, 1);
  quiet(FEW, "ldrh w0, [x1]", b + 2, 2);
  quiet(FEW, "ldr w0, [x1]", b + 4, 3);
  quiet(FEW, "ldr x0, [x1]", b + 8, 4);
  quiet(FEW, "ldp w0, w2, [x1]", b + 4, 5);
  quiet(HOT, "ldp x0, x2, [x1]", b + 8, 6);
  quiet(FEW, "ldr x0, [x1]; str x0, [x1]", b + 8, 7);
  // Not aligned to their size: an alignment fault, and nothing stored.
  faults(FEW, "ldrh w0, [x1]", b + 1, ALIGN_READ, 10);
  faults(FEW, "ldr w0, [x1]", b + 2, ALIGN_READ, 11);
  faults(HOT, "ldr x0, [x1]", b + 4, ALIGN_READ, 12);
  faults(FEW, "ldur x0, [x1]", b + 3, ALIGN_READ, 13);
  faults(HOT, "ldp x0, x2, [x1]", b + 4, ALIGN_READ, 14);
  faults(FEW, "ldp w0, w2, [x1]", b + 2, ALIGN_READ, 15);
  faults(HOT, "str x0, [x1]", b + 4, ALIGN_WRITE, 16);
  faults(FEW, "strh w0, [x1]", b + 3, ALIGN_WRITE, 17);
  faults(FEW, "stp x0, x2, [x1]", b + 12, ALIGN_WRITE, 18);
  faults(FEW, "ldrsw x0, [x1]", b + 6, ALIGN_READ, 19);
  check(intact(), 20);
  // A device register, not aligned: the fault comes first (the PL011's FR at +0x18).
  faults(FEW, "ldr w0, [x1]", UART + 0x1a, ALIGN_READ, 21);
  // SIMD&FP: a Q register at 8 bytes, and D at 4.
  quiet(FEW, ".inst 0x3dc00020", b + 16, 22); // ldr q0, [x1]
  faults(FEW, ".inst 0xfd400020", b + 4, ALIGN_READ, 23); // ldr d0, [x1]
  faults(FEW, ".inst 0xfd000020", b + 4, ALIGN_WRITE, 24); // str d0, [x1]
  faults(HOT, ".inst 0x3dc00020", b + 8, ALIGN_READ, 25); // ldr q0, [x1]
  check(intact(), 26);
#if !defined(ORACLE) || defined(HVF)
  // DC ZVA (QEMU's TCG zeroes the block).
  zva_faults(HOT, b, ALIGN_WRITE, 30);
  zva_faults(FEW, b + 0x48, ALIGN_WRITE, 31);
  check(intact(), 32);
#endif
  // Past the PA size: the address size fault, ahead of the alignment fault.
#if !defined(ORACLE) || defined(HVF)
  faults(HOT, "ldr x0, [x1]", HIGH + 4, SIZE_READ, 27); // QEMU's TCG: alignment
  faults(FEW, "str w0, [x1]", HIGH + 2, SIZE_WRITE, 28);
  faults(FEW, ".inst 0x3dc00020", HIGH + 8, SIZE_READ, 29); // ldr q0, [x1]
#endif
  zva_faults(FEW, HIGH, SIZE_WRITE, 33);

  // The MMU on: RAM Normal, and again at ALIAS as Device-nGnRnE and at RO as
  // Device-nGnRnE read-only; the first GiB (the devices) Device-nGnRnE;
  // identity, EL1 RW.
  l1[0] = 1UL | 1UL << 2 | 1UL << 10 | 3UL << 53;
  l1[1] = RAM | 1UL | 3UL << 8 | 1UL << 10;
  l1[2] = RAM | 1UL | 1UL << 2 | 1UL << 10 | 3UL << 53;
  l1[3] = RAM | 1UL | 1UL << 2 | 1UL << 7 | 1UL << 10 | 3UL << 53;
  set_sysreg(mair_el1, 0xffUL);
  set_sysreg(ttbr0_el1, (u64)l1);
  set_sysreg(tcr_el1, 25UL | 1UL << 8 | 1UL << 10 | 3UL << 12 | 1UL << 23 | 2UL << 32);
  __asm__ volatile("tlbi vmalle1; dsb ish; isb");
  set_sysreg(sctlr_el1, sysreg(SCTLR_EL1) | 1 | 1 << 2 | 1 << 12);
  u64 a = b - RAM + ALIAS;
  // Normal memory: anything goes.
  quiet(FEW, "ldr x0, [x1]", b + 4, 40);
  quiet(FEW, "ldp x0, x2, [x1]", b + 4, 41);
  // The alias: as with the MMU off.
  quiet(FEW, "ldr x0, [x1]", a + 8, 42);
  faults(FEW, "ldr x0, [x1]", a + 4, ALIGN_READ, 43);
  faults(FEW, "str w0, [x1]", a + 2, ALIGN_WRITE, 44);
  quiet(FEW, "ldp x0, x2, [x1]", a + 8, 49);
  quiet(FEW, ".inst 0x3dc00020", a + 16, 50); // ldr q0, [x1]
  faults(FEW, ".inst 0x3dc00020", a + 8, ALIGN_READ, 51);
  faults(FEW, ".inst 0x3d800020", a + 8, ALIGN_WRITE, 52); // str q0, [x1]
#if !defined(ORACLE) || defined(HVF)
  zva_faults(HOT, a, ALIGN_WRITE, 45); // QEMU's TCG reports an external abort
#endif
  check(intact(), 46);
  // Read-only: an aligned store takes the permission fault, a misaligned one
  // the alignment fault first (a Q register's at its address, not its high
  // half's), and DC ZVA too.
  u64 r = b - RAM + RO;
  quiet(FEW, "ldr x0, [x1]", r + 8, 53);
  faults(FEW, "str x0, [x1]", r + 8, PERM_WRITE, 54);
  faults(HOT, "str w0, [x1]", r + 2, ALIGN_WRITE, 55);
  faults(FEW, "stp x0, x2, [x1]", r + 4, ALIGN_WRITE, 56);
  faults(FEW, ".inst 0x3d800020", r + 8, ALIGN_WRITE, 57); // str q0, [x1]
#if !defined(ORACLE) || defined(HVF)
  zva_faults(FEW, r, ALIGN_WRITE, 58); // QEMU's TCG: permission
#endif
  check(intact(), 59);
  // DC ZVA on Normal memory zeroes the block.
  quiet(HOT, "dc zva, x1", b + 0x40, 47);
  for (int k = 0; k < 16; k++)
    check(buf[k] == (k < 8 ? 0x0101010101010101UL * (k + 1) : 0), 48);
  return 0;
}
