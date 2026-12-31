//! Lets a copy of a machine run beside that machine, under another address, without a program in it noticing.
//!
//! The copy's connections have the machine's address in them, and that cannot be changed. The network under it lets it
//! speak only as itself. So the copy keeps the machine's address, on its loopback, and its kernel puts the one in the
//! place of the other on every packet, right behind the network card. Until this is done the copy has no way to say a
//! word on any of these connections: its system took the address away when it gave it the new one.
//!
//! It can reach the gate and nothing else, so that nothing it does counts twice. This runs inside the copy, once.

use crate::netlink::{APPEND, NEW, Netlink, PUT, attr, message, nest, text};
use std::ffi::{CStr, CString};
use std::io::{Error, Result};
use std::net::Ipv4Addr;

const TABLE: &str = "twincut";
/// RTNH_F_ONLINK: the gateway is there although no route says so.
const ON_LINK: u32 = 4;

pub struct Mask {
    /// The address of the machine that it is a copy of.
    pub face: Ipv4Addr,
    /// Its own one.
    pub own: Ipv4Addr,
    pub gate: Ipv4Addr,
    /// Whether it may reach others than the gate: it is the machine now.
    pub open: bool,
}

impl Mask {
    pub fn put_on(&self) -> Result<()> {
        let (name, index) = card(self.own)?;
        // Nobody asks here for the other address, and nobody is asked in its name.
        for (what, value) in [("arp_ignore", "1"), ("arp_announce", "2")] {
            std::fs::write(format!("/proc/sys/net/ipv4/conf/{name}/{what}"), value)?;
        }
        // The rules come first. With the address but without them, the copy would speak in the machine's name.
        self.rules().map_err(|e| Error::other(format!("the packet rules: {e}")))?;
        let route = Netlink::open(libc::NETLINK_ROUTE)?;
        let loopback = index_of(c"lo")?;
        // struct ifaddrmsg: family, prefix, flags, scope, index.
        let mut address = vec![libc::AF_INET as u8, 32, 0, libc::RT_SCOPE_HOST];
        address.extend(loopback.to_ne_bytes());
        address.extend([attr(libc::IFA_LOCAL, &self.face.octets()), attr(libc::IFA_ADDRESS, &self.face.octets())].concat());
        route.change(libc::RTM_NEWADDR, PUT, &address).map_err(|e| Error::other(format!("the address: {e}")))?;
        self.way(&route, index).map_err(|e| Error::other(format!("the way to the gate: {e}")))
    }

    /// Calls that the copy makes from now on have the machine's address as well.
    fn way(&self, route: &Netlink, index: u32) -> Result<()> {
        // struct rtmsg: family, lengths of destination and source, service, table, protocol, scope, type, flags.
        let head = |scope: u8, flags: u32| {
            let table = libc::RT_TABLE_MAIN;
            let mut m = vec![libc::AF_INET as u8, 32, 0, 0, table, libc::RTPROT_STATIC, scope, libc::RTN_UNICAST];
            m.extend(flags.to_ne_bytes());
            m
        };
        let to = attr(libc::RTA_DST, &self.gate.octets());
        route.send(&message(libc::RTM_GETROUTE, 0, 1, &[head(0, 0), to.clone()].concat()))?;
        let (_, found) = route.hear()?;
        let mut by = None;
        let mut rest = found.get(12..).unwrap_or_default();
        while let [a, b, c, d, ..] = *rest {
            let (long, kind) = (u16::from_ne_bytes([a, b]) as usize, u16::from_ne_bytes([c, d]));
            if long < 4 || long > rest.len() {
                break;
            }
            if kind == libc::RTA_GATEWAY {
                by = Some(rest[4..long].to_vec());
            }
            rest = &rest[long.next_multiple_of(4).min(rest.len())..];
        }
        let mut m = match by {
            Some(by) => [head(libc::RT_SCOPE_UNIVERSE, ON_LINK), attr(libc::RTA_GATEWAY, &by)].concat(),
            None => head(libc::RT_SCOPE_LINK, 0),
        };
        m.extend([to, attr(libc::RTA_OIF, &index.to_ne_bytes()), attr(libc::RTA_PREFSRC, &self.face.octets())].concat());
        route.change(libc::RTM_NEWROUTE, PUT, &m)
    }

