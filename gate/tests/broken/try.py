#!/usr/bin/env python3
"""Breaks the gate, one rule at a time, and requires that a test notices.

    gate/tests/broken/try.py [NAME ...]            tries these patches, or all of them
    gate/tests/broken/try.py --part 1/4            tries every fourth, from the first on
    gate/tests/broken/try.py --build NAME PATH     builds the gate that NAME breaks, for live/controls.ts

Each *.patch here breaks one rule. It says which rule in its first line, and in `net:` which tests of
../net/run.py are to look at it besides those of cargo. Those in `root:` need the packet rules of a cluster, which most
kernels give to nobody but root: `sudo` runs them, or what $AS_ROOT names. A patch that no test notices is a hole in the
tests.
"""
import os, re, shutil, signal, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
GATE = os.path.abspath(HERE + "/../..")
TARGET = GATE + "/target/broken"
# The model runs fewer worlds than usual. What a patch breaks shows in most of them, or it is a case for rules.rs.
SEEDS = int(os.environ.get("SEEDS", 60))
TRIES = 3
QUICK = ["--config", "profile.release.lto=false", "--config", "profile.release.codegen-units=16", "--config", "profile.release.opt-level=2"]
AS_ROOT = os.environ.get("AS_ROOT", "sudo -n").split()
JOBS = ["-j", os.environ.get("JOBS", str(min(6, os.cpu_count() or 1)))]

def cargo(where, *words, seconds=600, **env):
    return subprocess.run(["timeout", "-k", "5", str(seconds), "cargo", *words, *JOBS], cwd=where, env={**os.environ, "CARGO_TARGET_DIR": TARGET, **env}, capture_output=True, text=True)

def read(name):
    with open(f"{HERE}/{name}.patch") as f: text = f.read()
    tests = {who: names.split() for who, names in re.findall(r"^(net|root): (.*)$", text, re.M)}
    return text.split("\n", 1)[0], tests

def put_right(copy):
    """The sources as they are, in a folder that stays the same, so that cargo builds only what changed."""
    for part in ("src", "tests"):
        shutil.rmtree(f"{copy}/{part}", ignore_errors=True)
        shutil.copytree(f"{GATE}/{part}", f"{copy}/{part}", copy_function=shutil.copy, ignore=shutil.ignore_patterns("broken", "net", "__pycache__"))
    for file in ("Cargo.toml", "Cargo.lock"): shutil.copy(f"{GATE}/{file}", copy)

def break_it(copy, name):
    put_right(copy)
    r = subprocess.run(["patch", "-p1", "--no-backup-if-mismatch", "-i", f"{HERE}/{name}.patch"], cwd=copy, capture_output=True, text=True)
    if r.returncode: sys.exit(f"{name} does not fit the code any more:\n{r.stdout}{r.stderr}")

why = ""
def by_cargo(copy):
    """The tests of cargo that fail."""
    built = cargo(copy, "test", "--release", "--locked", "--no-run", *QUICK)
    if built.returncode: sys.exit(f"it does not build:\n{built.stderr[-3000:]}")
    global why
    failed, why = [], ""
    # The models come last: with some broken gates they never end. That is noticed as well.
    for some, seconds, seeds in ((["--lib", "--bins", "--test", "rules"], 60, 0), (["--test", "model"], 90, SEEDS), (["--test", "queued"], 90, 50 * SEEDS)):
        r = cargo(copy, "test", "--release", "--locked", "--no-fail-fast", *some, *QUICK, seconds=seconds, SEEDS=str(seeds))
        here = re.findall(r"^test (\S+) \.\.\. FAILED", r.stdout, re.M)
        if r.returncode in (124, 137): here.append("(it goes on for ever)")
        if r.returncode and not here: sys.exit(f"cargo test ended with {r.returncode}:\n{r.stderr[-3000:]}")
        why += "".join(re.findall(r"^---- \S+ stdout ----\n.*?(?=^----|^failures:)", r.stdout, re.M | re.S))[:3000]
        failed += here
    return failed

