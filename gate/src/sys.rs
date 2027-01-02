//! The few things Linux offers that the standard library does not: TCP repair, a raw probe, a
//! routing rule and epoll.

use crate::netlink::{Netlink, attr, rule};
use std::io::{Error, ErrorKind, Result};
use std::mem::{size_of, zeroed};
use std::net::Ipv4Addr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};

/// Marks what the gate itself sends. Nothing else may reach the machine.
pub const MARK: u32 = 0x7c1d;

const TCP_REPAIR: i32 = 19;
const TCP_REPAIR_QUEUE: i32 = 20;
const TCP_QUEUE_SEQ: i32 = 21;
const TCP_REPAIR_OPTIONS: i32 = 22;
const TCP_TIMESTAMP: i32 = 24;
const TCP_REPAIR_WINDOW: i32 = 29;
const RECV_QUEUE: i32 = 1;
const SEND_QUEUE: i32 = 2;
const REPAIR_ON: i32 = 1;
const REPAIR_OFF: i32 = 0;
const REPAIR_OFF_QUIETLY: i32 = -1;

pub fn check(n: i32) -> Result<i32> {
    if n < 0 { Err(Error::last_os_error()) } else { Ok(n) }
}

pub fn set<T>(fd: RawFd, level: i32, name: i32, value: &T) -> Result<()> {
    // SAFETY: the pointer and the length describe one live value of T.
    check(unsafe { libc::setsockopt(fd, level, name, (value as *const T).cast(), size_of::<T>() as u32) }).map(drop)
}

fn get<T>(fd: RawFd, level: i32, name: i32, mut value: T) -> Result<T> {
    let mut len = size_of::<T>() as u32;
    // SAFETY: the kernel writes at most `len` bytes into a live value of plain data.
    check(unsafe { libc::getsockopt(fd, level, name, (&mut value as *mut T).cast(), &mut len) })?;
    Ok(value)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Addr {
    pub ip: Ipv4Addr,
    pub port: u16,
}

impl std::fmt::Display for Addr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.ip, self.port)
    }
}

impl std::str::FromStr for Addr {
    type Err = String;
    fn from_str(s: &str) -> std::result::Result<Self, String> {
        let (ip, port) = s.rsplit_once(':').ok_or(format!("{s} is not ADDRESS:PORT"))?;
        Ok(Self { ip: ip.parse().map_err(|e| format!("{ip}: {e}"))?, port: port.parse().map_err(|e| format!("{port}: {e}"))? })
    }
}

impl Addr {
    fn raw(self) -> libc::sockaddr_in {
        // SAFETY: all zeroes is a valid sockaddr_in.
        let mut a: libc::sockaddr_in = unsafe { zeroed() };
        a.sin_family = libc::AF_INET as u16;
        a.sin_port = self.port.to_be();
        a.sin_addr.s_addr = u32::from(self.ip).to_be();
        a
    }

    fn of(a: &libc::sockaddr_in) -> Self {
        Self { ip: Ipv4Addr::from(u32::from_be(a.sin_addr.s_addr)), port: u16::from_be(a.sin_port) }
    }
}

const ADDR_LEN: u32 = size_of::<libc::sockaddr_in>() as u32;

pub fn socket(kind: i32, protocol: i32) -> Result<OwnedFd> {
    // SAFETY: a fresh descriptor that nobody else owns.
    unsafe { Ok(OwnedFd::from_raw_fd(check(libc::socket(libc::AF_INET, kind | libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC, protocol))?)) }
}

fn bind(fd: RawFd, at: Addr) -> Result<()> {
    // SAFETY: `raw` outlives the call.
    check(unsafe { libc::bind(fd, (&at.raw() as *const libc::sockaddr_in).cast(), ADDR_LEN) }).map(drop)
}

/// Lets the packets of this socket out to the machine. If the gate dies, its kernel must not bring the connection to an
/// end on its own: a copy would hear that later, and the address would be taken until then.
fn mark(fd: RawFd) -> Result<()> {
    reset_on_close(fd);
    set(fd, libc::SOL_SOCKET, libc::SO_MARK, &MARK)
}

pub fn listen(at: Addr, marked: bool) -> Result<OwnedFd> {
    let fd = socket(libc::SOCK_STREAM, 0)?;
    if marked {
        mark(fd.as_raw_fd())?;
    }
    set(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_REUSEADDR, &1)?;
    bind(fd.as_raw_fd(), at)?;
    // SAFETY: a plain call on an owned descriptor.
    check(unsafe { libc::listen(fd.as_raw_fd(), 1024) })?;
    Ok(fd)
}

/// Chooses what a socket does not even see. A listener may be deaf to everything from one address: its kernel would
/// answer a packet of a connection that has no socket yet with a reset, and that one is marked. And a socket may be
/// told to take nothing more: it still hears what the other side has received, and no byte and no end beside that. So
/// its kernel acknowledges nothing more either, and the other side keeps what it says.
pub fn sift(fd: RawFd, deaf_to: Option<Ipv4Addr>, takes_nothing: bool) -> Result<()> {
    if deaf_to.is_none() && !takes_nothing {
        return match set(fd, libc::SOL_SOCKET, libc::SO_DETACH_FILTER, &0i32) {
            Err(e) if e.raw_os_error() != Some(libc::ENOENT) => Err(e),
            _ => Ok(()),
        };
    }
    let step = |code: u32, jf, k| libc::sock_filter { code: code as u16, jt: 0, jf, k };
    let take = |n| step(libc::BPF_RET | libc::BPF_K, 0, n);
    let mut steps = Vec::new();
    if let Some(from) = deaf_to {
        // From the start of the network header.
        let source = (libc::SKF_NET_OFF + 12) as u32;
        steps.push(step(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, 0, source));
        steps.extend([step(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, 1, from.into()), take(0)]);
    }
    if takes_nothing {
        steps.push(step(libc::BPF_LD | libc::BPF_B | libc::BPF_ABS, 0, 13));
        steps.extend([step(libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K, 1, FIN.into()), take(0)]);
    }
    // The kernel leaves the whole header in any case.
    steps.push(take(if takes_nothing { 1 } else { u32::MAX }));
    let program = libc::sock_fprog { len: steps.len() as u16, filter: steps.as_mut_ptr() };
    set(fd, libc::SOL_SOCKET, libc::SO_ATTACH_FILTER, &program)
}

