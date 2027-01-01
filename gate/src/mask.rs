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
//!
//! A gate that stepped in front of a machine in use has the machine's address ([`crate::met`]). No machine can talk to its
//! own address over a network, so in there the gate goes by [another one](STAND_IN). And each connection that was there
//! before the gate has its client's address in it, so what is said on it goes to the gate all the same.

use crate::met::Met;
use crate::netlink::{APPEND, NEW, Netlink, PUT, attr, message, nest, text};
use std::ffi::{CStr, CString};
use std::io::{Error, Result};
use std::net::Ipv4Addr;

const TABLE: &str = "twincut";
/// The rules that halt a machine. They are in the point that is taken then, and in every copy from it.
const HALT: &str = "twincut-halt";
/// What the machine takes for the gate's address, if that is its own one. It was set aside for such things (RFC 7600), and
/// nobody has it.
pub const STAND_IN: Ipv4Addr = Ipv4Addr::new(192, 0, 0, 8);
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
    /// The connections that it had before there was a gate.
    pub met: Vec<Met>,
}

/// The gate's address as the machine with this one knows it.
fn seen(gate: Ipv4Addr, face: Ipv4Addr) -> Ipv4Addr {
    if gate == face { STAND_IN } else { gate }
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
        let to = attr(libc::RTA_DST, &seen(self.gate, self.face).octets());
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
        let (gate, seen) = (self.gate, seen(self.gate, self.face));
        let swap = |at: u32, was: Ipv4Addr, now: Ipv4Addr| [vec![load(at), equals(true, &was.octets())], write(at, now)].concat();
        let mut rules = vec![(IN, swap(DESTINATION, self.own, self.face))];
        if !self.met.is_empty() {
            rules.push((IN, [other_than(INDEX_IN, LOOPBACK), from_a_client(gate)].concat()));
            rules.push((OUT, [outside(), to_a_client(gate)].concat()));
        }
        if seen != gate {
            rules.push((IN, [other_than(INDEX_IN, LOOPBACK), swap(SOURCE, gate, seen)].concat()));
            rules.push((OUT, [outside(), swap(DESTINATION, seen, gate)].concat()));
        }
        if !self.open {
            rules.push((OUT, [outside(), vec![load(DESTINATION), equals(false, &gate.octets()), drop_it()]].concat()));
        }
        rules.push((OUT, [outside(), swap(SOURCE, self.face, self.own)].concat()));
        // Once it can speak, nothing holds it back any more that did when the point was taken.
        lay_down(TABLE, Some(HALT), &maps(&self.met), &rules)
    }
}

/// Lets nobody in at these ports who is not in yet.
pub fn let_nobody_in(ports: &[u16]) -> Result<()> {
    let calls = ports.iter().map(|port| {
        let call = vec![flags(crate::sys::SYN | crate::sys::ACK), equals(true, &[crate::sys::SYN])];
        let here = vec![port_at(TO_PORT, KEY), same(KEY, &port.to_be_bytes()), drop_it()];
        (IN, [other_than(INDEX_IN, LOOPBACK), tcp(), call, here].concat())
    });
    lay_down(HALT, None, &[], &calls.collect::<Vec<_>>())
}

/// Lets nothing in or out of this machine.
pub fn stop() -> Result<()> {
    let drop_all = |index: u32| [other_than(index, LOOPBACK), vec![drop_it()]].concat();
    lay_down(HALT, None, &[], &[(IN, drop_all(INDEX_IN)), (OUT, drop_all(INDEX_OUT))])
}

/// Takes that back. Everybody sends again what the others did not get.
pub fn go_on() -> Result<()> {
    change(&[], &[HALT])
}

/// Takes back all that was ever put on: the machine has its own address again.
pub fn take_off() -> Result<()> {
    change(&[], &[HALT, TABLE])
}

/// Cuts a copy off from the network. Whoever wants to look at it can still connect to it, but it calls nobody.
pub struct Seal {
    /// The address of the machine that it is a copy of.
    pub face: Ipv4Addr,
    /// The gate's, which its connections lead to.
    pub gate: Ipv4Addr,
    /// The connections that the machine had before there was a gate.
    pub met: Vec<Met>,
}

