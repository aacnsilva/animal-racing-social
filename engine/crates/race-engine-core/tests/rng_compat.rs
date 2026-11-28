use rand_core::{Rng, SeedableRng};

fn compare<A: Rng, B: Rng>(mut left: A, mut right: B) {
    for step in 0..20_000u32 {
        if step % 7 == 3 {
            assert_eq!(left.next_u32(), right.next_u32(), "u32 at {step}");
        } else {
            assert_eq!(left.next_u64(), right.next_u64(), "u64 at {step}");
        }
    }
}

#[test]
fn simd_chacha_matches_reference_streams() {
    for seed_byte in [0u8, 1, 0x5a, 0xff] {
        let mut seed = [seed_byte; 32];
        seed[0] ^= 0x13;
        for stream in [0u64, 1, 2, 9, 11, u64::from(u32::MAX) + 3] {
            let mut reference = rand_chacha::ChaCha8Rng::from_seed(seed);
            reference.set_stream(stream);
            let mut fast = chacha20::ChaCha8Rng::from_seed(seed);
            fast.set_stream(stream);
            compare(reference, fast);
            let mut reference = rand_chacha::ChaCha20Rng::from_seed(seed);
            reference.set_stream(stream);
            let mut fast = chacha20::ChaCha20Rng::from_seed(seed);
            fast.set_stream(stream);
            compare(reference, fast);
        }
    }
}
