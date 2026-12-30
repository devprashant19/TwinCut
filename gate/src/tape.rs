//! One direction of one connection: the bytes still needed, by their offset since it was opened.

use std::collections::VecDeque;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Tape {
    base: u64,
    data: VecDeque<u8>,
}

impl Tape {
    pub fn starting_at(base: u64) -> Self {
        Self { base, data: VecDeque::new() }
    }

    /// The offset of the first byte that is still held.
    pub fn base(&self) -> u64 {
        self.base
    }

    /// The offset after the last byte.
    pub fn end(&self) -> u64 {
        self.base + self.data.len() as u64
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.data.extend(bytes);
    }

    /// Bytes `from..to`. Asking for bytes that were trimmed is a bug in the caller.
    pub fn copy(&self, from: u64, to: u64) -> Vec<u8> {
        assert!(from >= self.base && from <= to && to <= self.end(), "{from}..{to} is not on the tape");
        self.data.range((from - self.base) as usize..(to - self.base) as usize).copied().collect()
    }

    /// The offset of the first byte of `bytes` that differs from what the tape holds at `at`.
    pub fn first_difference(&self, at: u64, bytes: &[u8]) -> Option<u64> {
        assert!(at >= self.base, "{at} is not on the tape");
        let held = self.data.range((at - self.base) as usize..);
        held.zip(bytes).position(|(a, b)| a != b).map(|i| at + i as u64)
    }

    /// Forgets everything from `offset` on.
    pub fn cut(&mut self, offset: u64) {
        self.data.truncate(offset.saturating_sub(self.base) as usize);
    }

    /// Forgets everything before `offset`.
    pub fn trim(&mut self, offset: u64) {
        let n = offset.clamp(self.base, self.end()) - self.base;
        self.data.drain(..n as usize);
        self.base += n;
        if self.data.capacity() > 4 * self.data.len() + (1 << 16) {
            self.data.shrink_to(2 * self.data.len());
        }
    }
}
