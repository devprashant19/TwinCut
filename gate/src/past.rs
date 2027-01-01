//! What a log on disk tells: by it a gate goes on that was started again, and a copy of the machine can be brought to
//! any request of the past while the machine itself lives on.

use crate::core::{Core, Id, Kind, Lsn, Side, Turns};
use crate::io::Known;
use crate::journal::{self, Entry, Sink};
use crate::sys::{Ends, Fork};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Error, Result};
use std::path::Path;

/// The connections as each point knows them. A replay from an older point opens some again, with other ports and numbers.
pub type EndsAt = HashMap<String, HashMap<Id, Ends>>;

pub struct Past {
    pub core: Core,
    pub ends: HashMap<Id, Ends>,
    pub ends_at: EndsAt,
    /// By what the machine's kernel is known.
    pub kernel: Option<[u32; 2]>,
    /// What it takes to go on with the connections of clients and services.
    pub known: Known,
}

/// One thing that came in: a request, a piece of one, or what a service answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Input {
    pub lsn: Lsn,
    pub at: u64,
    pub id: Id,
    pub side: Side,
    pub port: u16,
    pub bytes: Vec<u8>,
}

impl Past {
    pub fn new(turns: Turns) -> Self {
        Self { core: Core::new(turns), ends: HashMap::new(), ends_at: HashMap::new(), kernel: None, known: Known::default() }
    }

    pub fn read(path: &Path, turns: Turns) -> Result<Self> {
        let mut past = Self::new(turns);
        journal::load(path, |e| past.recall(e))?;
        past.core.recalled();
        Ok(past)
    }

    fn recall(&mut self, e: Entry) {
        self.known.recall(&e);
        match &e {
            Entry::Ends { id, ends } => _ = self.ends.insert(*id, *ends),
            Entry::Point(p) if p.end.is_some() => _ = self.ends_at.insert(p.name.clone(), self.ends.clone()),
            Entry::Forget { name, .. } => _ = self.ends_at.remove(name),
            Entry::Kernel(by) => self.kernel = Some(*by),
            _ => {}
        }
        self.core.recall(e);
    }

    /// What came in between these two places, neither of them counted, after the oldest point.
    pub fn inputs(&self, after: Lsn, before: Lsn) -> impl Iterator<Item = Lsn> {
        let first = self.core.points.iter().filter_map(|p| p.end).min().unwrap_or(Lsn::MAX);
        let there = move |lsn: Lsn| lsn >= first && lsn > after && lsn < before;
        self.core.records().filter(move |(lsn, r)| there(*lsn) && matches!(r.kind, Kind::In { .. })).map(|(lsn, _)| lsn)
    }

    /// At most so many bytes of what came in there.
    pub fn input(&self, lsn: Lsn, most: u64) -> Option<Input> {
        let (_, r) = self.core.records().nth(lsn.checked_sub(self.core.first())? as usize)?;
        let Kind::In { from, to } = r.kind else { return None };
        let c = self.core.conns.get(&r.id)?;
        Some(Input { lsn, at: r.at, id: r.id, side: c.side, port: c.port, bytes: c.input.copy(from, to.min(from + most)) })
    }

    /// The newest point that was over by then.
    fn point_before(&self, lsn: Lsn) -> Option<String> {
        self.core.points.iter().rev().find(|p| p.end.is_some_and(|end| end <= lsn)).map(|p| p.name.clone())
    }

    /// A copy is to start from this point, however many newer ones there are.
    fn start_from(&mut self, name: &str) -> std::result::Result<(), String> {
        self.core.points.retain(|p| p.name == name);
        if self.core.points.is_empty() { Err(format!("there is no point {name}")) } else { Ok(()) }
    }

    /// Cuts everything off that a copy does not need to stop right before this input, or right before `begins` in it.
    /// Says from which point it has to start.
    pub fn end_before(&mut self, lsn: Lsn, begins: Option<u64>) -> std::result::Result<String, String> {
        self.core.end_before(lsn, begins)?;
        Ok(self.core.keep_newest().expect("one was old enough").name)
    }

    /// The same for the end of all there is.
    pub fn whole(&mut self) -> std::result::Result<String, String> {
        self.core.keep_newest().map(|p| p.name).ok_or("there is no point yet".into())
    }

    pub fn write(&self, path: &Path) -> Result<u64> {
        journal::write_all(&File::create(path)?, |put| snapshot(&self.core, &self.ends, &self.ends_at, self.kernel, put))
    }
}

/// Everything that is still needed. What is known of the connections at a point goes before it.
pub fn snapshot(core: &Core, ends: &HashMap<Id, Ends>, ends_at: &EndsAt, kernel: Option<[u32; 2]>, put: Sink) -> Result<()> {
    let known = |ends: &HashMap<Id, Ends>, put: Sink| {
        let mut known = ends.iter().filter(|(id, _)| core.conns.contains_key(id));
        known.try_for_each(|(id, e)| put(Entry::Ends { id: *id, ends: *e }))
    };
    core.snapshot(|e| {
        if let Entry::Point(p) = &e
            && let Some(ends) = ends_at.get(&p.name)
        {
            known(ends, put)?;
        }
        put(e)
    })?;
    known(ends, put)?;
    kernel.map_or(Ok(()), |by| put(Entry::Kernel(by)))
}