/// Starts to connect, from this address if one is given. The socket turns writable once it is known how that went.
pub fn connect(to: Addr, marked: bool, from: Option<Ipv4Addr>) -> Result<OwnedFd> {
    if marked {
        return connect_to_machine(to, from.unwrap_or(Ipv4Addr::UNSPECIFIED));
    }
    let fd = socket(libc::SOCK_STREAM, 0)?;
    if let Some(ip) = from {
        bind(fd.as_raw_fd(), Addr { ip, port: 0 })?;
    }
    begin(fd, to)
}

/// The machine's kernel remembers each connection that it ended for a minute, by its two ports. Left to itself, Linux
/// soon takes a port again that was used a moment ago. So they are taken one after the other, and it is long until the
/// first one comes again.
fn connect_to_machine(to: Addr, ip: Ipv4Addr) -> Result<OwnedFd> {
    const PORTS: std::ops::RangeInclusive<u16> = 16_384..=65_535;
    static NEXT: std::sync::OnceLock<std::sync::atomic::AtomicU32> = std::sync::OnceLock::new();
    let next = NEXT.get_or_init(|| {
        // A gate that is started again should not begin where the one before it did.
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        now.subsec_nanos().into()
    });
    let mut why = None;
    for _ in 0..1000 {
        let n = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed) % PORTS.len() as u32;
        let fd = socket(libc::SOCK_STREAM, 0)?;
        mark(fd.as_raw_fd())?;
        set(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_REUSEADDR, &1)?;
        match bind(fd.as_raw_fd(), Addr { ip, port: PORTS.start() + n as u16 }).and_then(|()| begin(fd, to)) {
            Err(e) if matches!(e.raw_os_error(), Some(libc::EADDRINUSE | libc::EADDRNOTAVAIL)) => why = Some(e),
            other => return other,
        }
    }
    Err(why.expect("it was tried"))
}

fn begin(fd: OwnedFd, to: Addr) -> Result<OwnedFd> {
    as_it_comes(fd.as_raw_fd());
    // SAFETY: `raw` outlives the call.
    match check(unsafe { libc::connect(fd.as_raw_fd(), (&to.raw() as *const libc::sockaddr_in).cast(), ADDR_LEN) }) {
        Err(e) if e.raw_os_error() != Some(libc::EINPROGRESS) => Err(e),
        _ => Ok(fd),
    }
}

/// The same, when the way to `to` is not where the kernel would find its own address.
pub fn connect_past(to: Addr) -> Result<OwnedFd> {
    const NO_PORT_YET: i32 = 24;
    let fd = socket(libc::SOCK_STREAM, 0)?;
    set(fd.as_raw_fd(), libc::IPPROTO_IP, NO_PORT_YET, &1)?;
    set(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_REUSEADDR, &1)?;
    bind(fd.as_raw_fd(), Addr { ip: address_towards(to.ip)?, port: 0 })?;
    begin(fd, to)
}

/// Nobody, if nobody waits. An error says that there is no room for another one now.
pub fn accept(fd: RawFd) -> Result<Option<(OwnedFd, Addr)>> {
    loop {
        // SAFETY: the kernel fills `a`; the new descriptor has no other owner.
        unsafe {
            let mut a: libc::sockaddr_in = zeroed();
            let mut len = ADDR_LEN;
            match check(libc::accept4(fd, (&mut a as *mut libc::sockaddr_in).cast(), &mut len, libc::SOCK_NONBLOCK | libc::SOCK_CLOEXEC)) {
                Ok(new) => {
                    as_it_comes(new);
                    return Ok(Some((OwnedFd::from_raw_fd(new), Addr::of(&a))));
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => return Ok(None),
                Err(e)
                    if matches!(
                        e.raw_os_error(),
                        Some(libc::EMFILE | libc::ENFILE | libc::ENOBUFS | libc::ENOMEM | libc::EBADF | libc::EINVAL)
                    ) =>
                {
                    return Err(e);
                }
                // Anything else is about the one that waited first, and the kernel has dropped it.
                Err(_) => {}
            }
        }
    }
}

/// Every byte is passed on at once and in its place. A kernel keeps one that is marked urgent out of the others, and then
/// the gate would count one less than either side.
fn as_it_comes(fd: RawFd) {
    // Only slower without it.
    let _ = set(fd, libc::IPPROTO_TCP, libc::TCP_NODELAY, &1);
    let _ = set(fd, libc::SOL_SOCKET, libc::SO_OOBINLINE, &1);
}

/// Has the kernel ask a peer that says nothing whether it is still there, and give it up once it has not
/// answered for that many seconds. Our kernel answers for the peer when the machine's asks, so the
/// machine would never find out by itself.
pub fn keep_asking(fd: RawFd, seconds: u32) {
    let (first, then) = ((seconds / 2).max(1) as i32, (seconds / 6).max(1) as i32);
    // Without it, those that vanish stay until the machine is sent something for them.
    let _ = set(fd, libc::IPPROTO_TCP, libc::TCP_KEEPIDLE, &first);
    let _ = set(fd, libc::IPPROTO_TCP, libc::TCP_KEEPINTVL, &then);
    let _ = set(fd, libc::IPPROTO_TCP, libc::TCP_KEEPCNT, &3);
    let _ = set(fd, libc::SOL_SOCKET, libc::SO_KEEPALIVE, &1);
}

pub fn take_error(fd: RawFd) -> Option<Error> {
    match get(fd, libc::SOL_SOCKET, libc::SO_ERROR, 0i32) {
        Ok(0) => None,
        Ok(n) => Some(Error::from_raw_os_error(n)),
        Err(e) => Some(e),
    }
}

/// Has the kernel acknowledge at once what it has, so that it says nothing more on its own afterwards.
pub fn acknowledge_now(fd: RawFd) {
    let _ = set(fd, libc::IPPROTO_TCP, libc::TCP_QUICKACK, &1);
}

/// Bytes, and an end, that the peer has not acknowledged.
pub fn unacknowledged(fd: RawFd) -> u64 {
    let mut n = 0i32;
    // SAFETY: TIOCOUTQ writes one int.
    unsafe { libc::ioctl(fd, libc::TIOCOUTQ, &mut n) };
    n.max(0) as u64
}

/// Bytes, and an end, that the kernel has not sent for the first time yet.
pub fn unsent(fd: RawFd) -> u64 {
    const SIOCOUTQNSD: libc::c_ulong = 0x894b;
    let mut n = 0i32;
    // SAFETY: SIOCOUTQNSD writes one int.
    unsafe { libc::ioctl(fd, SIOCOUTQNSD as _, &mut n) };
    n.max(0) as u64
}

pub fn unread(fd: RawFd) -> u32 {
    let mut n = 0i32;
    // SAFETY: FIONREAD writes one int.
    unsafe { libc::ioctl(fd, libc::FIONREAD, &mut n) };
    n.max(0) as u32
}

pub fn read(fd: RawFd, buf: &mut [u8]) -> Result<usize> {
    // SAFETY: the buffer is live and `len` is its length.
    let n = unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), 0) };
    if n < 0 { Err(Error::last_os_error()) } else { Ok(n as usize) }
}