impl Seal {
    pub fn put_on(&self) -> Result<()> {
        for (what, value) in [("arp_ignore", "1"), ("arp_announce", "2")] {
            std::fs::write(format!("/proc/sys/net/ipv4/conf/all/{what}"), value)?;
        }
        // The rules come first here too, and the machine's address last: without that one, no connection can speak yet.
        self.rules().map_err(|e| Error::other(format!("the packet rules: {e}")))?;
        let route = Netlink::open(libc::NETLINK_ROUTE)?;
        let gate = seen(self.gate, self.face);
        self.met.iter().try_for_each(|m| settle(&route, m.them.ip))?;
        settle(&route, gate)?;
        settle(&route, self.face)?;
        // Its calls to services come from the machine's address, as they did.
        let mut m = vec![libc::AF_INET as u8, 32, 0, 0, libc::RT_TABLE_LOCAL, libc::RTPROT_KERNEL, libc::RT_SCOPE_HOST, libc::RTN_LOCAL];
        m.extend(0u32.to_ne_bytes());
        let by = index_of(c"lo")?.to_ne_bytes();
        m.extend([attr(libc::RTA_DST, &gate.octets()), attr(libc::RTA_OIF, &by), attr(libc::RTA_PREFSRC, &self.face.octets())].concat());
        route.change(libc::RTM_NEWROUTE, PUT, &m).map_err(|e| Error::other(format!("the way to the gate: {e}")))
    }

    fn rules(&self) -> Result<()> {
        const SYN: u8 = crate::sys::SYN;
        const ACK: u8 = crate::sys::ACK;
        let (gate, seen) = (self.gate, seen(self.gate, self.face));
        let within = || vec![about(INDEX_OUT), equals(true, &LOOPBACK.to_ne_bytes())];
        let marked = |this: bool| vec![about(MARK), equals(this, &crate::sys::MARK.to_ne_bytes())];
        // A connection that has no socket on the other side yet would hear a reset from the copy's own kernel.
        let to_itself = vec![load(SOURCE), equals(true, &gate.octets()), load(DESTINATION), equals(true, &self.face.octets())];
        let own_resets = [within(), to_itself, tcp(), vec![flags(crate::sys::RST), equals(false, &[0])], marked(false), vec![drop_it()]];
        let mut rules = vec![(OUT, own_resets.concat())];
        // Both sides are in here, and the gate is the one whose packets have the mark.
        if !self.met.is_empty() {
            rules.push((OUT, [within(), marked(true), from_a_client(gate)].concat()));
            rules.push((OUT, [within(), marked(false), to_a_client(gate)].concat()));
        }
        if seen != gate {
            rules.push((OUT, [within(), marked(true), vec![load(SOURCE), equals(true, &gate.octets())], write(SOURCE, seen)].concat()));
            rules.push((
                OUT,
                [within(), marked(false), vec![load(DESTINATION), equals(true, &seen.octets())], write(DESTINATION, gate)].concat(),
            ));
        }
        let others = [outside(), vec![about(PROTOCOL), equals(false, &TCP), drop_it()]];
        let calls = [outside(), vec![flags(SYN | ACK), equals(true, &[SYN]), drop_it()]];
        let as_the_machine = [outside(), vec![load(SOURCE), equals(true, &self.face.octets()), drop_it()]];
        rules.extend([(OUT, others.concat()), (OUT, calls.concat()), (OUT, as_the_machine.concat())]);
        lay_down(TABLE, Some(HALT), &maps(&self.met), &rules)
    }
}

// --- Who was there before the gate ---

/// By the gate's port: the client that it speaks for.
const THEIRS: &str = "theirs";
/// The other way round.
const OURS: &str = "ours";

fn maps(met: &[Met]) -> Vec<Map> {
    if met.is_empty() {
        return Vec::new();
    }
    // Each part of a value starts where a register does.
    let port = |port: u16| [port.to_be_bytes(), [0; 2]].concat();
    let client = |m: &Met| [m.them.ip.octets().to_vec(), port(m.them.port)].concat();
    let theirs = met.iter().map(|m| (m.by.to_be_bytes().to_vec(), client(m))).collect();
    let ours = met.iter().map(|m| (client(m), m.by.to_be_bytes().to_vec())).collect();
    vec![Map { name: THEIRS, long: (2, 8), pairs: theirs }, Map { name: OURS, long: (8, 2), pairs: ours }]
}

