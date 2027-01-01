use std::path::PathBuf;
use std::process::ExitCode;
use twincut_gate::core::{Cover, Turns};
use twincut_gate::hold::{self, Given};
use twincut_gate::io::{Config, Gate};
use twincut_gate::key::Key;
use twincut_gate::mask::{self, Mask, Seal};
use twincut_gate::met;
use twincut_gate::past::{self, Moment, Past};
use twincut_gate::sys::{self, Addr};

const USAGE: &str = "\
twincut-gate: brings an old point of a machine up to date behind its open connections

  twincut-gate run --machine IP --listen ADDRESS:PORT[=PORT] [options]
      --service ADDRESS:PORT=ADDRESS:PORT  where the machine reaches a service, and the service
      --turns strict|queued|free  one client request at a time (default); as many as there are, in an order that
                              software with one thread takes them in again; or all at once
      --patience MS           how long a request may keep the turn without an answer (1000)
      --excuse WHAT           output that may differ in a replay: http-date, postgres-key, or
                              TEXT*LENGTH for LENGTH bytes after TEXT; only for what nobody sends back
      --cover PORT            hold all that the machine says at this port, or to the service behind it, until
                              it is in a point: for answers that no copy could say again
      --cover-opening PORT[=N]  only the first N answers of each connection (4), as for TLS and passwords
      --log FILE              keep the log on disk as well, and the connections when the gate's process dies
      --sync                  and wait for the disk before passing anything on
      --mirror ADDRESS:PORT   send the log to this mirror, and wait for it before passing anything on; or
                              none, to be told of one later
      --key FILE              32 random bytes that the gate and its mirror share, and nobody else has
      --resume                go on from the log after the gate was lost; on another machine, from the
                              mirror's, in place of the gate that sent it
      --met FILE              there is no log yet, and the machine was in use before: take up the connections in this file,
                              which names the point on its first line. Or with --inside, those that it had then
      --hold MIB              how much of the log to keep for the points (128); beyond that the oldest go
      --control SOCKET        where to take commands (/run/twincut-gate.sock)
      --probe-timeout MS      how long a restored machine may take to answer (15000)
      --stall MS              how long a replay may stand still (10000)
      --silence S             how long a client or service may be gone without a word (60)
      --inside POINT          this runs in a copy from that point, and plays the log to it: see `slice`
      --paced                 at the original pace
  twincut-gate mirror --listen ADDRESS:PORT --log FILE --key FILE
      keeps the log of a gate on another machine, for the next gate. It has no word for anybody who does not have the key
  twincut-gate shut --listen ADDRESS:PORT [--service ...] [--machine IP]
      keeps this machine from saying anything at the ports of a gate with a mirror, until it runs, and to that machine
  twincut-gate ctl [--control SOCKET] COMMAND
      status | watch | mark-begin POINT | mark-end POINT | forget POINT | lost [KEEPER]
      restored POINT [paced] [at ADDRESS] [by KEEPER]
      expect ADDRESS [by KEEPER] (before a copy is put there)
      follow POINT at ADDRESS [by KEEPER] (a copy that does everything again beside the machine)
      take-over [by KEEPER] (the machine is lost, and that copy takes its place) | leave [by KEEPER]
      change-over MS [by KEEPER] (the machine lives, and makes way for that copy once it has said every byte that the
        machine has; points newer than the one it came from go. If it does not get there in time, it is given up)
      rewind HEX | rewind at PLACE (to right before the last request that holds these bytes, or what came in there)
      pin POINT SECONDS (nobody can have it forgotten until then)
      mirror ADDRESS:PORT|none [by KEEPER] (only once nobody can take over from the one it had)
      ask WORDS (something that only the keeper at work can do: it is in `status`) | did NUMBER [HEX] [by KEEPER] (and why not)
      hold KEEPER (for 3 s, unless another has it) | release KEEPER | quit
  twincut-gate mask --as ADDRESS --own ADDRESS --gate ADDRESS [--met FILE] [--open] | --off
      inside that copy: it goes on as the machine at the first address, while the network knows it by its own;
      it reaches nobody but the gate, or anybody with --open, once it is the machine. The file has the connections
      that it had before there was a gate
  twincut-gate halt [--ports PORT[,PORT]] --for SECONDS | go-on
      inside a machine that is in use: lets nothing in or out for so long, and says who is connected at these ports, so that
      a point can be taken for a gate that steps in front of it. Once more, without ports: from now on for so long
  twincut-gate slice --log FILE --to FILE [--before HEX | --at PLACE | --since MS] [--from POINT]
      writes down what a copy needs to live up to right before a request, or up to the end, and from which point: the
      newest one that is old enough, unless it is told.
      `run --inside POINT --log FILE` in such a copy, with the other options as they are here, plays that to it. It is
      cut off from the network, and stands there in the end as the machine did
  twincut-gate inputs --log FILE [--after PLACE] [--below PLACE] [--pick N [--to FILE]]
      how many things came in between two places in the log, and N of them that are spread evenly over all; with --to
      also a slice for each, in FILE0, FILE1 and so on
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("run") => configure(&args[1..]).and_then(run),
        Some("shut") => configure(&args[1..]).and_then(shut),
        Some("mirror") => mirror(&args[1..]),
        Some("ctl") => ctl(&args[1..]),
        Some("mask") if args[1..] == ["--off"] => change(mask::take_off),
        Some("mask") => put_on(&args[1..]),
        Some("halt") => halt(&args[1..]),
        Some("go-on") => change(mask::go_on),
        Some("slice") => slice(&args[1..]),
        Some("inputs") => inputs(&args[1..]),
        _ => Err(USAGE.into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(why) => {
            eprintln!("{why}");
            ExitCode::FAILURE
        }
    }
}

