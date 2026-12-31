//! Lets a copy of a machine run beside that machine, under another address, without a program in it noticing.
//!
//! The copy's connections have the machine's address in them, and that cannot be changed. The network under it lets it
//! speak only as itself. So the copy keeps the machine's address, on its loopback, and its kernel puts the one in the
//! place of the other on every packet, right behind the network card. Until this is done the copy has no way to say a
//! word on any of these connections: its system took the address away when it gave it the new one.
//!
//! It can reach the gate and nothing else, so that nothing it does counts twice. This runs inside the copy, once.
//!
//! A copy that is only to be looked at is [sealed](Seal) instead: it keeps the machine's address and the gate's too, so
//! that all it ever talked to is within itself.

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
        settle(&route, self.face)?;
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

    fn rules(&self) -> Result<()> {
        let swap = |at: u32, was: Ipv4Addr, now: Ipv4Addr| [vec![load(at), equals(true, &was.octets())], write(at, now)].concat();
        let mut rules = vec![(IN, swap(DESTINATION, self.own, self.face))];
        if !self.open {
            rules.push((OUT, [outside(), vec![load(DESTINATION), equals(false, &self.gate.octets()), drop_it()]].concat()));
        }
        rules.push((OUT, [outside(), swap(SOURCE, self.face, self.own)].concat()));
        lay_down(&rules)
    }
}

/// Cuts a copy off from the network. Whoever wants to look at it can still connect to it, but it calls nobody.
pub struct Seal {
    /// The address of the machine that it is a copy of.
    pub face: Ipv4Addr,
    /// The gate's, which its connections lead to.
    pub gate: Ipv4Addr,
}

impl Seal {
    pub fn put_on(&self) -> Result<()> {
        for (what, value) in [("arp_ignore", "1"), ("arp_announce", "2")] {
            std::fs::write(format!("/proc/sys/net/ipv4/conf/all/{what}"), value)?;
        }
        // The rules come first here too, and the machine's address last: without that one, no connection can speak yet.
        self.rules().map_err(|e| Error::other(format!("the packet rules: {e}")))?;
        let route = Netlink::open(libc::NETLINK_ROUTE)?;
        settle(&route, self.gate)?;
        settle(&route, self.face)?;
        // Its calls to services come from the machine's address, as they did.
        let mut m = vec![libc::AF_INET as u8, 32, 0, 0, libc::RT_TABLE_LOCAL, libc::RTPROT_KERNEL, libc::RT_SCOPE_HOST, libc::RTN_LOCAL];
        m.extend(0u32.to_ne_bytes());
        let by = index_of(c"lo")?.to_ne_bytes();
        m.extend(
            [attr(libc::RTA_DST, &self.gate.octets()), attr(libc::RTA_OIF, &by), attr(libc::RTA_PREFSRC, &self.face.octets())].concat(),
        );
        route.change(libc::RTM_NEWROUTE, PUT, &m).map_err(|e| Error::other(format!("the way to the gate: {e}")))
    }

    fn rules(&self) -> Result<()> {
        const SYN: u8 = crate::sys::SYN;
        const ACK: u8 = crate::sys::ACK;
        const TCP: [u8; 1] = [libc::IPPROTO_TCP as u8];
        // A connection that has no socket on the other side yet would hear a reset from the copy's own kernel.
        let own_resets = [
            vec![leaves_by(), equals(true, &1u32.to_ne_bytes()), load(SOURCE), equals(true, &self.gate.octets())],
            vec![about(PROTOCOL), equals(true, &TCP), flags(crate::sys::RST), equals(false, &[0])],
            vec![about(MARK), equals(false, &crate::sys::MARK.to_ne_bytes()), drop_it()],
        ];
        let others = [outside(), vec![about(PROTOCOL), equals(false, &TCP), drop_it()]];
        let calls = [outside(), vec![flags(SYN | ACK), equals(true, &[SYN]), drop_it()]];
        let as_the_machine = [outside(), vec![load(SOURCE), equals(true, &self.face.octets()), drop_it()]];
        lay_down(&[(OUT, own_resets.concat()), (OUT, others.concat()), (OUT, calls.concat()), (OUT, as_the_machine.concat())])
    }
}

/// Gives the loopback this address as well.
fn settle(route: &Netlink, address: Ipv4Addr) -> Result<()> {
    // struct ifaddrmsg: family, prefix, flags, scope, index.
    let mut m = vec![libc::AF_INET as u8, 32, 0, libc::RT_SCOPE_HOST];
    m.extend(index_of(c"lo")?.to_ne_bytes());
    m.extend([attr(libc::IFA_LOCAL, &address.octets()), attr(libc::IFA_ADDRESS, &address.octets())].concat());
    route.change(libc::RTM_NEWADDR, PUT, &m).map_err(|e| Error::other(format!("the address {address}: {e}")))
}

/// Where a rule belongs: to what comes in, or to what goes out.
type Chain = (&'static str, u32, i32);
const IN: Chain = ("in", 0, -300);
const OUT: Chain = ("out", 4, 300);

const SOURCE: u32 = 12;
const DESTINATION: u32 = 16;

/// Puts these rules in place of those that were there: a point of a masked copy brings them along.
fn lay_down(rules: &[(Chain, Vec<Vec<u8>>)]) -> Result<()> {
    const NEW_TABLE: u16 = 0;
    const DROP_TABLE: u16 = 2;
    const NEW_CHAIN: u16 = 3;
    const NEW_RULE: u16 = 6;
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
    for (name, hook, priority) in [IN, OUT] {
        let hook = nest(4, &[attr(1, &hook.to_be_bytes()), attr(2, &priority.to_be_bytes())]);
        put(NEW_CHAIN, NEW, vec![table(), text(3, name), hook, text(7, "filter")]);
    }
    for ((chain, ..), steps) in rules {
        put(NEW_RULE, APPEND, vec![table(), text(2, chain), nest(4, steps)]);
    }
    let sum = number;
    let edge = |kind: i32| message(kind as u16, 0, 0, &head(libc::AF_UNSPEC as u8, libc::NFNL_SUBSYS_NFTABLES as u16));
    let filter = Netlink::open(libc::NETLINK_NETFILTER)?;
    filter.send(&[edge(libc::NFNL_MSG_BATCH_BEGIN), batch, edge(libc::NFNL_MSG_BATCH_END)].concat())?;
    // All of it is done or nothing, and the first complaint says why.
    (0..sum).try_for_each(|_| filter.hear().map(drop))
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

const MARK: u32 = 3;
const INDEX_OUT: u32 = 5;
const PROTOCOL: u32 = 16;

/// Loads something that the kernel knows of the packet.
fn about(what: u32) -> Vec<u8> {
    step("meta", &[number(2, what), number(1, REGISTER)])
}

fn leaves_by() -> Vec<u8> {
    about(INDEX_OUT)
}

/// Goes on only if the packet leaves the copy.
fn outside() -> Vec<Vec<u8>> {
    vec![leaves_by(), equals(false, &1u32.to_ne_bytes())]
}

/// Loads these of the packet's TCP flags.
fn flags(these: u8) -> Vec<u8> {
    const TRANSPORT_HEADER: u32 = 2;
    const AT: u32 = 13;
    let load = step("payload", &[number(1, REGISTER), number(2, TRANSPORT_HEADER), number(3, AT), number(4, 1)]);
    let only = [number(1, REGISTER), number(2, REGISTER), number(3, 1), nest(4, &[attr(1, &[these])]), nest(5, &[attr(1, &[0])])];
    [load, step("bitwise", &only)].concat()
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