/// What comes from the gate for one of these connections comes from its client.
fn from_a_client(gate: Ipv4Addr) -> Vec<Vec<u8>> {
    let known = vec![load(SOURCE), equals(true, &gate.octets()), port_at(FROM_PORT, KEY), look_up(THEIRS, KEY, VALUE)];
    [tcp(), known, vec![write_from(VALUE, SOURCE), write_port_from(VALUE + 1, FROM_PORT)]].concat()
}

/// What goes to one of those clients goes to the gate.
fn to_a_client(gate: Ipv4Addr) -> Vec<Vec<u8>> {
    let known = vec![load_to(DESTINATION, KEY), port_at(TO_PORT, KEY + 1), look_up(OURS, KEY, VALUE)];
    [tcp(), known, vec![write_port_from(VALUE, TO_PORT)], write(DESTINATION, gate)].concat()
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

/// Says for each key what belongs to it.
struct Map {
    name: &'static str,
    /// In bytes: a key, and what belongs to it.
    long: (u32, u32),
    pairs: Vec<(Vec<u8>, Vec<u8>)>,
}

/// So many pairs fit into one message.
const PAIRS: usize = 500;

/// Puts these rules in place of those that were there: a point of a masked copy brings them along. `and` goes away at the
/// same moment.
fn lay_down(table: &str, and: Option<&str>, maps: &[Map], rules: &[(Chain, Vec<Vec<u8>>)]) -> Result<()> {
    const NEW_TABLE: u16 = 0;
    const NEW_CHAIN: u16 = 3;
    const NEW_RULE: u16 = 6;
    const NEW_SET: u16 = 9;
    const NEW_PAIRS: u16 = 12;
    const IS_A_MAP: u32 = 8;
    let its = || text(1, table);
    let mut changes = vec![(NEW_TABLE, NEW, vec![its()])];
    for (i, Map { name, long: (key, value), pairs }) in maps.iter().enumerate() {
        // Any kinds will do, as long as they are not the one for verdicts.
        let kinds = [number(4, 1), number(5, *key), number(6, 1), number(7, *value)];
        changes.push((NEW_SET, NEW, vec![its(), text(2, name), number(3, IS_A_MAP), kinds.concat(), number(10, i as u32 + 1)]));
        for some in pairs.chunks(PAIRS) {
            let pair = |(key, value): &(Vec<u8>, Vec<u8>)| nest(1, &[nest(1, &[attr(1, key)]), nest(2, &[attr(1, value)])]);
            changes.push((NEW_PAIRS, NEW, vec![its(), text(2, name), nest(3, &some.iter().map(pair).collect::<Vec<_>>())]));
        }
    }
    for (name, hook, priority) in [IN, OUT] {
        let hook = nest(4, &[attr(1, &hook.to_be_bytes()), attr(2, &priority.to_be_bytes())]);
        changes.push((NEW_CHAIN, NEW, vec![its(), text(3, name), hook, text(7, "filter")]));
    }
    for ((chain, ..), steps) in rules {
        changes.push((NEW_RULE, APPEND, vec![its(), text(2, chain), nest(4, steps)]));
    }
    change(&changes, &[Some(table), and].into_iter().flatten().collect::<Vec<_>>())
}

/// Removes these tables, and then makes these changes: all of it or nothing.
fn change(changes: &[(u16, u16, Vec<Vec<u8>>)], without: &[&str]) -> Result<()> {
    const NEW_TABLE: u16 = 0;
    const DROP_TABLE: u16 = 2;
    let mut batch = Vec::new();
    let mut number = 0;
    let mut put = |kind: u16, flags: u16, body: &[Vec<u8>]| {
        number += 1;
        let subsystem = (libc::NFNL_SUBSYS_NFTABLES as u16) << 8;
        batch.extend(message(
            subsystem | kind,
            flags | libc::NLM_F_ACK as u16,
            number,
            &[head(libc::AF_INET as u8, 0), body.concat()].concat(),
        ));
    };
    for table in without {
        // So that it can be removed whether it is there or not.
        put(NEW_TABLE, NEW & !(libc::NLM_F_EXCL as u16), &[text(1, table)]);
        put(DROP_TABLE, 0, &[text(1, table)]);
    }
    changes.iter().for_each(|(kind, flags, body)| put(*kind, *flags, body));
    let sum = number;
    let edge = |kind: i32| message(kind as u16, 0, 0, &head(libc::AF_UNSPEC as u8, libc::NFNL_SUBSYS_NFTABLES as u16));
    let filter = Netlink::open(libc::NETLINK_NETFILTER)?;
    filter.send(&[edge(libc::NFNL_MSG_BATCH_BEGIN), batch, edge(libc::NFNL_MSG_BATCH_END)].concat())?;
    // The first complaint says why.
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
/// The same place seen as registers of four bytes each: a key is put together here, and what belongs to it comes there.
const KEY: u32 = 8;
const VALUE: u32 = 12;
const NETWORK_HEADER: u32 = 1;
const TRANSPORT_HEADER: u32 = 2;
/// Where a TCP packet has its ports.
const FROM_PORT: u32 = 0;
const TO_PORT: u32 = 2;
const TCP: [u8; 1] = [libc::IPPROTO_TCP as u8];

/// Loads one address of the packet.
fn load(at: u32) -> Vec<u8> {
    load_to(at, REGISTER)
}

fn load_to(at: u32, register: u32) -> Vec<u8> {
    step("payload", &[number(1, register), number(2, NETWORK_HEADER), number(3, at), number(4, 4)])
}

/// Loads one port of a TCP packet.
fn port_at(at: u32, register: u32) -> Vec<u8> {
    step("payload", &[number(1, register), number(2, TRANSPORT_HEADER), number(3, at), number(4, 2)])
}

/// Goes on only if what was loaded is this, or is not.
fn equals(this: bool, value: &[u8]) -> Vec<u8> {
    compare(REGISTER, this, value)
}

fn same(register: u32, value: &[u8]) -> Vec<u8> {
    compare(register, true, value)
}

fn compare(register: u32, this: bool, value: &[u8]) -> Vec<u8> {
    step("cmp", &[number(1, register), number(2, u32::from(!this)), nest(3, &[attr(1, value)])])
}

/// Goes on only if the map has this key, and loads what belongs to it.
fn look_up(map: &str, key: u32, value: u32) -> Vec<u8> {
    step("lookup", &[text(1, map), number(2, key), number(3, value)])
}

/// Puts another address there, and mends both checksums that it is in.
fn write(at: u32, address: Ipv4Addr) -> Vec<Vec<u8>> {
    vec![step("immediate", &[number(1, REGISTER), nest(2, &[attr(1, &address.octets())])]), write_from(REGISTER, at)]
}

const INTERNET: u32 = 1;

fn write_from(register: u32, at: u32) -> Vec<u8> {
    const SUM_AT: u32 = 10;
    const AND_THE_ONE_ABOVE: u32 = 1;
    let place = [number(5, register), number(2, NETWORK_HEADER), number(3, at), number(4, 4)];
    let sums = [number(6, INTERNET), number(7, SUM_AT), number(8, AND_THE_ONE_ABOVE)];
    step("payload", &[place.concat(), sums.concat()])
}

/// Puts another port there.
fn write_port_from(register: u32, at: u32) -> Vec<u8> {
    const SUM_AT: u32 = 16;
    let place = [number(5, register), number(2, TRANSPORT_HEADER), number(3, at), number(4, 2)];
    step("payload", &[place.concat(), number(6, INTERNET), number(7, SUM_AT)])
}

const MARK: u32 = 3;
const INDEX_IN: u32 = 4;
const INDEX_OUT: u32 = 5;
const PROTOCOL: u32 = 16;

/// Loads something that the kernel knows of the packet.
fn about(what: u32) -> Vec<u8> {
    step("meta", &[number(2, what), number(1, REGISTER)])
}

const LOOPBACK: u32 = 1;

/// Goes on only if the packet does not come or go by this card.
fn other_than(index: u32, card: u32) -> Vec<Vec<u8>> {
    vec![about(index), equals(false, &card.to_ne_bytes())]
}

/// Goes on only if the packet leaves the copy.
fn outside() -> Vec<Vec<u8>> {
    other_than(INDEX_OUT, LOOPBACK)
}

fn tcp() -> Vec<Vec<u8>> {
    vec![about(PROTOCOL), equals(true, &TCP)]
}

/// Loads these of the packet's TCP flags.
fn flags(these: u8) -> Vec<u8> {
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
