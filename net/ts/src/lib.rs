//! waarm64's tailnet client (docs/networking/tailnet.md): the protocol state
//! of a node, sans I/O, for a browser worker that does the I/O. Built for
//! `wasm32-wasip1` so std's clocks and randomness work through a few WASI
//! imports the worker provides (`web/ts-wasi.ts`); natively for the tests.

pub mod cbor;
pub mod client;
pub mod control;
pub mod derp;
pub mod dns;
pub mod dns_tcp;
pub mod h2pipe;
pub mod ip;
pub mod nat46;
pub mod netmap;
pub mod noise;
pub mod nostr;
pub mod room;
pub mod store;
pub mod tailcat;
pub mod tailnet;

#[cfg(target_arch = "wasm32")]
mod wasm;

/// Random bytes: nonces, keys and draws. In the tests, a stream seeded from the test's name (its thread's): a test
/// draws the same bytes whatever runs beside it, so a failure reproduces alone (before, a test met a rare draw under
/// one run in a few dozen and passed when run again). Every draw a room's run makes comes from it (its nodes' names
/// clients' keys, Nostr authors, nonces, DERP's, the names servers' jitter): a draw left on the system's randomness
/// made one test's run differ from the next, alone (FIX loop 2: `twenty_servers_converge` took 40, 50 or 80 s by its
/// names clients' keys). WireGuard's are the exception (`ts_tunnel`'s handshake ephemerals and session ids, from
/// `rand`; review/names finding 9): they change no control flow, only a handshake's bytes. `WAARM64_TS_SEED` (any
/// text, added to the name) draws another stream: a sweep of it finds the draws a test's bounds can't take.
#[cfg(not(test))]
pub(crate) fn fill(b: &mut [u8]) -> Result<(), getrandom::Error> {
    getrandom::fill(b)
}

#[cfg(test)]
pub(crate) fn fill(b: &mut [u8]) -> Result<(), getrandom::Error> {
    use std::cell::Cell;
    thread_local! {
        static STATE: Cell<u64> = Cell::new({
            // FNV-1a of the thread's name (libtest names a test's thread after the test).
            let name = std::thread::current().name().unwrap_or("").to_owned()
                + &std::env::var("WAARM64_TS_SEED").unwrap_or_default();
            name.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3)) | 1
        });
    }
    STATE.with(|s| {
        for chunk in b.chunks_mut(8) {
            // splitmix64
            let x = s.get().wrapping_add(0x9e37_79b9_7f4a_7c15);
            s.set(x);
            let mut z = x;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^= z >> 31;
            chunk.copy_from_slice(&z.to_le_bytes()[..chunk.len()]);
        }
    });
    Ok(())
}

/// `N` random bytes ([`fill`]); none drawn (the system has no randomness) leaves zeros.
pub(crate) fn random<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    let _ = fill(&mut b);
    b
}
