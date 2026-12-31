//! Talks to the kernel about addresses, routes and packet rules. An image may bring no tool for any of these.

use std::io::{Error, Result};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};

const NLM_F_CREATE: u16 = 0x400;
pub const NEW: u16 = libc::NLM_F_EXCL as u16 | NLM_F_CREATE;
pub const PUT: u16 = libc::NLM_F_REPLACE as u16 | NLM_F_CREATE;
pub const APPEND: u16 = libc::NLM_F_APPEND as u16 | NLM_F_CREATE;
const NESTED: u16 = 0x8000;

/// One attribute, padded as the kernel wants it.
pub fn attr(kind: u16, value: &[u8]) -> Vec<u8> {
    let mut a = ((4 + value.len()) as u16).to_ne_bytes().to_vec();
    a.extend(kind.to_ne_bytes());
    a.extend(value);
    a.resize(a.len().next_multiple_of(4), 0);
    a
}

pub fn text(kind: u16, value: &str) -> Vec<u8> {
    attr(kind, format!("{value}\0").as_bytes())
}

pub fn nest(kind: u16, attrs: &[Vec<u8>]) -> Vec<u8> {
    attr(kind | NESTED, &attrs.concat())
}

pub fn message(kind: u16, flags: u16, number: u32, body: &[u8]) -> Vec<u8> {
    let mut m = ((16 + body.len()) as u32).to_ne_bytes().to_vec();
    m.extend(kind.to_ne_bytes());
    m.extend((libc::NLM_F_REQUEST as u16 | flags).to_ne_bytes());
    m.extend(number.to_ne_bytes());
    m.extend([0; 4]);
    m.extend(body);
    m
}

pub struct Netlink(OwnedFd);

impl Netlink {
    pub fn open(protocol: i32) -> Result<Self> {
        // SAFETY: a fresh descriptor that nobody else owns.
        unsafe {
            let fd = libc::socket(libc::AF_NETLINK, libc::SOCK_RAW | libc::SOCK_CLOEXEC, protocol);
            if fd < 0 { Err(Error::last_os_error()) } else { Ok(Self(OwnedFd::from_raw_fd(fd))) }
        }
    }

    pub fn send(&self, bytes: &[u8]) -> Result<()> {
        // SAFETY: the buffer is live for the call.
        let n = unsafe { libc::send(self.0.as_raw_fd(), bytes.as_ptr().cast(), bytes.len(), 0) };
        if n < 0 { Err(Error::last_os_error()) } else { Ok(()) }
    }

    /// Reads one message: its kind and its body. An error is one of the kernel's.
    pub fn hear(&self) -> Result<(u16, Vec<u8>)> {
        let mut r = vec![0u8; 8192];
        // SAFETY: the kernel writes at most the length of the buffer.
        let n = unsafe { libc::recv(self.0.as_raw_fd(), r.as_mut_ptr().cast(), r.len(), 0) };
        if n < 20 {
            return Err(if n < 0 { Error::last_os_error() } else { Error::other("a short answer from the kernel") });
        }
        let word = |at: usize| u32::from_ne_bytes([r[at], r[at + 1], r[at + 2], r[at + 3]]);
        let (long, kind) = (word(0) as usize, u16::from_ne_bytes([r[4], r[5]]));
        if i32::from(kind) == libc::NLMSG_ERROR {
            return match -(word(16) as i32) {
                0 => Ok((kind, Vec::new())),
                e => Err(Error::from_raw_os_error(e)),
            };
        }
        Ok((kind, r[16..long.clamp(16, n as usize)].to_vec()))
    }

    /// Asks for one change, and waits until it was made.
    pub fn change(&self, kind: u16, flags: u16, body: &[u8]) -> Result<()> {
        self.send(&message(kind, flags | libc::NLM_F_ACK as u16, 1, body))?;
        self.hear().map(drop)
    }
}