/// Reads what is there and leaves it there.
pub fn peek(fd: RawFd, buf: &mut [u8]) -> Result<usize> {
    // SAFETY: the buffer is live and `len` is its length.
    let n = unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), libc::MSG_PEEK) };
    if n < 0 { Err(Error::last_os_error()) } else { Ok(n as usize) }
}

/// Takes away `n` bytes that were seen already.
pub fn skip(fd: RawFd, mut n: usize) -> Result<()> {
    while n > 0 {
        // SAFETY: with MSG_TRUNC, TCP drops the bytes and writes nothing.
        match unsafe { libc::recv(fd, std::ptr::null_mut(), n, libc::MSG_TRUNC) } {
            0 => return Err(ErrorKind::UnexpectedEof.into()),
            took @ 1.. => n -= took as usize,
            _ if Error::last_os_error().kind() == ErrorKind::Interrupted => {}
            _ => return Err(Error::last_os_error()),
        }
    }
    Ok(())
}

pub fn write(fd: RawFd, buf: &[u8]) -> Result<usize> {
    // SAFETY: the buffer is live and `len` is its length.
    let n = unsafe { libc::send(fd, buf.as_ptr().cast(), buf.len(), libc::MSG_NOSIGNAL) };
    if n < 0 { Err(Error::last_os_error()) } else { Ok(n as usize) }
}

pub fn end(fd: RawFd) {
    // SAFETY: a plain call. It fails only on a socket that is closed already.
    unsafe { libc::shutdown(fd, libc::SHUT_WR) };
}

/// Makes the close that follows a reset.
pub fn reset_on_close(fd: RawFd) {
    let _ = set(fd, libc::SOL_SOCKET, libc::SO_LINGER, &libc::linger { l_onoff: 1, l_linger: 0 });
}

/// Closes without a word on the wire.
pub fn vanish(fd: OwnedFd) {
    if set(fd.as_raw_fd(), libc::IPPROTO_TCP, TCP_REPAIR, &REPAIR_ON).is_err() {
        reset_on_close(fd.as_raw_fd());
    }
}

/// What is needed to build a connection a second time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ends {
    pub us: Addr,
    pub them: Addr,
    /// The sequence number of the first byte in each direction.
    pub first_out: u32,
    pub first_in: u32,
    pub mss: u32,
    pub scale_out: u8,
    pub scale_in: u8,
    pub options: u8,
}

pub fn name(fd: RawFd, peer: bool) -> Result<Addr> {
    // SAFETY: the kernel fills `a` up to `len`.
    unsafe {
        let mut a: libc::sockaddr_in = zeroed();
        let mut len = ADDR_LEN;
        let to = (&mut a as *mut libc::sockaddr_in).cast();
        check(if peer { libc::getpeername(fd, to, &mut len) } else { libc::getsockname(fd, to, &mut len) })?;
        Ok(Addr::of(&a))
    }
}

/// Reads the ends of a connection on which we have not sent anything yet.
pub fn ends(fd: RawFd) -> Result<Ends> {
    let info: [u8; 24] = get(fd, libc::IPPROTO_TCP, libc::TCP_INFO, [0; 24])?;
    let (us, them) = (name(fd, false)?, name(fd, true)?);
    let (first_out, first_in) = place(fd)?;
    let mss = u32::from_ne_bytes(info[16..20].try_into().expect("four bytes"));
    Ok(Ends { us, them, first_out, first_in, mss, scale_out: info[6] & 15, scale_in: info[6] >> 4, options: info[5] })
}

/// What both sides of a connection agreed on when it began: by how much the other side and this one shift their windows,
/// the longest segment, and the options. This only reads, so it may be anybody's socket.
pub fn agreed(fd: RawFd) -> Result<((u8, u8), u32, u8)> {
    let info: [u8; 24] = get(fd, libc::IPPROTO_TCP, libc::TCP_INFO, [0; 24])?;
    let mss = u32::from_ne_bytes(info[16..20].try_into().expect("four bytes"));
    Ok(((info[6] & 15, info[6] >> 4), mss, info[5]))
}

/// A second descriptor for the socket that another process has under this one.
pub fn socket_of(pid: i32, fd: RawFd) -> Result<OwnedFd> {
    // SAFETY: plain calls, and each gives a fresh descriptor that nobody else owns.
    unsafe {
        let process = OwnedFd::from_raw_fd(check(libc::syscall(libc::SYS_pidfd_open, pid, 0) as i32)?);
        Ok(OwnedFd::from_raw_fd(check(libc::syscall(libc::SYS_pidfd_getfd, process.as_raw_fd(), fd, 0) as i32)?))
    }
}

/// Breaks a connection off, whoever has it. Its program hears that it is broken.
pub fn hang_up(fd: RawFd) -> Result<()> {
    // SAFETY: all zeroes is a valid sockaddr_in, and says to connect to nobody.
    let nobody: libc::sockaddr_in = unsafe { zeroed() };
    // SAFETY: `nobody` outlives the call.
    match check(unsafe { libc::connect(fd, (&nobody as *const libc::sockaddr_in).cast(), ADDR_LEN) }) {
        // Some kernels do not do that while a thread waits in it. It hears of an end then.
        // SAFETY: a plain call.
        Err(e) if e.raw_os_error() == Some(libc::EBUSY) => check(unsafe { libc::shutdown(fd, libc::SHUT_RDWR) }).map(drop),
        r => r.map(drop),
    }
}

