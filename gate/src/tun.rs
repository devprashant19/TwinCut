//! The network device through which the gate's kernel speaks to clients and services when there is a mirror.
//!
//! It ends in the gate and not at a network. When no gate has it open, everything that goes there is gone. So the
//! kernel of a machine whose gate died, or did not start yet, says nothing to anyone.

use crate::netlink::{Netlink, attr, rule};
use crate::sys::{self, Addr};
use std::io::Result;
use std::mem::zeroed;
use std::net::Ipv4Addr;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};

const NAME: &[u8] = b"twincut0";

/// The routing table in which there is nothing but this device.
const TABLE: u8 = 124;

fn request(name: &[u8]) -> libc::ifreq {
    // SAFETY: all zeroes is a valid ifreq.
    let mut r: libc::ifreq = unsafe { zeroed() };
    r.ifr_name.iter_mut().zip(name).for_each(|(to, from)| *to = *from as libc::c_char);
    r
}

fn control(fd: RawFd, what: libc::Ioctl, r: &mut libc::ifreq) -> Result<()> {
    // SAFETY: `r` is live, and every request here reads or writes an ifreq.
    sys::check(unsafe { libc::ioctl(fd, what, r as *mut libc::ifreq) }).map(drop)
}

/// The longest packet that all networks of this machine take.
fn longest(fd: RawFd) -> Result<i32> {
    let mut longest = 65_535;
    for line in std::fs::read_to_string("/proc/net/dev")?.lines().skip(2) {
        let name = line.split(':').next().unwrap_or_default().trim().as_bytes();
        let mut r = request(name);
        // SAFETY: the kernel fills the field that belongs to each request.
        let (flags, long) = unsafe {
            control(fd, libc::SIOCGIFFLAGS, &mut r)?;
            let flags = i32::from(r.ifr_ifru.ifru_flags);
            control(fd, libc::SIOCGIFMTU, &mut r)?;
            (flags, r.ifr_ifru.ifru_mtu)
        };
        if name != NAME && flags & libc::IFF_UP != 0 && flags & libc::IFF_LOOPBACK == 0 {
            longest = longest.min(long);
        }
    }
    Ok(longest)
}

/// Sends whatever the kernel has to say at these ports, and to these services, into the device. That stays so when
/// this process is gone.
pub fn shut(ports: &[Addr], services: &[Addr]) -> Result<OwnedFd> {
    const TUNSETIFF: libc::Ioctl = 0x4004_54ca;
    const TUNSETPERSIST: libc::Ioctl = 0x4004_54cb;
    let tun = std::fs::OpenOptions::new().read(true).write(true).open("/dev/net/tun")?;
    let mut r = request(NAME);
    r.ifr_ifru.ifru_flags = (libc::IFF_TUN | libc::IFF_NO_PI) as i16;
    control(tun.as_raw_fd(), TUNSETIFF, &mut r)?;
    // SAFETY: plain calls on an owned descriptor.
    unsafe {
        sys::check(libc::ioctl(tun.as_raw_fd(), TUNSETPERSIST, 1))?;
        sys::check(libc::fcntl(tun.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK | libc::O_RDWR))?;
    }
    // The kernel would look for neighbours there. It is no error if it knows no IPv6.
    let _ = std::fs::write("/proc/sys/net/ipv6/conf/twincut0/disable_ipv6", "1");
    let any = sys::socket(libc::SOCK_DGRAM, 0)?;
    let fd = any.as_raw_fd();
    r.ifr_ifru.ifru_mtu = longest(fd)?;
    control(fd, libc::SIOCSIFMTU, &mut r)?;
    r.ifr_ifru.ifru_flags = libc::IFF_UP as i16;
    control(fd, libc::SIOCSIFFLAGS, &mut r)?;
    control(fd, libc::SIOCGIFINDEX, &mut r)?;
    // SAFETY: the kernel just filled it.
    let index = unsafe { r.ifr_ifru.ifru_ifindex };
    let kernel = Netlink::open(libc::NETLINK_ROUTE)?;
    kernel.add(libc::RTM_NEWROUTE, &route(index))?;
    let ways = ports.iter().map(|at| choose(*at, true)).chain(services.iter().map(|at| choose(*at, false)));
    ways.into_iter().try_for_each(|way| kernel.add(libc::RTM_NEWRULE, &way))?;
    Ok(tun.into())
}

/// Lets the kernel speak for itself again at these ports and to these services. There is no mirror, and it has all that it
/// needs by now.
pub fn open(ports: &[Addr], services: &[Addr]) -> Result<()> {
    let kernel = Netlink::open(libc::NETLINK_ROUTE)?;
    let ways = ports.iter().map(|at| choose(*at, true)).chain(services.iter().map(|at| choose(*at, false)));
    ways.into_iter().try_for_each(|way| match kernel.change(libc::RTM_DELRULE, 0, &way) {
        // It was never shut.
        Err(e) if e.raw_os_error() == Some(libc::ENOENT) => Ok(()),
        done => done,
    })
}

/// Everything in the table goes to the device.
fn route(index: i32) -> Vec<u8> {
    const OUT: u16 = 4;
    // struct rtmsg: family, dst_len, src_len, tos, table, protocol, scope, type, flags.
    let head = [libc::AF_INET as u8, 0, 0, 0, TABLE, libc::RTPROT_STATIC, libc::RT_SCOPE_LINK, libc::RTN_UNICAST, 0, 0, 0, 0];
    [&head[..], &attr(OUT, &index.to_ne_bytes())].concat()
}

/// Sends what comes from this port there, or what goes to it.
fn choose(at: Addr, from: bool) -> Vec<u8> {
    let [to, by, protocol, ours, theirs] = [1, 2, 22, 23, 24];
    let long = if at.ip == Ipv4Addr::UNSPECIFIED { 0 } else { 32 };
    let (long, address, ports) = if from { ((0, long), by, ours) } else { ((long, 0), to, theirs) };
    let mut attrs = vec![attr(protocol, &[libc::IPPROTO_TCP as u8]), attr(ports, &[at.port.to_ne_bytes(); 2].concat())];
    if at.ip != Ipv4Addr::UNSPECIFIED {
        attrs.push(attr(address, &at.ip.octets()));
    }
    // After the one for what the gate itself sends, and before the usual ones.
    rule(long, TABLE, 150, &attrs)
}