    /// Three rules, in place of those that were there: a point of a masked copy brings them along.
    fn rules(&self) -> Result<()> {
        const NEW_TABLE: u16 = 0;
        const DROP_TABLE: u16 = 2;
        const NEW_CHAIN: u16 = 3;
        const NEW_RULE: u16 = 6;
        const PREROUTING: u32 = 0;
        const POSTROUTING: u32 = 4;
        const SOURCE: u32 = 12;
        const DESTINATION: u32 = 16;
        let mut batch = Vec::new();
        let mut number = 0;
        let mut put = |kind: u16, flags: u16, body: Vec<Vec<u8>>| {
            number += 1;
            let subsystem = (libc::NFNL_SUBSYS_NFTABLES as u16) << 8;
            batch.extend(message(
                subsystem | kind,
                flags | libc::NLM_F_ACK as u16,
                number,
                &[head(libc::AF_INET as u8, 0), body.concat()].concat(),
            ));
        };
        let table = || text(1, TABLE);
        // So that it can be removed whether it is there or not.
        put(NEW_TABLE, NEW & !(libc::NLM_F_EXCL as u16), vec![table()]);
        put(DROP_TABLE, 0, vec![table()]);
        put(NEW_TABLE, NEW, vec![table()]);
        for (name, hook, priority) in [("in", PREROUTING, -300i32), ("out", POSTROUTING, 300)] {
            let hook = nest(4, &[attr(1, &hook.to_be_bytes()), attr(2, &priority.to_be_bytes())]);
            put(NEW_CHAIN, NEW, vec![table(), text(3, name), hook, text(7, "filter")]);
        }
        let mut rule = |chain: &str, steps: &[Vec<u8>]| put(NEW_RULE, APPEND, vec![table(), text(2, chain), nest(4, steps)]);
        let swap = |at: u32, was: Ipv4Addr, now: Ipv4Addr| [vec![load(at), equals(true, &was.octets())], write(at, now)].concat();
        let outside = || vec![leaves_by(), equals(false, &1u32.to_ne_bytes())];
        rule("in", &swap(DESTINATION, self.own, self.face));
        if !self.open {
            rule("out", &[outside(), vec![load(DESTINATION), equals(false, &self.gate.octets()), drop_it()]].concat());
        }
        rule("out", &[outside(), swap(SOURCE, self.face, self.own)].concat());
        let sum = number;
        let edge = |kind: i32| message(kind as u16, 0, 0, &head(libc::AF_UNSPEC as u8, libc::NFNL_SUBSYS_NFTABLES as u16));
        let filter = Netlink::open(libc::NETLINK_NETFILTER)?;
        filter.send(&[edge(libc::NFNL_MSG_BATCH_BEGIN), batch, edge(libc::NFNL_MSG_BATCH_END)].concat())?;
        // All of it is done or nothing, and the first complaint says why.
        (0..sum).try_for_each(|_| filter.hear().map(drop))
    }
}

/// struct nfgenmsg: family, version, subsystem.
fn head(family: u8, subsystem: u16) -> Vec<u8> {
    [&[family, 0][..], &subsystem.to_be_bytes()].concat()
}

// --- The steps of a rule ---

fn step(name: &str, attrs: &[Vec<u8>]) -> Vec<u8> {
    nest(1, &[text(1, name), nest(2, attrs)])
}

fn number(kind: u16, value: u32) -> Vec<u8> {
    attr(kind, &value.to_be_bytes())
}

const REGISTER: u32 = 1;
const NETWORK_HEADER: u32 = 1;

/// Loads one address of the packet.
fn load(at: u32) -> Vec<u8> {
    step("payload", &[number(1, REGISTER), number(2, NETWORK_HEADER), number(3, at), number(4, 4)])
}

/// Goes on only if what was loaded is this, or is not.
fn equals(this: bool, value: &[u8]) -> Vec<u8> {
    step("cmp", &[number(1, REGISTER), number(2, u32::from(!this)), nest(3, &[attr(1, value)])])
}

/// Puts another address there, and mends both checksums that it is in.
fn write(at: u32, address: Ipv4Addr) -> Vec<Vec<u8>> {
    const INTERNET: u32 = 1;
    const SUM_AT: u32 = 10;
    const AND_THE_ONE_ABOVE: u32 = 1;
    let value = step("immediate", &[number(1, REGISTER), nest(2, &[attr(1, &address.octets())])]);
    let place = [number(5, REGISTER), number(2, NETWORK_HEADER), number(3, at), number(4, 4)];
    let sums = [number(6, INTERNET), number(7, SUM_AT), number(8, AND_THE_ONE_ABOVE)];
    vec![value, step("payload", &[place.concat(), sums.concat()])]
}

fn leaves_by() -> Vec<u8> {
    const INDEX_OUT: u32 = 5;
    step("meta", &[number(2, INDEX_OUT), number(1, REGISTER)])
}

fn drop_it() -> Vec<u8> {
    step("immediate", &[number(1, 0), nest(2, &[nest(2, &[number(1, 0)])])])
}

// --- The network card ---

fn index_of(name: &CStr) -> Result<u32> {
    // SAFETY: the name ends with a zero.
    match unsafe { libc::if_nametoindex(name.as_ptr()) } {
        0 => Err(Error::last_os_error()),
        i => Ok(i),
    }
}

/// The card with this address.
fn card(own: Ipv4Addr) -> Result<(String, u32)> {
    // SAFETY: the list is walked while it is there, and an address is read as what its family says it is.
    let name: Option<CString> = unsafe {
        let mut list = std::ptr::null_mut();
        crate::sys::check(libc::getifaddrs(&mut list))?;
        let mut at: *const libc::ifaddrs = list;
        let mut found = None;
        while let Some(i) = at.as_ref() {
            if i.ifa_addr.as_ref().is_some_and(|a| i32::from(a.sa_family) == libc::AF_INET) {
                let a: libc::sockaddr_in = std::ptr::read_unaligned(i.ifa_addr.cast());
                if a.sin_addr.s_addr.to_ne_bytes() == own.octets() {
                    found = Some(CStr::from_ptr(i.ifa_name).to_owned());
                }
            }
            at = i.ifa_next;
        }
        libc::freeifaddrs(list);
        found
    };
    let name = name.ok_or(Error::other(format!("no network card has the address {own}")))?;
    Ok((name.to_string_lossy().into_owned(), index_of(&name)?))
}