/// The sequence numbers of the next byte that will be written to the socket, and of the next one that will be read.
pub fn place(fd: RawFd) -> Result<(u32, u32)> {
    let tcp = libc::IPPROTO_TCP;
    let state = || get(fd, tcp, libc::TCP_INFO, [0u8; 24]).map(|info| i32::from(info[0]));
    set(fd, tcp, TCP_REPAIR, &REPAIR_ON)?;
    let numbers = (|| -> Result<(u32, u32)> {
        set(fd, tcp, TCP_REPAIR_QUEUE, &SEND_QUEUE)?;
        let out: u32 = get(fd, tcp, TCP_QUEUE_SEQ, 0)?;
        set(fd, tcp, TCP_REPAIR_QUEUE, &RECV_QUEUE)?;
        // The peer may speak or end first, so take what is unread off, once all numbers hold still.
        loop {
            let before = (state()?, unread(fd));
            let next: u32 = get(fd, tcp, TCP_QUEUE_SEQ, 0)?;
            if (state()?, unread(fd)) == before {
                // An end has a number too.
                let (sent, heard) = (SENT_END.contains(&before.0), HEARD_END.contains(&before.0));
                return Ok((out.wrapping_sub(sent.into()), next.wrapping_sub(before.1).wrapping_sub(heard.into())));
            }
        }
    })();
    set(fd, tcp, TCP_REPAIR, &REPAIR_OFF_QUIETLY)?;
    set(fd, libc::SOL_SOCKET, libc::SO_REUSEADDR, &1)?;
    numbers
}

/// Once both ends are through, whichever was first, the state is CLOSE.
const CLOSE: i32 = 7;
/// FIN_WAIT1, FIN_WAIT2, LAST_ACK and CLOSING.
const SENT_END: [i32; 5] = [4, 5, 9, 11, CLOSE];
/// CLOSE_WAIT, LAST_ACK and CLOSING.
const HEARD_END: [i32; 4] = [8, 9, 11, CLOSE];

/// Whether nothing more comes from the other side, be it an end or a break.
pub fn has_ended(fd: RawFd) -> bool {
    get(fd, libc::IPPROTO_TCP, libc::TCP_INFO, [0u8; 24]).is_ok_and(|info| HEARD_END.contains(&i32::from(info[0])))
}

/// Whether the connection ended without the ends of both sides.
pub fn is_broken(fd: RawFd) -> bool {
    get(fd, libc::IPPROTO_TCP, libc::TCP_INFO, [0u8; 24]).is_ok_and(|info| i32::from(info[0]) == CLOSE) && take_error(fd).is_some()
}

/// Whether the other side has yet to say that it got everything.
pub fn waits(fd: RawFd) -> bool {
    let over = get(fd, libc::IPPROTO_TCP, libc::TCP_INFO, [0u8; 24]).is_ok_and(|info| i32::from(info[0]) == CLOSE);
    !over && unacknowledged(fd) > 0
}

/// By what the kernel knows this socket, whichever process has it.
pub fn cookie(fd: RawFd) -> Result<u64> {
    const SO_COOKIE: i32 = 57;
    get(fd, libc::SOL_SOCKET, SO_COOKIE, 0u64)
}

/// Builds a connection to the machine again, with `sent` and `received` bytes behind it.
pub fn rebuild(e: &Ends, sent: u64, received: u64, window: u16) -> Result<OwnedFd> {
    let fd = socket(libc::SOCK_STREAM, 0)?;
    mark(fd.as_raw_fd())?;
    rebuild_on(fd, e, sent, received, window, None)
}

/// The same for a client or a service. If the two put the time into what they say, `echoed` is the last one that it heard.
pub fn rebuild_far(e: &Ends, sent: u64, received: u64, window: u16, echoed: Option<u32>) -> Result<OwnedFd> {
    rebuild_on(socket(libc::SOCK_STREAM, 0)?, e, sent, received, window, echoed)
}

/// The time that a connection states goes on from what was heard last, and a second later, as that may not be the last
/// one that was said.
const LATER: u32 = 1000;

fn rebuild_on(fd: OwnedFd, e: &Ends, sent: u64, received: u64, window: u16, echoed: Option<u32>) -> Result<OwnedFd> {
    let tcp = libc::IPPROTO_TCP;
    let raw = fd.as_raw_fd();
    set(raw, tcp, TCP_REPAIR, &REPAIR_ON)?;
    // In repair mode it fits beside anything, also beside a listener that lets others in here.
    bind(raw, e.us)?;
    set(raw, tcp, TCP_REPAIR_QUEUE, &SEND_QUEUE)?;
    set(raw, tcp, TCP_QUEUE_SEQ, &e.first_out.wrapping_add(sent as u32))?;
    set(raw, tcp, TCP_REPAIR_QUEUE, &RECV_QUEUE)?;
    set(raw, tcp, TCP_QUEUE_SEQ, &e.first_in.wrapping_add(received as u32))?;
    // SAFETY: `raw` outlives the call. In repair mode this sends nothing.
    check(unsafe { libc::connect(raw, (&e.them.raw() as *const libc::sockaddr_in).cast(), ADDR_LEN) })?;
    // Also if they agreed on no scales, which are 0 then: the kernel would state its window by one of its own otherwise.
    let mut options: Vec<[u32; 2]> = vec![[2, e.mss], [3, u32::from(e.scale_out) | u32::from(e.scale_in) << 16]];
    if e.options & 2 != 0 {
        options.push([4, 0]);
    }
    // Most systems take a segment without the time from somebody who used to state it, and some throw it away.
    let time = echoed.filter(|_| e.options & 1 != 0);
    if time.is_some() {
        options.push([8, 0]);
    }
    // SAFETY: the options are pairs of u32, as the kernel's tcp_repair_opt is.
    check(unsafe { libc::setsockopt(raw, tcp, TCP_REPAIR_OPTIONS, options.as_ptr().cast(), (options.len() * 8) as u32) })?;
    time.map_or(Ok(()), |at| set(raw, tcp, TCP_TIMESTAMP, &at.wrapping_add(LATER)))?;
    // The window the peer just stated: without it the first bytes wait for a timer.
    let mut w: [u32; 5] = get(raw, tcp, TCP_REPAIR_WINDOW, [0; 5])?;
    let next = e.first_in.wrapping_add(received as u32);
    w[0] = next;
    w[1] = u32::from(window) << e.scale_out;
    w[4] = next;
    w[2] = w[1].max(w[2]);
    set(raw, tcp, TCP_REPAIR_WINDOW, &w)?;
    set(raw, tcp, TCP_REPAIR, &REPAIR_OFF)?;
    // Leaving repair mode clears this, and a listener has to fit beside the connection.
    set(raw, libc::SOL_SOCKET, libc::SO_REUSEADDR, &1)?;
    as_it_comes(raw);
    Ok(fd)
}

const FIN: u8 = 1;
pub const SYN: u8 = 2;
pub const RST: u8 = 4;
pub const ACK: u8 = 16;

/// A socket that sees every TCP packet that arrives, and sends ones we write ourselves.
pub struct Prober(OwnedFd);

/// The window that a packet made here states. The kernel states the right one with its next packet.
const ROOM: u16 = 1024;

