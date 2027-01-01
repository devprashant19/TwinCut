//! The gate stands between a machine and everyone it talks to. It writes down every byte that
//! crosses, so that an old point of the machine can be brought up to date and joined to the
//! connections that are still open.
//!
//! [`core`] decides and never touches a socket. [`io`] owns the sockets and decides nothing.

pub mod acks;
pub mod control;
pub mod core;
pub mod hold;
pub mod io;
pub mod journal;
pub mod key;
pub mod mask;
pub mod met;
pub mod mirror;
mod netlink;
pub mod past;
pub mod pulse;
mod standing;
pub mod sys;
pub mod tape;
pub mod tun;
