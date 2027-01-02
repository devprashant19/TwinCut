//! The control socket: one command per connection, one line of JSON back.

use crate::sys::Addr;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::Ipv4Addr;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Status,
    MarkBegin(String),
    MarkEnd(String),
    Forget(String),
    /// Somebody needs this point for so many seconds. Until then nobody can have it forgotten.
    Pin(String, u64),
    /// A keeper is at work, or stays at it. While one is, no other can call the machine lost.
    Hold(String),
    Release(String),
    Lost(Option<String>),
    Rewind(Vec<u8>),
    /// The same for what came in at a place in the log.
    RewindAt(u64),
    Restored {
        point: String,
        paced: bool,
        /// Where the copy is, if not where the machine was at first.
        at: Option<Ipv4Addr>,
        keeper: Option<String>,
    },
    /// A copy will be at this address. Until the gate has asked it, its system hears nothing from the gate's own.
    Expect {
        at: Ipv4Addr,
        keeper: Option<String>,
    },
    /// A copy from this point runs at another address, and does everything again beside the machine.
    Follow {
        point: String,
        at: Ipv4Addr,
        keeper: Option<String>,
    },
    /// The machine is lost, and the second one takes its place.
    TakeOver(Option<String>),
    /// The machine lives, and the second one is to take its place once it is even with it, at most so many
    /// milliseconds from now. Points that are newer than the one it came from go with the first machine.
    ChangeOver {
        within: u64,
        keeper: Option<String>,
    },
    /// Somebody wants something of the keeper that is at work, and the gate passes it on.
    Ask(String),
    /// It was done, or why not.
    Did {
        number: u64,
        why: Option<String>,
        keeper: Option<String>,
    },
    /// The second machine is given up.
    Leave(Option<String>),
    /// The machine that is to have the log as well from now on, or none.
    Mirror {
        at: Option<Addr>,
        keeper: Option<String>,
    },
    Spin(u64),
    Quit,
}

pub fn parse(line: &str) -> Result<Command, String> {
    let words: Vec<&str> = line.split_whitespace().collect();
    Ok(match words[..] {
        ["status"] => Command::Status,
        ["mark-begin", p] => Command::MarkBegin(p.into()),
        ["mark-end", p] => Command::MarkEnd(p.into()),
        ["forget", p] => Command::Forget(p.into()),
        ["pin", p, seconds] => Command::Pin(p.into(), seconds.parse().map_err(|e| format!("{seconds}: {e}"))?),
        ["hold", keeper] => Command::Hold(keeper.into()),
        ["release", keeper] => Command::Release(keeper.into()),
        ["lost"] => Command::Lost(None),
        ["lost", keeper] => Command::Lost(Some(keeper.into())),
        ["rewind", "at", place] => Command::RewindAt(place.parse().map_err(|e| format!("{place}: {e}"))?),
        ["rewind", hex] => Command::Rewind(bytes(hex).ok_or(format!("{hex} is not hexadecimal"))?),
        ["restored", p, ref rest @ ..] => {
            let (paced, rest) = rest.split_first().filter(|(w, _)| **w == "paced").map_or((false, rest), |(_, rest)| (true, rest));
            let (at, keeper) = rest_of(rest).ok_or(format!("not a command: {}", line.trim()))?;
            Command::Restored { point: p.into(), paced, at, keeper }
        }
        ["mirror", at, ref rest @ ..] if let Some((None, keeper)) = rest_of(rest) => {
            Command::Mirror { at: if at == "none" { None } else { Some(at.parse()?) }, keeper }
        }
        ["expect", ref rest @ ..] if let Some((Some(at), keeper)) = rest_of(&[&["at"], rest].concat()) => Command::Expect { at, keeper },
        ["follow", p, ref rest @ ..] => match rest_of(rest) {
            Some((Some(at), keeper)) => Command::Follow { point: p.into(), at, keeper },
            _ => return Err(format!("not a command: {}", line.trim())),
        },
        ["take-over", ref rest @ ..] if let Some((None, keeper)) = rest_of(rest) => Command::TakeOver(keeper),
        ["change-over", within, ref rest @ ..] if let Some((None, keeper)) = rest_of(rest) => {
            Command::ChangeOver { within: within.parse().map_err(|e| format!("{within}: {e}"))?, keeper }
        }
        ["leave", ref rest @ ..] if let Some((None, keeper)) = rest_of(rest) => Command::Leave(keeper),
        ["ask", ref rest @ ..] if !rest.is_empty() => Command::Ask(rest.join(" ")),
        ["did", number, ref rest @ ..] => {
            let (why, rest) = rest.split_first().filter(|(w, _)| **w != "by").map_or((None, rest), |(hex, rest)| (Some(*hex), rest));
            let why = why.map(|hex| bytes(hex).ok_or(format!("{hex} is not hexadecimal"))).transpose()?;
            let Some((None, keeper)) = rest_of(rest) else { return Err(format!("not a command: {}", line.trim())) };
            let number = number.parse().map_err(|e| format!("{number}: {e}"))?;
            Command::Did { number, why: why.map(|w| String::from_utf8_lossy(&w).into()), keeper }
        }
        ["spin", us] => Command::Spin(us.parse().map_err(|e| format!("{us}: {e}"))?),
        ["quit"] => Command::Quit,
        _ => return Err(format!("not a command: {}", line.trim())),
    })
}

/// Where, and by whom: `[at ADDRESS] [by KEEPER]`.
fn rest_of(words: &[&str]) -> Option<(Option<Ipv4Addr>, Option<String>)> {
    let (at, words) = match words {
        ["at", at, rest @ ..] => (Some(at.parse().ok()?), rest),
        rest => (None, rest),
    };
    match words {
        [] => Some((at, None)),
        ["by", keeper] => Some((at, Some((*keeper).into()))),
        _ => None,
    }
}

pub fn bytes(hex: &str) -> Option<Vec<u8>> {
    let pairs = hex.as_bytes().chunks(2);
    pairs.map(|p| std::str::from_utf8(p).ok().filter(|p| p.len() == 2).and_then(|p| u8::from_str_radix(p, 16).ok())).collect()
}

pub fn read(stream: &UnixStream) -> Result<Command, String> {
    // The gate has one thread, so a caller that says nothing may not hold it up.
    stream.set_nonblocking(false).and_then(|()| stream.set_read_timeout(Some(Duration::from_millis(100)))).map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(stream.take(4096)).read_line(&mut line).map_err(|e| e.to_string())?;
    parse(&line)
}

pub fn answer(mut stream: &UnixStream, result: Result<String, String>) {
    let line = result.unwrap_or_else(|why| format!("{{\"error\":{}}}", quote(&why)));
    // The caller may be gone. The command was carried out all the same.
    let _ = stream.write_all((line + "\n").as_bytes());
}

pub fn quote(s: &str) -> String {
    let mut q = String::from("\"");
    for c in s.chars() {
        match c {
            '"' | '\\' => q.extend(['\\', c]),
            c if c < ' ' => q += &format!("\\u{:04x}", c as u32),
            c => q.push(c),
        }
    }
    q + "\""
}

/// The caller's side.
pub fn send(socket: &Path, command: &str) -> Result<String, String> {
    let mut s = UnixStream::connect(socket).map_err(|e| format!("{}: {e}", socket.display()))?;
    s.write_all((command.to_owned() + "\n").as_bytes()).map_err(|e| e.to_string())?;
    let mut line = String::new();
    s.read_to_string(&mut line).map_err(|e| e.to_string())?;
    Ok(line)
}