/// What a kernel says of one connection when it is asked.
#[derive(Clone, Copy, Debug)]
pub struct Said {
    pub from: Addr,
    pub to: Addr,
    pub reset: bool,
    pub syn: bool,
    pub next_out: u32,
    pub next_in: u32,
    pub window: u16,
    /// The time that it heard last from us, if the two state it.
    pub echoed: Option<u32>,
    /// How much it said with this. Then what it will say next begins after that, and not at `next_out`.
    pub bytes: u32,
    /// Where something began that it had already. So this answers the question that was asked with that.
    pub had: Option<u32>,
}

const SACKS: u8 = 5;
const TIMES: u8 = 8;

/// Finds one number among the options of a TCP packet: the one at `at` in the option of this kind.
fn option(options: &[u8], kind: u8, at: usize) -> Option<u32> {
    let mut rest = options;
    loop {
        rest = match *rest {
            [1, ref more @ ..] => more,
            [k, long, ..] if k == kind && usize::from(long) >= at + 4 => {
                return rest.get(at..at + 4)?.try_into().ok().map(u32::from_be_bytes);
            }
            [k, long, ..] if k > 1 && long > 1 => rest.get(long.into()..)?,
            _ => return None,
        };
    }
}

impl Prober {
    /// Speaks from this address if one is given, and hears only what is said to it.
    pub fn new(us: Option<Ipv4Addr>) -> Result<Self> {
        let fd = socket(libc::SOCK_RAW, libc::IPPROTO_TCP)?;
        if let Some(ip) = us {
            bind(fd.as_raw_fd(), Addr { ip, port: 0 })?;
        }
        set(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_MARK, &MARK)?;
        let _ = set(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_RCVBUF, &(4 << 20));
        Ok(Self(fd))
    }

    pub fn fd(&self) -> RawFd {
        self.0.as_raw_fd()
    }

    /// Sees only what is sent to one of these ports, so that it costs nothing beside other traffic.
    pub fn only(self, ports: &[u16]) -> Result<Self> {
        self.see(&[2], ports)
    }

    /// Sees only what is sent from or to one of these ports.
    pub fn around(self, ports: &[u16]) -> Result<Self> {
        self.see(&[0, 2], ports)
    }

    /// `at` says where in the header of TCP the ports are that count.
    fn see(self, at: &[u32], ports: &[u16]) -> Result<Self> {
        let op = |code: u32, jt: u8, jf: u8, k: u32| libc::sock_filter { code: code as u16, jt, jf, k };
        let mut program = vec![op(libc::BPF_LDX | libc::BPF_B | libc::BPF_MSH, 0, 0, 0)];
        for at in at {
            program.push(op(libc::BPF_LD | libc::BPF_H | libc::BPF_IND, 0, 0, *at));
            for port in ports {
                program.push(op(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, 0, 1, (*port).into()));
                program.push(op(libc::BPF_RET | libc::BPF_K, 0, 0, 128));
            }
        }
        program.push(op(libc::BPF_RET | libc::BPF_K, 0, 0, 0));
        let program = libc::sock_fprog { len: program.len() as u16, filter: program.as_mut_ptr() };
        set(self.fd(), libc::SOL_SOCKET, libc::SO_ATTACH_FILTER, &program)?;
        Ok(self)
    }

    /// Sends one byte from far outside the window. TCP has to answer such a segment with an ACK that
    /// states what it will send next and what it expects next, and otherwise ignores it.
    pub fn ask(&self, e: &Ends, sent: u64, received: u64) -> Result<()> {
        self.ask_as(e, sent, received, 0).map(|_| ())
    }

    /// Asks with a number, and says by what the answer is known: a kernel states where the byte was that it had already
    /// (RFC 2883). So that one was given after the question came, and after all that was sent before it.
    pub fn ask_as(&self, e: &Ends, sent: u64, received: u64, number: u16) -> Result<u32> {
        let seq = e.first_out.wrapping_add(sent as u32).wrapping_sub(0x3fff_ffff).wrapping_sub(number.into());
        self.send(e.us, e.them, seq, e.first_in.wrapping_add(received as u32), ACK, 1)?;
        Ok(seq)
    }

    /// Acknowledges what was received. A copy has bytes on their way that were received long ago, and it would find
    /// that out only when it sends them again, after a while.
    pub fn acknowledge(&self, e: &Ends, sent: u64, received: u64) -> Result<()> {
        self.send(e.us, e.them, e.first_out.wrapping_add(sent as u32), e.first_in.wrapping_add(received as u32), ACK, 0)
    }

    /// Tells the other side how much was received, and that there is room for more, or none.
    pub fn leave_room(&self, e: &Ends, sent: u64, received: u64, room: bool) -> Result<()> {
        let (seq, ack) = (e.first_out.wrapping_add(sent as u32), e.first_in.wrapping_add(received as u32));
        self.speak(e.us, e.them, seq, ack, ACK, 0, if room { ROOM } else { 0 })
    }

    pub fn send(&self, us: Addr, them: Addr, seq: u32, ack: u32, flags: u8, bytes: usize) -> Result<()> {
        self.speak(us, them, seq, ack, flags, bytes, ROOM)
    }

    #[allow(clippy::too_many_arguments)]
    fn speak(&self, us: Addr, them: Addr, seq: u32, ack: u32, flags: u8, bytes: usize, room: u16) -> Result<()> {
        let mut p = [0u8; 21];
        let p = &mut p[..20 + bytes];
        p[0..2].copy_from_slice(&us.port.to_be_bytes());
        p[2..4].copy_from_slice(&them.port.to_be_bytes());
        p[4..8].copy_from_slice(&seq.to_be_bytes());
        p[8..12].copy_from_slice(&ack.to_be_bytes());
        p[12] = 5 << 4;
        p[13] = flags;
        p[14..16].copy_from_slice(&room.to_be_bytes());
        sum_up(us.ip, them.ip, p);
        let to = Addr { port: 0, ..them }.raw();
        // SAFETY: buffer and address are live.
        let n = unsafe { libc::sendto(self.fd(), p.as_ptr().cast(), p.len(), 0, (&to as *const libc::sockaddr_in).cast(), ADDR_LEN) };
        if n < 0 { Err(Error::last_os_error()) } else { Ok(()) }
    }