/// Where in the log a copy that this runs in begins, and whether it lives at the original pace.
type Inside = Option<(String, bool)>;

fn configure(args: &[String]) -> Result<(Config, Inside), String> {
    let mut config = Config {
        machine: [0, 0, 0, 0].into(),
        listen: Vec::new(),
        services: Vec::new(),
        turns: Turns::Strict { patience: 1000 },
        excuses: Vec::new(),
        covers: Vec::new(),
        control: "/run/twincut-gate.sock".into(),
        log: None,
        sync: false,
        mirror: None,
        key: None,
        resume: false,
        met: None,
        probe_timeout: 15_000,
        stall: 10_000,
        silence: 60,
        limit: 128 << 20,
        inside: None,
        short: None,
    };
    let (mut patience, mut turns) = (1000, "strict");
    let (mut inside, mut paced) = (None, false);
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        let mut value = || args.next().map(String::as_str).ok_or(format!("{flag} needs a value"));
        let number = |s: &str| s.parse::<u64>().map_err(|e| format!("{s}: {e}"));
        let port = |s: &str| s.parse::<u16>().map_err(|e| format!("{flag} {s}: {e}"));
        match flag.as_str() {
            "--machine" => config.machine = value()?.parse().map_err(|e| format!("--machine: {e}"))?,
            "--listen" => {
                let v = value()?;
                let (at, port) = v.split_once('=').map_or((v, None), |(at, port)| (at, Some(port)));
                let at: Addr = at.parse()?;
                config.listen.push((at, port.map_or(Ok(at.port), |p| p.parse()).map_err(|e| format!("{v}: {e}"))?));
            }
            "--service" => {
                let v = value()?;
                let (at, to) = v.split_once('=').ok_or(format!("{v} is not ADDRESS:PORT=ADDRESS:PORT"))?;
                config.services.push((at.parse()?, to.parse()?));
            }
            "--turns" => {
                turns = value()?;
                if !["strict", "queued", "free"].contains(&turns) {
                    return Err(format!("--turns {turns}: strict, queued or free"));
                }
            }
            "--patience" => patience = number(value()?)?,
            "--excuse" => config.excuses.push(value()?.parse()?),
            "--cover" => config.covers.push(Cover { port: port(value()?)?, answers: None }),
            "--cover-opening" => {
                let v = value()?;
                let (at, n) = v.split_once('=').unwrap_or((v, "4"));
                let answers = n.parse().ok().filter(|n| *n > 0).ok_or(format!("--cover-opening {v}: how many answers?"))?;
                config.covers.push(Cover { port: port(at)?, answers: Some(answers) });
            }
            "--log" => config.log = Some(PathBuf::from(value()?)),
            "--sync" => config.sync = true,
            "--mirror" => {
                config.mirror = Some(match value()? {
                    "none" => None,
                    at => Some(at.parse()?),
                })
            }
            "--key" => config.key = Some(key(value()?)?),
            "--resume" => config.resume = true,
            "--met" => config.met = Some(value()?.into()),
            "--inside" => inside = Some(value()?.to_owned()),
            "--paced" => paced = true,
            "--control" => config.control = value()?.into(),
            "--probe-timeout" => config.probe_timeout = number(value()?)?,
            "--hold" => config.limit = number(value()?)?.max(1) << 20,
            "--stall" => config.stall = number(value()?)?,
            "--silence" => {
                config.silence = value()?.parse().ok().filter(|s| (1..=30_000).contains(s)).ok_or("--silence: 1 to 30000 seconds")?
            }
            other => return Err(format!("{other}?\n\n{USAGE}")),
        }
    }
    config.turns = match turns {
        "queued" if !config.services.is_empty() => {
            return Err("--turns queued: what a service answers would race with what clients ask, so there can be no --service".into());
        }
        "queued" => Turns::Queued { patience },
        "free" => Turns::Free,
        _ => Turns::Strict { patience },
    };
    if (config.resume || config.met.is_some() || inside.is_some() || config.mirror.is_some()) && config.log.is_none() {
        return Err("--resume, --met, --inside and --mirror need --log".into());
    }
    if config.mirror.is_some() && config.key.is_none() {
        return Err("--mirror needs --key".into());
    }
    if config.listen.is_empty() {
        return Err(USAGE.into());
    }
    Ok((config, inside.map(|point| (point, paced))))
}

