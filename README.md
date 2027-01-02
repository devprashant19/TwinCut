# TwinCut

A Virtax machine dies. An older copy of it takes over, and all that its clients see is a pause.

You run Redis, Postgres or something of your own in one machine, and it is lost with its memory and its disk. The usual way back is the last point: every write since then is gone, and every connection breaks. TwinCut starts from the same point and brings it up to the last byte. The software is not changed and knows nothing of it.

This is one client that counts in a Redis with nothing on disk, on one connection, while we crash the machine's kernel. The times are seconds:

<!-- tried -->
```
41.935  client    112
41.986  client    113
42.011  operator  echo c > /proc/sysrq-trigger
42.038  client    114
42.563  keeper    LOST: the machine does not answer
43.258  client    115
43.263  keeper    BACK from redis-mydd8w57-2, 2.8 s old, 689 ms after the loss was noticed: 598 bytes fed again, 240 compared
43.345  client    116
43.397  client    117
```
<!-- /tried -->

[The film](https://youtu.be/btfH-LEOsMs) (3 minutes) · [Live demo](https://twin-cut.vercel.app) · [X post](https://x.com/devprashant19/status/2139000433477865940) · [X post 2](https://x.com/devprashant19/status/2139339367047180442?s=20) · [All results](docs/results.md) · [How it works](docs/how-it-works.md) · [What we saw of Virtax](docs/virtax-notes.md)

## What we did to it

Eight clients that never connect again write to Redis while we take something away from under them. Then a program that shares no code with the rest reads what each of them was told, and looks for a write that is gone, a number that two of them got, or an answer that cannot be true.

<!-- summary -->
| What was lost | Times | Half were back within | Writes told | Gone | Doubled | Connections broken | Longest wait |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [The machine: kernel panic, reset, hypervisor killed, removed](docs/results.md#killed-in-four-ways) | 12 | 1.4 s | 68,156 | 0 | 0 | 0 | 1.8 s |
| [The same, 300 times in a row](docs/results.md#killed-in-four-ways) | 300 | 1.2 s | 239,694 | 0 | 0 | 0 | 1.7 s |
| [The machine, with a second one in step (`--standby`)](docs/results.md#with-a-second-machine) | 12 | 0.2 s | 65,945 | 0 | 0 | 0 | 0.1 s |
| [The machine, with many requests in it at once (`--turns queued`)](docs/results.md#many-requests-at-once) | 12 | 1.0 s | 21,150 | 0 | 0 | 0 | 1.2 s |
| [The whole worker of the machine, killed or cut off](docs/results.md#the-whole-worker-gone) | 6 | 2.0 s | 43,637 | 0 | 0 | 0 | 2.0 s |
| [The same, with a second machine on another worker](docs/results.md#the-whole-worker-gone) | 6 | 0.7 s | 56,677 | 0 | 0 | 0 | 2.5 s |
| [The worker of the gate, with the log on another one (`--mirror`)](docs/results.md#the-gates-worker-gone) | 6 | 26.2 s | 156,519 | 0 | 0 | 0 | 30.5 s |
| [The server of the machine cut off (12 times), or the machine alone removed (8), on servers that are really apart](docs/results.md#on-separate-servers) | 20 | 4.2 s | 101,043 | 0 | 0 | 0 | 8.2 s |
| [The server of the gate, on servers that are really apart (`--mirror`)](docs/results.md#on-separate-servers) | 9 | 29.2 s | 116,967 | 0 | 0 | 0 | 33.3 s |
| [Either of two workers that all of TwinCut is on (`--in-cluster`)](docs/results.md#nobody-outside) | 6 | 26.7 s | 68,951 | 0 | 0 | 0 | 32.1 s |
| *For comparison: the machine, and an ordinary restore of the last point* | 12 |  | 73,223 | 18,609 | 18,609 | 88 | 2.0 s |
<!-- /summary -->

A worker is a container on one computer here, with an address, a disk and a Virtax of its own. Only on the separate servers each one is a computer.

It also came back with [Postgres in the middle of transactions, and with a shop that charges each card once](docs/results.md#a-shop-and-postgres), with [nine kinds of server](docs/results.md#nine-kinds-of-server), and after [parts of TwinCut itself were killed](docs/results.md#parts-of-twincut-killed). Take [one of its safeguards](docs/results.md#without-one-of-the-safeguards) out, and the same losses do harm: clients are told something wrong, or good copies are refused and they wait.

Nobody has to believe the table. What the clients wrote down is in [`evidence/live`](evidence/live), and this judges it once more on your own computer, with nothing but Python. Where a run has no history, its file or the checker says so.

```sh
python3 proof/check.py evidence/live/
```

## Try it

On a fresh Linux server with `/dev/kvm`, Node 22, pnpm and Rust, and with `sudo`, `curl`, `jq`, `iptables` and an SSH server, which Ubuntu calls `openssh-server`. The first script installs Virtax, so do not use a server you care about. It ends with a line that says where the cluster is. Run that line too.

```sh
./live/install.sh
pnpm install && pnpm --filter '@twincut/cli...' build && pnpm gate
pnpm tsx live/tour.ts counting
```

The last one does what is shown at the top. It goes on to kill the machine in two more ways, and then with a request that crashes Redis.

On a cluster of your own, `VIRTAX_API` and `VIRTAX_API_KEY` say which one. To keep a machine that runs there:

```sh
pnpm twincut keep redis --port 6379
```

It prints an address, and clients connect there. Now kill the machine in any way you like. With `--in-place` the gate takes the address that the machine has, and clients that are connected already stay connected. With `--in-cluster` the command ends at once, and two machines in the cluster go on with it. [More to try](docs/try.md) has a machine to begin with, the runs from the table above, a cluster of three workers on one server, and what works without Virtax.

## How it works

```mermaid
flowchart LR
  C[Clients] <--> G
  subgraph gate machine
    G[Gate] --- L[(Log)]
  end
  G <--> M[Your machine]
  G <--> S[Services it calls]
  K[Keeper] -->|points, copies, events| V[Virtax]
  K --> G
```

A **gate** stands in front of the machine and writes down every byte that goes in and out, in one order. A **keeper** takes a point every so often. When the machine is lost:

1. The keeper starts a copy from the newest point. The copy's memory holds the connections as they were when the point was taken.
2. The gate has to learn how far that was. It sends a byte outside the window on each connection, and the copy's kernel answers with the two numbers that say what it has received and what it has sent.
3. The gate builds its own ends of those connections again from the numbers (`TCP_REPAIR`), and feeds the copy only what it has not seen.
4. The copy says again what the machine said before. The gate compares each byte with the log and passes none of it on. An input is given only after all output that came before it.
5. At the end of the log the copy is where the machine was. The gate joins it to the clients, who never lost their connections.

If one byte differs, or one too many is said, the gate stops and tries an older point. No client gets an answer from a copy that contradicted an earlier one.

What took most of the work:

- **A crashed machine can look alive.** After a kernel panic Virtax has the machine running again in under a second, empty, at the same address. The gate knows a kernel by the secret in its TCP sequence numbers, and lets nothing new through before it has seen that the kernel is still the same one ([`pulse.rs`](gate/src/pulse.rs)).
- **A copy has to take requests in the same order.** With one request at a time that is easy and slow. `--turns queued` lets in as many as there are clients, by a rule about what Linux does with a server that waits in `epoll` ([`queue.rs`](gate/src/core/queue.rs)).
- **Calls to other services.** The copy makes its calls again. The gate answers those from the log, so a card is charged once.
- **A request that kills the machine kills the copy too.** The gate leaves out a request that waited for its answer each time, and tries again. Such a copy has to say every byte that anyone was ever told, and to stay alive after that. Only then is the request gone, and its client loses its connection.
- **Random numbers and clocks** come out differently in a copy. With `--cover` such an answer waits until a point holds it, so no copy ever has to make it again.
- **The machine may be in use already.** With `--in-place` a gate steps in between it and its clients at the machine's own address, and no open connection breaks. It asks both kernels how far they are and begins its log there ([`met.rs`](gate/src/met.rs)).
- **The gate can die too.** When its process does, the next one has the same connections. With `--mirror` that holds for its whole worker: another machine has the log, and no client is told that something arrived before that one has it ([`acks.rs`](gate/src/acks.rs)). Nobody gets that log who does not have the gate's key ([`mirror.rs`](gate/src/mirror.rs)).

[How it works](docs/how-it-works.md) has the rest, and why each step is safe.

## What else a log and points are good for

| | |
| --- | --- |
| `keep --standby` | A second machine does everything again beside the first one, on another worker, and takes over within a second |
| `scene redis --before TEXT` | The machine as it was right before a request, in a network of its own that reaches nobody. The one that everybody uses goes on |
| `bisect redis -- CHECK` | Finds the one request that broke something, by letting copies live up to one moment after the other |
| `audit redis -- COMMAND` | Finds out whether somebody changed the machine from inside, where no request shows it, and between which two points |
| `heal redis -- COMMAND` | Undoes that, and nothing else: all that clients wrote since stays, and so do their connections |
| `rewind redis --before FLUSHALL` | The machine itself goes back to right before a request |

## What it uses of Virtax

| | |
| --- | --- |
| Points of a running machine | Memory, disks and open sockets of one moment, without a stop. A disk backup has no sockets and no half-done requests, so none of this would work with one |
| Machines made from points | A copy from any kept point, with the network, egress rules and mounts of the lost one. A second machine, a scene and each look of a `bisect` are such copies as well |
| Disk copies | A point can be used again when a copy fails, because the copy never writes to the point's own disks |
| The shared pool, and a say in where a machine goes | Machine, gate, second machine and mirror are on different workers, as long as there are enough that are near each other. A copy starts on any that is left |
| Networks | A scene has one of its own, with nobody else in it and no way out. With `--in-place` the address and the names of a machine go to the gate, and back to the machine in the end |
| Events, streamed exec, files | How the keeper hears of a loss, reads the gate's state as it changes, and installs the gate |
| Labels | All that a keeper has to know is in the cluster. If it dies in the middle of a recovery, another one goes on |
| Secrets, restarts, rules for what goes out, moves of a running machine | With `--in-cluster` two machines on different workers are the keepers. Each can open connections to the API's addresses and to nothing else, and each sees to it that the other is there. They hold a key that can do all that its owner can, so give them one of their own |

[What we saw of Virtax](docs/virtax-notes.md) says what we learned about it on the way, including three upstream issues we filed on `boxd-sh/virtax`:

- [CPU feature mismatches on point copies](https://github.com/boxd-sh/virtax/issues/3367) — a copy of a point is placed on a worker lacking required CPUID features and retried 5 times in ~100 s rather than being placed elsewhere or rejected after the first failure.
- [Dead first worker blocking `image.oci` disks](https://github.com/boxd-sh/virtax/issues/3368) — while the lowest-named worker is dead, new disks from an image wait silently without routing to a live worker or reporting the blocker in disk state.
- [Unchanged machine phase after kernel panics and resets](https://github.com/boxd-sh/virtax/issues/3369) — after a reset inside the VM, `phase` stays `running` and `ended` stays empty, giving external watchers no start count or timestamp beside `phase`.

## What it does not do

- **It costs throughput.** Every byte goes through the gate. With strict turns, the default, one client's request is in the machine at a time. `--turns queued` lets in many, for software with one thread and `epoll`, such as Redis, Valkey or Node.js, on a machine with one processor. `--turns free` lets them race, and then a copy may be refused:

<!-- price -->
| Requests per second, Redis | straight to Redis | through the gate | `--turns queued` | `--turns free` |
| --- | ---: | ---: | ---: | ---: |
| 1 connection | 13,643 | 6,406 | 6,450 | 6,406 |
| 8 connections | 34,783 | 10,400 | 14,881 | 14,728 |
| 50 connections | 36,832 | 10,582 | 15,723 | 16,420 |
| 8 connections, 16 requests at a time | 512,821 | 150,376 | 202,020 | 206,186 |
<!-- /price -->

  [All figures](docs/results.md#what-it-costs), also for a server on which it is worse.
- **With strict turns a request that takes long holds the others up**, for up to a second (`--patience`). After that they may race. So may the requests behind an answer that has begun and is still being made, such as a long stream. If a race then ends another way in the copy, the copy is refused.
- **Randomness and clocks need `--cover` or `--excuse`.** Without them, a recovery is refused if a client was told such an answer since the point: TLS in the machine, session keys, `now()`, what is left of a time to live. An answer that is covered waits for the next point, for some 100 ms or more. Most such answers on a port that you did not name are noticed and refused. One that falls into the moment of a capture may not be.
- **When every point is refused, clients go on waiting.** Nobody is told anything wrong, but nobody gets an answer either, and it stays so until you choose. `keep --try-again` tries all points once more, `rewind` goes back to before a request, and `start-over` goes back to the newest point the ordinary way, and what came after it is gone. Clients also wait while no worker has room for a copy, or while the gate's disk is full, or when the machine is lost while the cluster's API is away.
- **A machine that you stop or remove is brought back**, since Virtax does not say who stopped it. `unkeep` it first. One that you pause or hibernate is left alone.
- **What the gate was made with stays.** Ports, turns, covers, memory and the like are fixed. `keep` with other values names the difference and changes nothing.
- **Only a machine that is lost, or in which nothing listens any more at one of its ports, is brought back.** When something in the machine holds the port and starts a crashed program again, its clients see what they would see without TwinCut.
- **Clients connect to the gate.** Without `--in-place`, an ingress or a name that pointed at the machine has to point there. With it, clients wait once while the gate steps in, connections that the machine made itself begin anew, later clients seem to come from 192.0.0.8, and it does not go together with `--service`. New connections are let in one after the other at each port.
- **Outgoing connections have to go through the gate** (`--service`). The machine makes others again after a loss. UDP and IPv6 are not covered.
- **What it writes down is not encrypted.** The log has all that clients sent and were told, on the disk of the gate's machine and with `--mirror` on that of another one, and goes from one to the other as it is. Who can read those disks or that network can read it. Nobody else is given it: the gate and its mirror [prove to each other](docs/how-it-works.md#who-may-talk-to-what) that they have the same key.
- **One machine with one network, made from a container image.** After the first loss it runs on a disk of the keeper's. The disk it was first made with stays, and you can remove it.
- **Points of a machine that writes to its disk fill the storage pool**, some 128 MiB each, and only the removal of the machine and its disk gives that back ([why](docs/how-it-works.md#the-keeper)). With one every 30 seconds, a pool of 64 GiB has room for some two and a half hours before points become rarer. Use `--every` and a pool that fit.
- **A point has to be there.** A machine lost before its first point is ready is lost. TwinCut leaves it as it is, for you to look at. The same holds while it moves more than the gate can remember, some 64 MB in a second with the default size ([how much is kept](docs/how-it-works.md#how-much-is-kept)).
- **Without `--mirror`, connections break when the gate's machine is lost.** If that machine starts again, the gate goes on with its log when it was made with `--sync`. Otherwise it begins a new one in front of the machine, which has all that clients were told ([how](docs/how-it-works.md#when-the-gate-is-lost)). If both were lost at once without `--sync`, it says so and brings nothing back. When the gate's worker is gone for good, so is its log. The machine runs on, and `keep` with the same `--port` puts a new gate in front of it, at the old address. When both are gone for good, `start-over` goes back to the newest point.

## What is new

This repository was started during the hackathon, on 29 December 2026, and all of its code has come since then.

- **First, on 29 and 30 December:** the [experiment](experiment/README.md), with its console and the scripts that run it on rented servers. It showed what goes wrong when machines are restored from points of different moments.
- **Then, from 30 December on:** the gate, the keeper, the `twincut` commands, the second machine and the mirror, the checker, and the tests on Virtax with all that they saved.

A restore brings a machine back as it was at the point. What TwinCut adds is the way from there to the last byte, while the clients hold on to the connections they had: it learns from the copy's own kernel what is missing, feeds it only that, and lets nobody hear the copy before every byte it repeats has been compared. The software in the machine, its kernel and Virtax stay as they are.

## What is in here

| | |
| --- | --- |
| [`gate/`](gate) | The gate, in Rust. `libc` is its only dependency |
| [`packages/keeper/`](packages/keeper) | The keeper, a library over the Virtax SDK |
| [`apps/cli/`](apps/cli) | `twincut keep`, `status`, `scene`, `bisect`, `audit`, `heal`, `rewind`, `start-over`, `unkeep` |
| [`live/`](live) | The tests on Virtax. [They run](.github/workflows/live.yml) whenever the gate, the keeper or the tests change on `main`. The one with 300 losses and the one on [separate servers](.github/workflows/servers.yml) are started by hand |
| [`proof/`](proof) | The clients that write down what they are told, the form in which that is kept, and the checker. It needs Python alone, and [spoiled histories](proof/test_check.py) test it |
| [`evidence/`](evidence/live) | What those tests saved. All figures come from here |
| [`apps/web/`](apps/web) | The site |
| [`docs/`](docs) | [How it works](docs/how-it-works.md), [all results](docs/results.md), [more to try](docs/try.md), [what we saw of Virtax](docs/virtax-notes.md) |
| [`experiment/`](experiment/README.md) | The first part of the project: what goes wrong when machines that talk to each other are restored from points of different moments. Nothing above needs it, except that the site shows its results |

The gate's decisions are in [`core.rs`](gate/src/core.rs), which does no input or output. Four kinds of test look at it:

- [`model.rs`](gate/tests/model.rs) and [`queued.rs`](gate/tests/queued.rs) run it in random worlds with thousands of deaths, and check that every client was told the truth.
- [`run.py`](gate/tests/net/run.py) does it with real sockets in network namespaces.
- [`broken/`](gate/tests/broken) has a patch for each rule of the gate that breaks it, and one of the tests above has to notice.
- [`live/`](live) does it on Virtax.

## License

Apache License 2.0, see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