    pub fn hear(&self) -> Option<Said> {
        let mut p = [0u8; 128];
        loop {
            let n = read(self.fd(), &mut p).ok()?;
            let head = usize::from(p[0] & 15) * 4;
            if n < head + 20 {
                continue;
            }
            let ip = |at: usize| Ipv4Addr::new(p[at], p[at + 1], p[at + 2], p[at + 3]);
            let t = &p[head..];
            let half = |at: usize| u16::from_be_bytes([t[at], t[at + 1]]);
            let word = |at: usize| u32::from_be_bytes([t[at], t[at + 1], t[at + 2], t[at + 3]]);
            let own = usize::from(t[12] >> 4) * 4;
            let long = usize::from(u16::from_be_bytes([p[2], p[3]])).saturating_sub(head + own) as u32;
            let options = t.get(20..own).filter(|_| head + own <= n).unwrap_or_default();
            return Some(Said {
                from: Addr { ip: ip(12), port: half(0) },
                to: Addr { ip: ip(16), port: half(2) },
                reset: t[13] & RST != 0,
                syn: t[13] & SYN != 0,
                next_out: word(4),
                next_in: word(8),
                window: half(14),
                echoed: option(options, TIMES, 6),
                bytes: long + u32::from(t[13] & FIN != 0),
                had: option(options, SACKS, 2),
            });
        }
    }
}

/// How often a kernel may have doubled its patience: from a fifth of a second to two minutes.
const DOUBLED: usize = 10;

/// Has the other side send again at once what it sent after the first `received` bytes. Nobody was here to take it, and
/// it waits twice as long after each try. Word that it did not get here takes one doubling back (RFC 6069), and if that
/// time is over by now, the next try comes at once. It must have been told that everything before that arrived.
pub fn wake(e: &Ends, received: u64) -> Result<()> {
    let mut p = [0u8; 36];
    // No way to the host. Then the head of the packet that did not get here, and eight bytes of what was in it.
    p[..2].copy_from_slice(&[3, 1]);
    p[8..20].copy_from_slice(&[5 | 4 << 4, 0, 0, 40, 0, 0, 0, 0, 64, libc::IPPROTO_TCP as u8, 0, 0]);
    p[20..24].copy_from_slice(&e.them.ip.octets());
    p[24..28].copy_from_slice(&e.us.ip.octets());
    p[28..30].copy_from_slice(&e.them.port.to_be_bytes());
    p[30..32].copy_from_slice(&e.us.port.to_be_bytes());
    p[32..36].copy_from_slice(&e.first_in.wrapping_add(received as u32).to_be_bytes());
    let head = checksum(0, &p[8..28]);
    p[18..20].copy_from_slice(&head);
    let all = checksum(0, &p);
    p[2..4].copy_from_slice(&all);
    let fd = socket(libc::SOCK_RAW, libc::IPPROTO_ICMP)?;
    set(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_MARK, &MARK)?;
    (0..DOUBLED).try_for_each(|_| send_whole(fd.as_raw_fd(), e.them.ip, &p))
}

/// The checksum of IP, ICMP and TCP, for `p` and what was added up before it.
fn checksum(before: u32, p: &[u8]) -> [u8; 2] {
    let mut sum = before + p.chunks(2).map(|pair| u32::from(u16::from_be_bytes([pair[0], pair.get(1).copied().unwrap_or(0)]))).sum::<u32>();
    while sum > 0xffff {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    (!(sum as u16)).to_be_bytes()
}

/// Writes the checksum of a TCP packet into it.
pub fn sum_up(us: Ipv4Addr, them: Ipv4Addr, p: &mut [u8]) {
    p[16..18].fill(0);
    let ends =
        us.octets().chunks(2).chain(them.octets().chunks(2)).map(|pair| u32::from(u16::from_be_bytes([pair[0], pair[1]]))).sum::<u32>();
    let sum = checksum(ends + u32::from(libc::IPPROTO_TCP as u16) + p.len() as u32, p);
    p[16..18].copy_from_slice(&sum);
}

/// Sends a packet as it is.
pub fn send_whole(fd: RawFd, to: Ipv4Addr, packet: &[u8]) -> Result<()> {
    let to = Addr { ip: to, port: 0 }.raw();
    // SAFETY: buffer and address are live.
    let n = unsafe { libc::sendto(fd, packet.as_ptr().cast(), packet.len(), 0, (&to as *const libc::sockaddr_in).cast(), ADDR_LEN) };
    if n < 0 { Err(Error::last_os_error()) } else { Ok(()) }
}

/// Brings to the disk what files there are beside this one.
pub fn sync_dir(path: &std::path::Path) -> Result<()> {
    path.parent().filter(|d| !d.as_os_str().is_empty()).map_or(Ok(()), |dir| std::fs::File::open(dir)?.sync_all())
}

/// How far `number` is from `first`, given that it is close to `near` bytes.
pub fn distance(number: u32, first: u32, near: u64) -> i128 {
    let off = number.wrapping_sub(first.wrapping_add(near as u32)) as i32;
    i128::from(near) + i128::from(off)
}

/// Lets only marked packets out to the machine. Its kernel would otherwise hear a reset for every
/// packet it sends while its connection has no socket here.
pub fn guard(machine: Ipv4Addr) -> Result<()> {
    const FWMARK: u16 = 10;
    let route = Netlink::open(libc::NETLINK_ROUTE)?;
    route.add(libc::RTM_NEWRULE, &rule((0, 0), libc::RT_TABLE_MAIN, 100, &[attr(FWMARK, &MARK.to_ne_bytes())]))?;
    route.add(libc::RTM_NEWRULE, &no_way_to(machine))
}

fn no_way_to(machine: Ipv4Addr) -> Vec<u8> {
    const DST: u16 = 1;
    rule((32, 0), 0, 200, &[attr(DST, &machine.octets())])
}

/// Takes that back. The machine is not there any more, and the next one that gets this address may be a client.
pub fn unguard(machine: Ipv4Addr) -> Result<()> {
    Netlink::open(libc::NETLINK_ROUTE)?.change(libc::RTM_DELRULE, 0, &no_way_to(machine))
}

/// Settings the gate relies on. A restored machine's clock is behind, so connections to it carry no
/// timestamps. The guard above would make the kernel doubt where the machine's packets come from. And a
/// connection may have to be built again on the ports of one that just ended.
pub fn settings() -> Result<()> {
    // Every client takes two descriptors. Without the right to more, the usual number has to do.
    for most in [1 << 20, 1 << 16] {
        let limit = libc::rlimit { rlim_cur: most, rlim_max: most };
        // SAFETY: `limit` outlives the call.
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } == 0 {
            break;
        }
    }
    std::fs::write("/proc/sys/net/ipv4/tcp_max_tw_buckets", "0")?;
    std::fs::write("/proc/sys/net/ipv4/tcp_timestamps", "0")?;
    for dir in std::fs::read_dir("/proc/sys/net/ipv4/conf")? {
        std::fs::write(dir?.path().join("rp_filter"), "0")?;
    }
    Ok(())
}

