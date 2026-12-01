// Reserved SIMD&FP encodings are UNDEFINED ahead of the FP access trap: with
// CPACR_EL1.FPEN trapping EL1 they take the Unknown reason (EC 0), not the
// FP trap (EC 7). Each case runs in a loop; its JIT-stress run, which
// compiles every block on sight, is in scripts/ci.sh too.
// qemu-cpu: max
// compiled
#include "lib.h"

#define ROUNDS 16
#define EC_UNKNOWN 0x00
#define EC_FP 0x07

static volatile u64 n_exc, last_esr;

void on_exception(struct frame *f, u64 vec) {
  (void)vec;
  n_exc++;
  last_esr = f->esr;
  f->elr += 4;
}

// The word takes one exception, of class `ec`.
#define takes(word, ec, code)                                  \
  for (int k_ = 0; k_ < ROUNDS; k_++) {                        \
    u64 n0 = n_exc;                                            \
    __asm__ volatile(".inst " #word ::: "x0", "memory");       \
    check(n_exc == n0 + 1 && last_esr >> 26 == (ec), code);    \
  }

// Each reserved word: UNDEFINED with FP enabled, and still with it trapped.
#define reserved(word, code)                                   \
  do {                                                         \
    set_sysreg(cpacr_el1, 3UL << 20);                          \
    takes(word, EC_UNKNOWN, code);                             \
    set_sysreg(cpacr_el1, 0UL);                                \
    takes(word, EC_UNKNOWN, code + 1);                         \
  } while (0)

int main(void) {
  // Allocated words trap with FPEN 0 (fadd s0, s0, s0; an AdvSIMD add).
  set_sysreg(cpacr_el1, 0UL);
  takes(0x1e202800, EC_FP, 1);
  takes(0x4ee08400, EC_FP, 2); // add v0.2d, v0.2d, v0.2d (inline in the JIT)
  reserved(0x0ee08400, 10); // add v0.1d (three same, Q = 0 with size 3)
  reserved(0x5ea08400, 12); // add s0, s0, s0 (scalar three same, size 2)
  reserved(0x0ee00000, 14); // saddl with size 3 (three different)
  reserved(0x0eb1b800, 16); // addv s0, v0.2s (across lanes, Q = 0 with size 2)
  reserved(0x0f400400, 18); // sshr v0.1d (shift by immediate, Q = 0 with immh 1xxx)
  reserved(0x4fc08000, 20); // mul by element with size 3
  reserved(0x4fe01000, 22); // fmla v0.2d, v0.2d, v0.d[?] with L = 1 (by element)
  reserved(0x4e000400, 24); // dup v0, v0.?[?] with imm5 0 (copy)
  reserved(0x0e003c00, 26); // umov w0, v0.?[?] with imm5 0
  reserved(0x1ea02800, 28); // fadd with ftype 2 (scalar FP)
  reserved(0x1e224000, 30); // fcvt s0, s0 (scalar FP, the same type)
  reserved(0x1e660000, 32); // fmov w0, d0 (FP and general register)
  reserved(0x7dc00000, 34); // ldr with size 1 and opc 3 (SIMD&FP load)
  set_sysreg(cpacr_el1, 3UL << 20);
  return 0;
}