def by_net(tests):
    """The tests on real TCP that fail, with the gate that was built last."""
    return [f"{who} {x}" for who, names in tests.items() if names for x in on_tcp(names, AS_ROOT if who == "root" else [])]

def on_tcp(names, by):
    with tempfile.TemporaryFile("w+") as out:
        gate = f"GATE={TARGET}/release/twincut-gate"
        run = subprocess.Popen(["timeout", "-k", "5", "450", *by, "env", gate, "python3", os.path.abspath(HERE + "/../net/run.py"), *names], stdout=out, stderr=out, start_new_session=True)
        run.wait()
        # A broken gate may outlive its test.
        try: os.killpg(run.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError): pass
        out.seek(0); said = out.read()
    if "failed" not in said: return ["(run.py did not end)"]
    global why
    why += "\n".join(re.findall(r"^FAIL .*(?:\n .*)*", said, re.M))
    return re.findall(r"^FAIL (\w+)", said, re.M)

def build(name, to):
    with tempfile.TemporaryDirectory(prefix="broken-") as copy:
        break_it(copy, name)
        # As `pnpm gate` does it, since it runs in a machine that has no libraries.
        r = cargo(copy, "build", "--release", "--locked", RUSTFLAGS="-C target-feature=+crt-static", CARGO_TARGET_DIR=TARGET + "/static")
        if r.returncode: sys.exit(r.stderr[-3000:])
    os.makedirs(os.path.dirname(os.path.abspath(to)), exist_ok=True)
    shutil.copy(TARGET + "/static/release/twincut-gate", to)

def every(): return sorted(f[:-6] for f in os.listdir(HERE) if f.endswith(".patch"))

def main(names):
    holes = []
    with tempfile.TemporaryDirectory(prefix="broken-") as copy:
        every_one = {who: sorted({t for name in names for t in read(name)[1].get(who, [])}) for who in ("net", "root")}
        def as_it_is(): put_right(copy); return by_cargo(copy) + by_net(every_one)
        failed = as_it_is()
        if failed: sys.exit(f"the gate as it is fails {', '.join(failed)}, so these tests say nothing of a broken one\n{why}")
        print(f"The gate as it is passes. {len(names)} broken ones:", flush=True)
        for name in names:
            began = time.time(); rule, tests = read(name); break_it(copy, name)
            noticed, tries = by_cargo(copy) + by_net(tests), 1
            # On real TCP some faults show only when two things meet, and on a busy machine they may not.
            while not noticed and tests and tries < TRIES: noticed, tries = by_net(tests), tries + 1
            if not noticed: holes.append(name)
            more = f" and {len(noticed) - 4} more" if len(noticed) > 4 else ""
            print(f"{'ok  ' if noticed else 'HOLE'} {name}: {rule}\n       noticed by {', '.join(noticed[:4]) + more if noticed else 'NOBODY'}{f' at try {tries}' if tries > 1 else ''} [{time.time() - began:.0f} s]", flush=True)
        # A machine that ran out of room or time meanwhile fails every gate. That would look like tests that notice.
        failed = as_it_is()
        if failed: sys.exit(f"the gate as it is fails {', '.join(failed)} by now, so nothing above counts\n{why}")
    print(f"{len(names) - len(holes)} of {len(names)} were noticed" + (f". Not: {', '.join(holes)}" if holes else ""))
    sys.exit(len(holes) > 0)

if __name__ == "__main__":
    if sys.argv[1:2] == ["--build"] and len(sys.argv) == 4: build(*sys.argv[2:])
    elif sys.argv[1:2] == ["--part"] and len(sys.argv) == 3:
        part, of = map(int, sys.argv[2].split("/")); main(every()[part - 1::of])
    elif any(a.startswith("-") for a in sys.argv[1:]): sys.exit(__doc__)
    else: main(sys.argv[1:] or every())
