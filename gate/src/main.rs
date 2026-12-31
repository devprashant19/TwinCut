use std::path::PathBuf;
use std::process::ExitCode;
use twincut_gate::core::{Cover, Turns};
use twincut_gate::io::{Config, Gate};
use twincut_gate::mask::Mask;
use twincut_gate::sys::Addr;

const USAGE: &str = "\
twincut-gate: brings an old point of a machine up to date behind its open connections

  twincut-gate run --machine IP --listen ADDRESS:PORT[=PORT] [options]
      --service ADDRESS:PORT=ADDRESS:PORT  where the machine reaches a service, and the service
      --turns strict|free     one client request at a time (default), or all at once
      --patience MS           how long a request may keep the turn without an answer (1000)
      --excuse WHAT           output that may differ in a replay: http-date, postgres-key, or
                              TEXT*LENGTH for LENGTH bytes after TEXT; only for what nobody sends back
      --cover PORT            hold all that the machine says at this port, or to the service behind it, until
                              it is in a point: for answers that no copy could say again
      --cover-opening PORT[=N]  only the first N answers of each connection (4), as for TLS and passwords
      --log FILE              keep the log on disk as well
      --sync                  and wait for the disk before passing anything on
      --resume                go on from the log after the gate was lost
      --hold MIB              how much of the log to keep for the points (128); beyond that the oldest go
      --control SOCKET        where to take commands (/run/twincut-gate.sock)
      --probe-timeout MS      how long a restored machine may take to answer (15000)
      --stall MS              how long a replay may stand still (10000)
      --silence S             how long a client or service may be gone without a word (60)
  twincut-gate ctl [--control SOCKET] COMMAND
      status | watch | mark-begin POINT | mark-end POINT | forget POINT | lost [KEEPER]
      restored POINT [paced] [at ADDRESS] [by KEEPER]
      expect ADDRESS [by KEEPER] (before a copy is put there)
      follow POINT at ADDRESS [by KEEPER] (a copy that does everything again beside the machine)
      take-over [by KEEPER] (the machine is lost, and that copy takes its place) | leave [by KEEPER]
      rewind HEX (to right before the last request that holds these bytes)
      hold KEEPER (for 3 s, unless another has it) | release KEEPER | quit
  twincut-gate mask --as ADDRESS --own ADDRESS --gate ADDRESS [--open]
      inside that copy: it goes on as the machine at the first address, while the network knows it by its own;
      it reaches nobody but the gate, or anybody with --open, once it is the machine
";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some("run") => run(&args[1..]),
        Some("ctl") => ctl(&args[1..]),
        Some("mask") => mask(&args[1..]),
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

fn run(args: &[String]) -> Result<(), String> {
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
        resume: false,
        probe_timeout: 15_000,
        stall: 10_000,
        silence: 60,
        limit: 128 << 20,
    };
    let (mut patience, mut free) = (1000, false);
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
                free = match value()? {
                    "free" => true,
                    "strict" => false,
                    other => return Err(format!("--turns {other}: strict or free")),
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
            "--resume" => config.resume = true,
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
    if config.machine.is_unspecified() || config.listen.is_empty() {
        return Err(USAGE.into());
    }
    config.turns = if free { Turns::Free } else { Turns::Strict { patience } };
    if config.resume && config.log.is_none() {
        return Err("--resume needs --log".into());
    }
    Gate::new(config).and_then(|mut gate| gate.run()).map_err(|e| format!("twincut-gate: {e}"))
}

fn mask(args: &[String]) -> Result<(), String> {
    let mut m = Mask { face: [0; 4].into(), own: [0; 4].into(), gate: [0; 4].into(), open: false };
    let mut args = args.iter();
    while let Some(flag) = args.next() {
        let to = match flag.as_str() {
            "--open" => {
                m.open = true;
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