fn run((config, inside): (Config, Inside)) -> Result<(), String> {
    if config.machine.is_unspecified() {
        return Err(USAGE.into());
    }
    match inside {
        Some((point, paced)) => play(config, &point, paced),
        None => hold::run(config),
    }
}

fn shut((config, _): (Config, Inside)) -> Result<(), String> {
    // A copy may speak before the gate runs as well.
    let guard = || if config.machine.is_unspecified() { Ok(()) } else { sys::guard(config.machine) };
    let done = sys::settings().and_then(|()| guard()).and_then(|()| hold::shut(&config.listen, &config.services));
    done.map(drop).map_err(|e| format!("twincut-gate: {e}"))
}

/// The file is named here and not what is in it: everybody on a machine sees how a program was started.
fn key(file: &str) -> Result<Key, String> {
    Key::read(file.as_ref()).map_err(|e| format!("twincut-gate: --key {file}: {e}"))
}

fn mirror(args: &[String]) -> Result<(), String> {
    let [listen, at, log, file, with, secret] = args else { return Err(USAGE.into()) };
    if listen != "--listen" || log != "--log" || with != "--key" {
        return Err(USAGE.into());
    }
    twincut_gate::mirror::serve(at.parse()?, file.into(), key(secret)?).map_err(|e| format!("twincut-gate: {e}"))
}

/// Plays the log to the copy that this runs in. The connections stay open, so something of this stays there.
fn play(mut config: Config, point: &str, paced: bool) -> Result<(), String> {
    let said = sys::stay(|| {
        let past = Past::read(config.log.as_ref().expect("it was asked for"), config.turns).map_err(|e| e.to_string())?;
        let gate = past.ends.values().next().map_or(config.listen[0].0.ip, |e| e.us.ip);
        config.inside = Some(gate);
        let met = config.met.as_ref().map_or(Ok(Vec::new()), |file| met::read(file)).map_err(|e| e.to_string())?;
        Seal { face: config.machine, gate, met }.put_on().map_err(|e| e.to_string())?;
        let given = Given::new(&config).map_err(|e| e.to_string())?;
        let mut gate = Gate::after(past, config, given).map_err(|e| e.to_string())?;
        gate.play(point, paced).map(|said| (gate, said))
    })?;
    println!("{said}");
    Ok(())
}

fn slice(args: &[String]) -> Result<(), String> {
    let (mut log, mut to, mut moment, mut from) = (None, None, Moment::End, None);
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        let value = args.next().ok_or(format!("{flag} needs a value"))?;
        let number = || value.parse::<u64>().map_err(|e| format!("{flag} {value}: {e}"));
        match flag.as_str() {
            "--log" => log = Some(PathBuf::from(value)),
            "--to" => to = Some(PathBuf::from(value)),
            "--before" => moment = Moment::Before(twincut_gate::control::bytes(value).ok_or(format!("{value} is not hexadecimal"))?),
            "--at" => moment = Moment::At(number()?),
            "--since" => moment = Moment::Since(number()?),
            "--from" => from = Some(value.as_str()),
            _ => return Err(USAGE.into()),
        }
    }
    let (Some(log), Some(to)) = (log, to) else { return Err(USAGE.into()) };
    println!("{}", past::slice(&log, moment, from, &to).map_err(|e| e.to_string())?);
    Ok(())
}