/// How many descriptors this process may have.
pub fn descriptors() -> u64 {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: the kernel fills `limit`.
    unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) };
    limit.rlim_cur
}

pub struct Poll(OwnedFd);

impl Poll {
    pub fn new() -> Result<Self> {
        // SAFETY: a fresh descriptor that nobody else owns.
        unsafe { Ok(Self(OwnedFd::from_raw_fd(check(libc::epoll_create1(libc::EPOLL_CLOEXEC))?))) }
    }

    /// Asks for `events` on `fd`, whether it is known already or not.
    pub fn watch(&self, fd: RawFd, token: u64, events: i32) -> Result<()> {
        let mut e = libc::epoll_event { events: events as u32, u64: token };
        // SAFETY: `e` outlives both calls.
        unsafe {
            match check(libc::epoll_ctl(self.0.as_raw_fd(), libc::EPOLL_CTL_MOD, fd, &mut e)) {
                Err(e2) if e2.raw_os_error() == Some(libc::ENOENT) => {
                    check(libc::epoll_ctl(self.0.as_raw_fd(), libc::EPOLL_CTL_ADD, fd, &mut e)).map(drop)
                }
                r => r.map(drop),
            }
        }
    }

    pub fn fd(&self) -> RawFd {
        self.0.as_raw_fd()
    }

    pub fn forget(&self, fd: RawFd) {
        // SAFETY: a plain call. It fails only if the descriptor is not there.
        unsafe { libc::epoll_ctl(self.0.as_raw_fd(), libc::EPOLL_CTL_DEL, fd, std::ptr::null_mut()) };
    }

    /// The same, but looks for this long first without going to sleep: waking a processor takes longer than most answers.
    pub fn watchful(&self, events: &mut [libc::epoll_event], ms: i32, spin: std::time::Duration) -> usize {
        let mut n = self.wait(events, 0);
        if n > 0 || ms == 0 {
            return n;
        }
        if !spin.is_zero() {
            let began = std::time::Instant::now();
            while began.elapsed() < spin {
                n = self.wait(events, 0);
                if n > 0 {
                    return n;
                }
            }
        }
        self.wait(events, ms)
    }

    pub fn wait(&self, events: &mut [libc::epoll_event], ms: i32) -> usize {
        // SAFETY: the slice is live and its length is given.
        unsafe { libc::epoll_wait(self.0.as_raw_fd(), events.as_mut_ptr(), events.len() as i32, ms) }.max(0) as usize
    }
}

/// Something one thread rings and another can wait for beside its sockets.
pub fn bell() -> Result<std::fs::File> {
    // SAFETY: a fresh descriptor that nobody else owns.
    unsafe { Ok(std::fs::File::from_raw_fd(check(libc::eventfd(0, libc::EFD_NONBLOCK | libc::EFD_CLOEXEC))?)) }
}

/// The address this host uses towards `to`.
pub fn address_towards(to: Ipv4Addr) -> Result<Ipv4Addr> {
    let fd = socket(libc::SOCK_DGRAM, 0)?;
    set(fd.as_raw_fd(), libc::SOL_SOCKET, libc::SO_MARK, &MARK)?;
    let to = Addr { ip: to, port: 9 }.raw();
    // SAFETY: `to` outlives the call. Connecting a datagram socket sends nothing.
    check(unsafe { libc::connect(fd.as_raw_fd(), (&to as *const libc::sockaddr_in).cast(), ADDR_LEN) })?;
    Ok(name(fd.as_raw_fd(), false)?.ip)
}

/// Has `work` done by a process of its own that goes on after this one, and keeps what came of it for as long as the
/// computer runs. Gives what it has to say.
pub fn stay<T>(work: impl FnOnce() -> std::result::Result<(T, String), String>) -> std::result::Result<String, String> {
    let words = |e: Error| e.to_string();
    let mut pipe = [0; 2];
    // SAFETY: there is room for two descriptors, and both are owned from here on.
    let (mut said, mut says) = unsafe {
        check(libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC)).map_err(words)?;
        (std::fs::File::from_raw_fd(pipe[0]), std::fs::File::from_raw_fd(pipe[1]))
    };
    // SAFETY: this process has one thread.
    if check(unsafe { libc::fork() }).map_err(words)? > 0 {
        drop(says);
        let mut all = String::new();
        std::io::Read::read_to_string(&mut said, &mut all).map_err(words)?;
        return match all.split_at_checked(1) {
            Some(("+", said)) => Ok(said.into()),
            Some((_, why)) => Err(why.into()),
            None => Err("it ended without a word".into()),
        };
    }
    drop(said);
    // If the memory runs out, this goes before the software that it is there for.
    let _ = std::fs::write("/proc/self/oom_score_adj", "1000");
    let done = work();
    let line = done.as_ref().map_or_else(|why| format!("-{why}"), |(_, said)| format!("+{said}"));
    let _ = std::io::Write::write_all(&mut says, line.as_bytes());
    // SAFETY: plain calls. Whoever started this may wait until nobody has its output open any more.
    unsafe {
        libc::setsid();
        let nothing = libc::open(c"/dev/null".as_ptr(), libc::O_RDWR);
        (0..3).for_each(|fd| _ = libc::dup2(nothing, fd));
    }
    drop(says);
    while done.is_ok() {
        // SAFETY: a plain call.
        unsafe { libc::pause() };
    }
    std::process::exit(1)
}

/// A copy of this process that works with the memory as it was when it began, while this one goes on.
pub struct Fork {
    pid: i32,
    said: std::fs::File,
}

