//! The secret that a gate and its mirror share. With it each proves to the other who it is, and each message that it came
//! from the other one, whole and in its turn. Nothing is hidden from somebody who listens.
//!
//! SHA-256 is as in FIPS 180-4, and the keyed hash, HMAC, as in RFC 2104.

use std::io::{Error, Read, Result};
use std::path::Path;

/// How long a secret is, and a proof.
pub const LONG: usize = 32;

pub type Proof = [u8; LONG];

const START: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

#[rustfmt::skip]
const ROUNDS: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn block(state: &mut [u32; 8], block: &[u8; 64]) {
    let mut w = [0; 64];
    for (w, b) in w.iter_mut().zip(block.as_chunks().0) {
        *w = u32::from_be_bytes(*b);
    }
    for i in 16..64 {
        let (a, b) = (w[i - 15], w[i - 2]);
        let (a, b) = (a.rotate_right(7) ^ a.rotate_right(18) ^ (a >> 3), b.rotate_right(17) ^ b.rotate_right(19) ^ (b >> 10));
        w[i] = w[i - 16].wrapping_add(a).wrapping_add(w[i - 7]).wrapping_add(b);
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for i in 0..64 {
        let s = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let t = h.wrapping_add(s).wrapping_add((e & f) ^ (!e & g)).wrapping_add(ROUNDS[i]).wrapping_add(w[i]);
        let s = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let u = s.wrapping_add((a & b) ^ (a & c) ^ (b & c));
        (h, g, f, e, d, c, b, a) = (g, f, e, d.wrapping_add(t), c, b, a, t.wrapping_add(u));
    }
    for (s, v) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
        *s = s.wrapping_add(v);
    }
}

/// A hash that is not finished: what was hashed, but for the last bytes that are no whole block yet.
#[derive(Clone)]
struct Hash {
    state: [u32; 8],
    rest: [u8; 64],
    long: u64,
}

impl Hash {
    fn new() -> Self {
        Self { state: START, rest: [0; 64], long: 0 }
    }

    fn add(&mut self, mut bytes: &[u8]) {
        let has = self.long as usize % 64;
        self.long += bytes.len() as u64;
        if has > 0 {
            let n = bytes.len().min(64 - has);
            self.rest[has..has + n].copy_from_slice(&bytes[..n]);
            if has + n < 64 {
                return;
            }
            block(&mut self.state, &self.rest);
            bytes = &bytes[n..];
        }
        let (whole, rest) = bytes.as_chunks();
        self.rest[..rest.len()].copy_from_slice(rest);
        whole.iter().for_each(|b| block(&mut self.state, b));
    }

    fn end(mut self) -> Proof {
        let bits = (self.long * 8).to_be_bytes();
        let zeroes = 63 - (self.long as usize + 8) % 64;
        self.add(&[0x80]);
        self.add(&[0; 64][..zeroes]);
        self.add(&bits);
        let mut out = [0; LONG];
        for (o, s) in out.as_chunks_mut().0.iter_mut().zip(self.state) {
            *o = s.to_be_bytes();
        }
        out
    }
}

/// A secret, as it goes before and behind what is hashed with it. It has no `Debug`, so that it is in no message.
#[derive(Clone)]
pub struct Key {
    inner: Hash,
    outer: Hash,
}

impl Key {
    pub fn new(secret: &[u8]) -> Self {
        let mut pad = [0; 64];
        if secret.len() > pad.len() {
            let mut h = Hash::new();
            h.add(secret);
            pad[..LONG].copy_from_slice(&h.end());
        } else {
            pad[..secret.len()].copy_from_slice(secret);
        }
        let [inner, outer] = [0x36, 0x5c].map(|with| {
            let mut h = Hash::new();
            h.add(&pad.map(|b| b ^ with));
            h
        });
        Self { inner, outer }
    }

    /// The file holds the secret and nothing else.
    pub fn read(path: &Path) -> Result<Self> {
        let secret = std::fs::read(path)?;
        if secret.len() != LONG {
            return Err(Error::other(format!("a key has {LONG} bytes, and this has {}", secret.len())));
        }
        Ok(Self::new(&secret))
    }

    /// What only somebody who has the secret can say of these parts, one behind the other.
    pub fn prove(&self, parts: &[&[u8]]) -> Proof {
        let (mut inner, mut outer) = (self.inner.clone(), self.outer.clone());
        parts.iter().for_each(|p| inner.add(p));
        outer.add(&inner.end());
        outer.end()
    }
}