fn inputs(args: &[String]) -> Result<(), String> {
    let (mut log, mut to, mut after, mut below, mut pick) = (None, None, 0, u64::MAX, 1);
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        let value = args.next().ok_or(format!("{flag} needs a value"))?;
        let number = || value.parse::<u64>().map_err(|e| format!("{flag} {value}: {e}"));
        match flag.as_str() {
            "--log" => log = Some(PathBuf::from(value)),
            "--to" => to = Some(PathBuf::from(value)),
            "--after" => after = number()?,
            "--below" => below = number()?,
            "--pick" => pick = number()? as usize,
            _ => return Err(USAGE.into()),
        }
    }
    println!("{}", past::inputs(&log.ok_or(USAGE)?, after, below, pick, to.as_deref()).map_err(|e| e.to_string())?);
    Ok(())
}

fn put_on(args: &[String]) -> Result<(), String> {
    let mut m = Mask { face: [0; 4].into(), own: [0; 4].into(), gate: [0; 4].into(), open: false, met: Vec::new() };
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        let to = match flag.as_str() {
            "--open" => {
                m.open = true;
                continue;
            }
            "--met" => {
                let file = args.next().ok_or("--met needs a file")?;
                m.met = met::read(file.as_ref()).map_err(|e| format!("twincut-gate: {file}: {e}"))?;
                continue;
            }
            "--as" => &mut m.face,
            "--own" => &mut m.own,
            "--gate" => &mut m.gate,
            other => return Err(format!("{other}?\n\n{USAGE}")),
        };
        *to = args.next().and_then(|a| a.parse().ok()).ok_or(format!("{flag} needs an address"))?;
    }
    if [m.face, m.own, m.gate].iter().any(|a| a.is_unspecified()) {
        return Err(USAGE.into());
    }
    m.put_on().map_err(|e| format!("twincut-gate: {e}"))
}

/// Halts the machine that this runs in. It goes on by itself after that time, if nobody is there any more who would say so.
fn halt(args: &[String]) -> Result<(), String> {
    let (ports, seconds) = match args {
        [flag, ports, until, seconds] if flag == "--ports" && until == "--for" => (Some(ports), seconds),
        [until, seconds] if until == "--for" => (None, seconds),
        _ => return Err(USAGE.into()),
    };
    let failed = |e: std::io::Error| format!("twincut-gate: {e}");
    let long = std::time::Duration::from_secs(seconds.parse().map_err(|e| format!("--for {seconds}: {e}"))?);
    let Some(ports) = ports else { return mask::stop(long).map_err(failed) };
    let ports = ports.split(',').map(|p| p.parse().map_err(|e| format!("{p}: {e}"))).collect::<Result<Vec<u16>, String>>()?;
    let halted = met::halt(&ports, long).map_err(|e| {
        let _ = mask::go_on();
        failed(e)
    })?;
    println!("{}", halted.to_json());
    Ok(())
}

fn change(how: fn() -> std::io::Result<()>) -> Result<(), String> {
    how().map_err(|e| format!("twincut-gate: {e}"))
}

fn ctl(args: &[String]) -> Result<(), String> {
    let (socket, words) = match args {
        [flag, socket, words @ ..] if flag == "--control" => (socket.as_str(), words),
        words => ("/run/twincut-gate.sock", words),
    };
    if words == ["watch"] {
        return watch(socket);
    }
    let answer = twincut_gate::control::send(socket.as_ref(), &words.join(" "))?;
    print!("{answer}");
    if answer.starts_with("{\"error\"") { Err(String::new()) } else { Ok(()) }
}

/// Prints the status whenever the state changes, until the gate or the reader is gone.
fn watch(socket: &str) -> Result<(), String> {
    use std::io::Write;
    // Also when something begins to wait for a point: whoever takes them can take one at once.
    let waits = |status: &str| !status.contains(",\"held\":0,");
    let state = |status: &str| status.split(",\"connections\"").next().map(|state| (state.to_owned(), waits(status)));
    let mut last = None;
    loop {
        let status = twincut_gate::control::send(socket.as_ref(), "status")?;
        let now = state(&status);
        if now != last {
            let mut out = std::io::stdout().lock();
            out.write_all(status.as_bytes()).and_then(|()| out.flush()).map_err(|e| e.to_string())?;
            last = now;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}