impl Fork {
    /// Nothing is left open for the copy but `keep`: a connection ends only when nobody has it open.
    pub fn start(keep: &[RawFd], work: impl FnOnce() -> Result<u64>) -> Result<Self> {
        let mut pipe = [0; 2];
        // SAFETY: there is room for two descriptors, and both are owned from here on.
        let (said, says) = unsafe {
            check(libc::pipe2(pipe.as_mut_ptr(), libc::O_CLOEXEC))?;
            (std::fs::File::from_raw_fd(pipe[0]), std::fs::File::from_raw_fd(pipe[1]))
        };
        let parent = std::process::id();
        // SAFETY: the copy has one thread and takes no lock that another one could have held. It never
        // returns from here. The C library lets it allocate.
        let pid = check(unsafe { libc::fork() })?;
        if pid > 0 {
            return Ok(Self { pid, said });
        }
        let work = std::panic::AssertUnwindSafe(|| -> Result<()> {
            // SAFETY: plain calls. Whatever is closed is not used by the copy.
            unsafe {
                // It must not outlive the gate, since the next one writes to the same place.
                check(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL))?;
                if libc::getppid() as u32 != parent {
                    return Err(ErrorKind::BrokenPipe.into());
                }
                let mut keep = [keep, &[pipe[1]]].concat();
                keep.sort_unstable();
                let mut from = 3;
                for fd in keep {
                    if fd > from {
                        check(libc::syscall(libc::SYS_close_range, from, fd - 1, 0) as i32)?;
                    }
                    from = fd + 1;
                }
                check(libc::syscall(libc::SYS_close_range, from, u32::MAX, 0) as i32)?;
                libc::setpriority(libc::PRIO_PROCESS, 0, 10);
            }
            std::io::Write::write_all(&mut &says, &work()?.to_ne_bytes())
        });
        let done = matches!(std::panic::catch_unwind(work), Ok(Ok(())));
        // SAFETY: nothing of the copy has to be cleaned up.
        unsafe { libc::_exit(i32::from(!done)) }
    }

    /// Rings when the copy is done, or gone.
    pub fn bell(&self) -> RawFd {
        self.said.as_raw_fd()
    }

    /// What it has to say, unless it failed.
    pub fn end(self) -> Option<u64> {
        let mut said = [0; 8];
        std::io::Read::read_exact(&mut &self.said, &mut said).ok().map(|()| u64::from_ne_bytes(said))
    }
}

impl Drop for Fork {
    fn drop(&mut self) {
        // SAFETY: it is a child that nobody waited for yet.
        unsafe {
            libc::kill(self.pid, libc::SIGKILL);
            libc::waitpid(self.pid, std::ptr::null_mut(), 0);
        }
    }
}

/// Takes the file for this process and those that it splits into, if nobody has it.
pub fn take(file: &std::fs::File) -> Result<()> {
    // SAFETY: a plain call on an open file.
    check(unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) }).map(drop)
}

/// Two ends of a line between two processes. What is told on it comes in whole pieces, and may bring a descriptor.
pub fn line() -> Result<(OwnedFd, OwnedFd)> {
    let mut both = [0; 2];
    // SAFETY: there is room for two descriptors, and both are owned from here on.
    unsafe {
        check(libc::socketpair(libc::AF_UNIX, libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC, 0, both.as_mut_ptr()))?;
        Ok((OwnedFd::from_raw_fd(both[0]), OwnedFd::from_raw_fd(both[1])))
    }
}

pub type Words = [u64; 4];

/// Room for one descriptor beside a message.
#[repr(C, align(8))]
struct Beside([u8; 24]);

fn message(words: &mut libc::iovec, beside: &mut Beside) -> libc::msghdr {
    // SAFETY: all zeroes is a valid msghdr.
    let mut m: libc::msghdr = unsafe { zeroed() };
    (m.msg_iov, m.msg_iovlen) = (words, 1);
    (m.msg_control, m.msg_controllen) = (beside.0.as_mut_ptr().cast(), size_of::<Beside>() as _);
    m
}

pub fn tell(line: &OwnedFd, words: &Words, fd: Option<RawFd>) -> Result<()> {
    let mut beside = Beside([0; 24]);
    let mut what = libc::iovec { iov_base: words.as_ptr().cast_mut().cast(), iov_len: size_of::<Words>() };
    let mut m = message(&mut what, &mut beside);
    if let Some(fd) = fd {
        // SAFETY: there is room for one header and one descriptor behind it.
        unsafe {
            let head = libc::CMSG_FIRSTHDR(&m);
            (*head).cmsg_level = libc::SOL_SOCKET;
            (*head).cmsg_type = libc::SCM_RIGHTS;
            (*head).cmsg_len = libc::CMSG_LEN(size_of::<RawFd>() as u32) as _;
            std::ptr::write_unaligned(libc::CMSG_DATA(head).cast(), fd);
        }
    } else {
        (m.msg_control, m.msg_controllen) = (std::ptr::null_mut(), 0);
    }
    loop {
        // SAFETY: everything the message points to is live.
        match check(unsafe { libc::sendmsg(line.as_raw_fd(), &m, libc::MSG_NOSIGNAL) } as i32) {
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            r => return r.map(drop),
        }
    }
}

/// Waits for the next message. None if the other process is gone.
pub fn listen_to(line: &OwnedFd) -> Result<Option<(Words, Option<OwnedFd>)>> {
    let (mut words, mut beside) = (Words::default(), Beside([0; 24]));
    let mut what = libc::iovec { iov_base: words.as_mut_ptr().cast(), iov_len: size_of::<Words>() };
    let mut m = message(&mut what, &mut beside);
    loop {
        // SAFETY: everything the message points to is live. A descriptor that comes with it has no other owner here.
        unsafe {
            match check(libc::recvmsg(line.as_raw_fd(), &mut m, libc::MSG_CMSG_CLOEXEC) as i32) {
                // The second is said once, before what the other process still said.
                Err(e) if matches!(e.kind(), ErrorKind::Interrupted | ErrorKind::ConnectionReset) => {}
                Err(e) => return Err(e),
                Ok(0) => return Ok(None),
                Ok(_) => {
                    let head = libc::CMSG_FIRSTHDR(&m);
                    let brings = !head.is_null() && (*head).cmsg_type == libc::SCM_RIGHTS;
                    let fd = brings.then(|| OwnedFd::from_raw_fd(std::ptr::read_unaligned(libc::CMSG_DATA(head).cast())));
                    return Ok(Some((words, fd)));
                }
            }
        }
    }
}

/// Splits in two. The new process gets None, and dies with this one. Only for a process with one thread.
pub fn fork_with_us() -> Result<Option<i32>> {
    let parent = std::process::id();
    // SAFETY: there is one thread, so nobody holds a lock.
    let pid = check(unsafe { libc::fork() })?;
    if pid > 0 {
        return Ok(Some(pid));
    }
    // SAFETY: plain calls.
    unsafe {
        check(libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL))?;
        if libc::getppid() as u32 != parent {
            libc::_exit(1);
        }
    }
    Ok(None)
}

/// Waits until this child is gone. Says what it ended with, or None if it was killed.
pub fn wait_for(pid: i32) -> Result<Option<i32>> {
    let mut status = 0;
    loop {
        // SAFETY: the kernel writes one int.
        match check(unsafe { libc::waitpid(pid, &mut status, 0) }) {
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
            Ok(_) => return Ok(libc::WIFEXITED(status).then(|| libc::WEXITSTATUS(status))),
        }
    }
}