/// Takes as long wherever they differ. Else somebody could guess a proof byte by byte.
pub fn is_same(one: &Proof, other: &[u8]) -> bool {
    one.len() == other.len() && std::hint::black_box(one.iter().zip(other).fold(0, |all, (a, b)| all | (a ^ b))) == 0
}

/// Bytes that nobody can guess.
pub fn random<const N: usize>() -> Result<[u8; N]> {
    let mut b = [0; N];
    // SAFETY: the buffer is live and `N` is its length. So few bytes come at once, or not at all.
    match unsafe { libc::getrandom(b.as_mut_ptr().cast(), N, 0) } {
        n if n == N as isize => Ok(b),
        // Only a kernel that was just started has to wait for them, and a signal can end that.
        _ => std::fs::File::open("/dev/random")?.read_exact(&mut b).map(|()| b),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn hash(parts: &[&[u8]]) -> String {
        let mut h = Hash::new();
        parts.iter().for_each(|p| h.add(p));
        hex(&h.end())
    }

    #[test]
    fn hashes_as_the_standard_says() {
        assert_eq!(hash(&[b"abc"]), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(hash(&[]), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        let two = b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
        assert_eq!(hash(&[two]), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
        let four = b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";
        assert_eq!(hash(&[four]), "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1");
        assert_eq!(hash(&[&[b'a'; 1_000_000]]), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    }

    #[test]
    fn hashes_the_same_in_whatever_pieces_it_comes() {
        let all: Vec<u8> = (0..300).map(|i| i as u8).collect();
        for long in 0..all.len() {
            let whole = hash(&[&all[..long]]);
            for step in [1, 7, 63, 64, 65] {
                assert_eq!(hash(&all[..long].chunks(step).collect::<Vec<_>>()), whole, "{long} in pieces of {step}");
            }
        }
    }

    /// The cases of RFC 4231. The fifth is of a proof that is cut short, which nobody does here.
    #[test]
    fn proves_as_the_standard_says() {
        let count: Vec<u8> = (1..=25).collect();
        let cases: [(&[u8], &[u8], &str); 6] = [
            (&[0x0b; 20], b"Hi There", "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"),
            (b"Jefe", b"what do ya want for nothing?", "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"),
            (&[0xaa; 20], &[0xdd; 50], "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"),
            (&count, &[0xcd; 50], "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b"),
            (
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First",
                "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
            ),
            (
                &[0xaa; 131],
                b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.",
                "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2",
            ),
        ];
        for (secret, says, proof) in cases {
            let key = Key::new(secret);
            assert_eq!(hex(&key.prove(&[says])), proof);
            assert_eq!(hex(&key.prove(&[&says[..3], &says[3..]])), proof);
        }
    }

    #[test]
    fn tells_proofs_apart() {
        let one: Proof = random().unwrap();
        assert!(is_same(&one, &one) && !is_same(&one, &one[..31]) && !is_same(&one, &[]));
        for at in 0..LONG {
            let mut other = one;
            other[at] ^= 0x10;
            assert!(!is_same(&one, &other), "they differ at {at}");
        }
        assert_ne!(one, random::<LONG>().unwrap());
    }

    #[test]
    fn a_key_is_as_long_as_it_has_to_be() {
        let at = std::env::temp_dir().join(format!("twincut-key-{}", std::process::id()));
        for (long, good) in [(0, false), (31, false), (32, true), (33, false)] {
            std::fs::write(&at, vec![7; long]).unwrap();
            assert_eq!(Key::read(&at).is_ok(), good, "{long} bytes");
        }
        std::fs::remove_file(&at).unwrap();
        assert!(Key::read(&at).is_err());
    }

    /// `cargo test --release speed_of_proofs -- --ignored --nocapture`
    #[test]
    #[ignore = "only says how fast it is"]
    fn speed_of_proofs() {
        for long in [100, 1_000, 65_536] {
            let (key, piece, began) = (Key::new(b"any"), vec![7; long], std::time::Instant::now());
            let mut n = 0;
            while began.elapsed().as_millis() < 500 {
                for _ in 0..50 {
                    std::hint::black_box(key.prove(&[std::hint::black_box(&piece)]));
                }
                n += 50 * long;
            }
            println!("{:.0} MB/s in pieces of {long} bytes", n as f64 / began.elapsed().as_secs_f64() / 1e6);
        }
    }
}