/// Which moment is meant.
pub enum Moment {
    /// Right before the last request that holds this.
    Before(Vec<u8>),
    /// Right before what came in at this place.
    At(Lsn),
    /// Right before the first thing that came in since this time in the log, if there was any.
    Since(u64),
    /// Once everything has been done.
    End,
}

/// Writes down what a copy needs to live up to this moment, and says so in one line of JSON. It starts from the newest
/// point that is old enough, or from this one.
pub fn slice(log: &Path, moment: Moment, from: Option<&str>, to: &Path) -> Result<String> {
    let mut past = beside(log)?;
    from.map_or(Ok(()), |name| past.start_from(name)).map_err(Error::other)?;
    let (end, now) = (past.core.end(), past.core.now());
    let place = match moment {
        Moment::Before(text) => {
            let found = Some(&text).filter(|t| !t.is_empty()).and_then(|t| past.core.find(t));
            Some(found.map(|(lsn, begins)| (lsn, Some(begins))).ok_or(Error::other("no request in the log holds that"))?)
        }
        Moment::At(lsn) => Some((lsn, None)),
        Moment::Since(at) => past.inputs(0, Lsn::MAX).find(|lsn| past.input(*lsn, 0).is_some_and(|i| i.at >= at)).map(|lsn| (lsn, None)),
        Moment::End => None,
    };
    let next = place.and_then(|(lsn, _)| past.input(lsn, SHOWN));
    let point = match place {
        Some((lsn, begins)) => past.end_before(lsn, begins),
        None => past.whole(),
    };
    let point = point.map_err(Error::other)?;
    let bytes = past.write(to)?;
    let next = next.map_or("null".into(), |i| i.to_json());
    Ok(format!("{{\"point\":{},\"next\":{next},\"end\":{end},\"now\":{now},\"bytes\":{bytes}}}", crate::control::quote(&point)))
}

/// How many things came in between two places, the first of them, and so many that are spread evenly over all of them.
/// With `to`, what a copy needs to live up to right before each of those is written down as well, in files that are
/// called that and a number.
pub fn inputs(log: &Path, after: Lsn, before: Lsn, pick: usize, to: Option<&Path>) -> Result<String> {
    let mut past = beside(log)?;
    let there: Vec<Lsn> = past.inputs(after, before).collect();
    let n = there.len();
    let picked: Vec<usize> = (1..=pick.min(n)).map(|i| if n <= pick { i - 1 } else { i * n / (pick + 1) }).collect();
    let tell = |i: usize| there.get(i).and_then(|lsn| past.input(*lsn, SHOWN)).map_or("null".into(), |i| i.to_json());
    let told: Vec<String> = picked.iter().map(|i| tell(*i)).collect();
    let first = tell(0);
    let mut points = Vec::new();
    for (i, k) in picked.iter().enumerate().take_while(|_| to.is_some()) {
        let point = past.point_before(there[*k]).ok_or(Error::other("every point is newer than that request"))?;
        points.push(crate::control::quote(&point));
        let mut to = to.expect("just seen").as_os_str().to_owned();
        to.push(i.to_string());
        // What is cut off for one is needed for the next. So each is cut in a copy of this process, which ends with it.
        let cut = Fork::start(&[], || {
            past.end_before(there[*k], None).map_err(Error::other)?;
            past.write(Path::new(&to))
        })?;
        cut.end().ok_or(Error::other(format!("{} was not written", to.display())))?;
    }
    Ok(format!("{{\"count\":{n},\"first\":{first},\"inputs\":[{}],\"points\":[{}]}}", told.join(","), points.join(",")))
}

/// Reads the log of a gate that is at work right here, and matters more.
fn beside(log: &Path) -> Result<Past> {
    let _ = std::fs::write("/proc/self/oom_score_adj", "1000");
    // SAFETY: it says how much this process matters to itself.
    unsafe { libc::setpriority(libc::PRIO_PROCESS, 0, 19) };
    Past::read(log, Turns::Free)
}

/// So many bytes of an input are shown.
const SHOWN: u64 = 400;

impl Input {
    fn to_json(&self) -> String {
        let (lsn, at, id, port) = (self.lsn, self.at, self.id, self.port);
        let from = if self.side == Side::Client { "client" } else { "service" };
        let text = crate::control::quote(&self.bytes.escape_ascii().to_string());
        format!("{{\"lsn\":{lsn},\"at\":{at},\"connection\":{id},\"from\":\"{from}\",\"port\":{port},\"text\":{text}}}")
    }
}
