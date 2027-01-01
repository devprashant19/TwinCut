//! Which machine has all that clients were told. When the gate's own machine starts again, the end of the log may be gone
//! with that, and the machine behind it is the one place that still has everything. So the next gate goes on with that
//! one, if its kernel is still the same. A copy that is just being brought back has the same kernel and the same address,
//! so this is gone from the disk before one of those hears anything.

use std::fs::File;
use std::io::{Error, ErrorKind, Result, Write};
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::thread::JoinHandle;

/// Where it is, and by what its kernel is known.
pub type Machine = (Ipv4Addr, [u32; 2]);

pub struct Standing {
    path: PathBuf,
    is: Option<Machine>,
    /// Clients do not wait for the disk.
    writes: Option<JoinHandle<Result<()>>>,
    /// The last time it could not be written, so the disk may say something else.
    failed: bool,
}

impl Standing {
    pub fn new(log: &Path) -> Self {
        Self { path: path(log), is: read(log), writes: None, failed: false }
    }

    pub fn set(&mut self, is: Option<Machine>) {
        if self.is == is {
            return;
        }
        self.is = is;
        let (path, before) = (self.path.clone(), self.writes.take());
        self.writes = Some(std::thread::spawn(move || {
            let _ = before.map(JoinHandle::join);
            write(&path, is)
        }));
    }

    /// Waits until the disk has it. What could not be written is tried once more.
    pub fn settle(&mut self) -> Result<()> {
        let died = |_| Err(Error::other("the thread that writes down where the machine is has died"));
        let done = self.writes.take().map_or(Ok(()), |w| w.join().unwrap_or_else(died));
        self.failed |= done.is_err();
        if self.failed {
            write(&self.path, self.is)?;
            self.failed = false;
        }
        Ok(())
    }
}

fn path(log: &Path) -> PathBuf {
    log.with_extension("machine")
}

/// Nothing if no machine is known to have everything, also when nobody can say.
pub fn read(log: &Path) -> Option<Machine> {
    let text = std::fs::read_to_string(path(log)).ok()?;
    let [ip, a, b] = text.split_whitespace().collect::<Vec<_>>().try_into().ok()?;
    Some((ip.parse().ok()?, [a.parse().ok()?, b.parse().ok()?]))
}

fn write(path: &Path, is: Option<Machine>) -> Result<()> {
    if let Some((ip, [a, b])) = is {
        let new = path.with_extension("machine-new");
        let mut file = File::create(&new)?;
        file.write_all(format!("{ip} {a} {b}\n").as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&new, path)?;
    } else if let Err(e) = std::fs::remove_file(path)
        && e.kind() != ErrorKind::NotFound
    {
        return Err(e);
    }
    crate::sys::sync_dir(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_said_last_is_what_the_next_gate_reads() {
        let dir = std::env::temp_dir().join(format!("gate-standing-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("log");
        let it = (Ipv4Addr::new(10, 0, 0, 7), [5, u32::MAX]);
        let mut standing = Standing::new(&log);
        assert_eq!(read(&log), None);
        standing.set(Some(it));
        standing.settle().unwrap();
        assert_eq!(read(&log), Some(it));
        for _ in 0..20 {
            standing.set(None);
            standing.set(Some(it));
        }
        standing.set(None);
        standing.settle().unwrap();
        assert_eq!(read(&log), None);
        // The next gate knows what the last one wrote, and takes it back.
        standing.set(Some(it));
        standing.settle().unwrap();
        let mut next = Standing::new(&log);
        next.set(None);
        next.settle().unwrap();
        assert_eq!(read(&log), None);
        // What could not be written is not taken for written the next time.
        std::fs::create_dir(path(&log)).unwrap();
        next.set(Some(it));
        assert!(next.settle().is_err());
        next.set(Some(it));
        assert!(next.settle().is_err());
        std::fs::remove_dir(path(&log)).unwrap();
        next.settle().unwrap();
        assert_eq!(read(&log), Some(it));
        std::fs::write(path(&log), "10.0.0.7 5").unwrap();
        assert_eq!(read(&log), None, "half of it says nothing");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
