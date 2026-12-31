# TwinCut

A machine dies. An older copy of it takes over, and all that its clients see is a pause.

You run Redis, Postgres or something of your own in one Virtax machine, and it is lost with its memory and its disk. The usual way back is the last point: every write since then is gone, and every connection breaks. TwinCut starts from the same point and brings it up to the last byte. Clients keep the connections they have. They wait for a few seconds, and see no error.

The software in the machine is not changed and knows nothing of it. Nothing is installed in the machine.

## What happened when we killed machines

<!-- redis -->
Redis with nothing on disk, eight clients under load, killed 12 times in turn by: kernel panic, hypervisor killed, removed, reset. Both columns start from points of the same kind, taken every four seconds.

|  | TwinCut | An ordinary restore |
| --- | ---: | ---: |
| Times the machine was lost | 12 | 12 |
| Writes that clients were told of | 134,443 | 230,230 |
| Values of a shared counter that they were told | 61,112 | 104,654 |
| of those, gone afterwards | **0** | 14,824 |
| given to two clients | **0** | 14,824 |
| Connections broken | **0** of 8 | 88, all 8 at a time |
| Longest wait for an answer | 2.8 s | 2.1 s |

The machine was away for 0.6 to 2.3 s, and the points it came back from were 1.3 to 4.1 s old. The copies went through the log 4 times as fast as it was written, so the wait grows with the age of the point. More was written in the other column because no gate stood in the way ([what it costs](#what-it-does-not-do)).
<!-- /redis -->

The same with other software:

<!-- other -->
- **A shop in Node.js that keeps its orders in memory and calls a payment service**: 6 losses, 2,165 orders confirmed, 2,165 cards charged, 0 charged twice, 0 orders gone.
- **Postgres 17 under pgbench, eight clients in the middle of transactions** (`pgbench -N`: without the updates that wait for each other):

|  | Losses | Transactions pgbench counted | Rows in the history table | Clients cut off | Away for | Transactions per second | without the gate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `--turns strict` | 4 | 4,308 | 4,308 | 0 | 2.3 to 3.9 s | 175 | 973 |
| `--turns free` | 4 | 8,388 | 8,388 | 0 | 2.6 to 4.3 s | 451 | 1,838 |

A transaction that had made a temporary table before the first loss was still open after the last one, and committed.
<!-- /other -->

And with the parts of TwinCut itself:

<!-- broken -->
| What was killed | Clients | Writes told | Gone | Doubled | Longest wait |
| --- | --- | ---: | ---: | ---: | ---: |
| the copy dies while it is brought up to date | never connect again | 28,245 | 0 | 0 | 2.3 s |
| a request crashes the software, and its copy too | never connect again | 25,971 | 0 | 0 | 3.7 s |
| the keeper dies during a recovery, and another goes on | never connect again | 24,434 | 0 | 0 | 4.8 s |
| the keeper dies together with the machine, and a second one stands by | never connect again | 26,362 | 0 | 0 | 3.2 s |
| the gate's process dies | connect again | 29,513 | 0 | 0 | 0.9 s |
| the gate's process and the machine die together | connect again | 28,860 | 0 | 0 | 1.9 s |
| the gate's machine dies, with --sync | connect again | 12,283 | 0 | 0 | 7.5 s |
<!-- /broken -->

With the whole worker gone:

<!-- workers -->
A Virtax cluster of 3 workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

| What happened to the worker | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| killed | one | three | 7.8 s | 4.9 s old |
| cut off from the network | three | one | 13.9 s | 1.4 s old |
| killed | one | three | 12.3 s | 2.7 s old |
| cut off from the network | three | one | 11.0 s | 1.4 s old |
| killed | one | three | 15.6 s | 2.3 s old |
| cut off from the network | three | one | 6.5 s | 3.4 s old |

Eight clients that never connect again were told of 119,122 writes: 0 gone, 0 doubled, 0 connections broken. Nearly all of the wait is Virtax making sure. It lets nobody remove a machine from a silent worker before it calls that worker dead, after 15 s in this cluster and 30 s unless you say otherwise. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client.
<!-- /workers -->

And back to a moment that no point holds:

<!-- rewind -->
- **Redis after `FLUSHALL`**: 3,000 keys, then 1 that was written since. After `twincut rewind`, 3,000 again, in 0.5 s.
<!-- /rewind -->

<!-- from -->
Every figure on this page is from [run 52883692752](https://github.com/devprashant19/TwinCut/actions/runs/52883692752), [run 52869496202](https://github.com/devprashant19/TwinCut/actions/runs/52869496202), on servers that were installed for it. What the Redis clients wrote down was judged by [`proof/check.py`](proof/check.py), which shares no code with the rest. [`live/report.ts`](live/report.ts) writes the figures here from the files in [`evidence/live`](evidence/live).
<!-- /from -->

## Try it

On a machine of your cluster (`VIRTAX_API` and `VIRTAX_API_KEY` say which one):

```sh
pnpm install && pnpm --filter '@twincut/cli...' build && pnpm gate    # Node 22 and Rust
pnpm twincut keep redis --port 6379
```

It prints an address. Clients connect there. Then kill the machine in any way you like. This is what `keep` said when a kernel was made to panic:

<!-- said -->
```
point redis-myaxhnoc-2
LOST: the machine does not answer
BACK from redis-myaxhnoc-2, 4.2 s old: 910 bytes fed again, 360 compared, away for 1468 ms
```
<!-- /said -->

If somebody deletes everything, go back to right before that request. This one breaks the connections, because clients were told of things that are gone now:

```sh
pnpm twincut rewind redis --before FLUSHALL
```

To repeat the runs above on a fresh server with `/dev/kvm` (the script installs Virtax, so do not use a server you care about):

```sh
./live/install.sh
pnpm tsx live/rounds.ts 12      # also: plain.ts, orders.ts, postgres.ts, faults.ts, rewind.ts, speed.ts
```

The runs with three workers need only one server too. [`live/cluster.sh`](live/cluster.sh) makes each node a container with an address, a disk and a system of its own, and gives them a shared pool over NVMe/TCP:

```sh
./live/cluster.sh up
pnpm tsx live/workers.ts 4
```

Without Virtax, `python3 gate/tests/net/run.py` runs the gate against a small server on the TCP of your own kernel, in namespaces that need no root. It takes about three minutes.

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

A **gate** stands in front of the machine and writes down every byte that goes in and out, in one order. A **keeper** takes a point every so often (`--every`, 30 seconds if you do not say). When the machine is lost:

1. The keeper starts a copy from the newest point, at the same address. The copy's memory holds the connections as they were when the point was taken.
2. The gate has to learn how far that was. It sends a byte outside the window on each connection, and the copy's kernel answers with the two numbers that say what it has received and what it has sent.
3. The gate builds its own ends of those connections again from the numbers (`TCP_REPAIR`), and feeds the copy only what it has not seen.
4. The copy says again what the machine said before. The gate compares each byte with the log and passes none of it on. An input is given only after all output that came before it.
5. At the end of the log the copy is where the machine was. The gate joins it to the clients, who never lost their connections.

If one byte differs, or one too many is said, the gate stops and tries an older point. No client gets an answer from a copy that contradicted an earlier one.

Three problems took most of the work:

- **A crashed machine can look alive.** After a kernel panic Virtax has the machine running again in under a second, empty, at the same address. The gate knows a kernel by the secret in its TCP sequence numbers, and lets nothing new through before it has seen that the kernel is still the same one ([`pulse.rs`](gate/src/pulse.rs)).
- **Calls to other services.** The copy makes its calls again. The gate answers those from the log, so a card is charged once.
- **A request that kills the machine kills the copy too.** When the copy dies as well, the gate leaves out a request that waited for its answer each time, and tries again. Such a copy has to say every byte that anyone was ever told, and to stay alive after that. Only then is the request gone, and its client loses its connection.

[How it works](docs/how-it-works.md) has the rest: where a point lies in the log, what the gate does when it is lost itself, and why each step is safe.

## What it uses of Virtax

| | |
| --- | --- |
| Points of a running machine | Memory, disks and open sockets of one moment, without a stop. A disk backup has no sockets and no half-done requests, so none of this would work with one. |
| Machines made from points | A copy from any kept point, at the address, network, egress rules and mounts of the lost one |
| Disk copies | A point can be used again when a copy fails, because the copy never writes to the point's own disks |
| The shared pool, and a say in where a machine goes | The keeper puts the gate on another worker than the machine. When a worker is lost, a copy starts on one that is left |
| Events, streamed exec, files | How the keeper hears of a loss, reads the gate's state as it changes, and installs the gate |
| Labels | All that a keeper has to know is in the cluster. If it dies in the middle of a recovery, another one goes on. A second keeper can stand by |

## What it does not do

- **One request at a time.** So that a copy does the same as the machine did, the gate lets one client's request in and waits until its answer begins, for up to a second (`--patience`). One that takes longer, or that gets no answer, like a blocking read, holds the others up for that second. After it they may race. That costs throughput:

<!-- cost -->
| Requests per second | straight to Redis | through the gate | `--turns free` | `--sync` |
| --- | ---: | ---: | ---: | ---: |
| 1 connection | 5,690 | 2,375 | 2,367 | 414 |
| 8 connections | 13,541 | 2,775 | 5,822 | 1,283 |
| 50 connections | 14,937 | 2,566 | 7,120 | 1,095 |
| 8 connections, 16 requests at a time | 200,000 | 41,322 | 81,633 | 20,387 |

Each figure is the middle one of 3 rounds, on a virtual server with two cores of an AMD EPYC 7763 for everything. The processor matters much: on an Intel Xeon Platinum 8573C ([run 52883692752](https://github.com/devprashant19/TwinCut/actions/runs/52883692752)), eight connections had 738 through the gate and 4,387 with free turns, of 29,499. One connection waits 0.38 ms for an answer instead of 0.16 ms.
<!-- /cost -->

- `--turns free` lets requests race. The gate then refuses a recovery when the race ends another way. In the simulated world of our tests, where everything races all the time, that is nearly always. On Virtax it was not: <!-- refusals -->
it came back 8 times out of 8: 105,221 writes told, 0 lost, 0 doubled.
<!-- /refusals -->
- **Output made of fresh randomness is refused**: TLS in the machine, session keys, random identifiers, if they are newer than the point. End TLS in front of the gate. `--excuse` names output that may differ, such as the `Date` of HTTP.
- **So are answers that come from a clock**, if a client was told one since the point: `TIME`, `now()`, what is left of a time to live. When only the moment matters, as with a key that had expired, the copy is tried once more at the original pace. The machine is then away for as long as the point is old.
- **When every point is refused, clients go on waiting.** Nobody is told anything wrong, but nobody gets an answer either. `twincut start-over` then goes back to the newest point the ordinary way, and what came after it is gone.
- **Only a machine that is lost, or in which nothing listens any more, is brought back.** When something in the machine holds the port and starts a crashed program again, its clients see what they would see without TwinCut.
- **Clients connect to the gate**, so an ingress or a name that pointed at the machine has to point there. New connections are let in one after the other at each port.
- **Outgoing connections have to go through the gate** (`--service`). The machine makes others again after a loss. UDP is not covered.
- **One machine with one network, made from a container image.**
- **A point has to be there.** A machine lost before its first point is ready is lost. The same holds while it moves more than the gate can remember, some 64 MB in a second with the default size ([how much is kept](docs/how-it-works.md#how-much-is-kept)).
- If the gate itself is lost, connections break, and the answers that were given are still true. With `--sync` this holds even when its whole machine dies, as long as its disk is there. When the gate's worker is gone for good, its log is gone too. The machine runs on, and `unkeep` and `keep` put a new gate in front of it.
- **When a worker is lost, clients wait until Virtax calls it dead**, 30 seconds unless `dead_after` in the cluster's configuration says otherwise.

## What is in here

| | |
| --- | --- |
| [`gate/`](gate) | The gate, in Rust. `libc` is its only dependency. |
| [`packages/keeper/`](packages/keeper) | The keeper, a library over the Virtax SDK |
| [`apps/cli/`](apps/cli) | `twincut keep`, `status`, `rewind`, `start-over`, `unkeep` |
| [`live/`](live) | The tests on Virtax. [They run](.github/workflows/live.yml) whenever the gate, the keeper or the tests change on `main`. |
| [`proof/`](proof) | The clients that write down what they are told, and the checker |
| [`docs/experiment.md`](docs/experiment.md) | The first part of the project: what goes wrong when machines that talk to each other are restored from points of different moments, with its runner, API and console |

The gate's decisions are in [`core.rs`](gate/src/core.rs), which does no input or output. [`model.rs`](gate/tests/model.rs) runs it in some hundreds of random worlds with thousands of deaths, and checks that every client was told the truth. [`run.py`](gate/tests/net/run.py) then does it with real sockets.

## License

Apache License 2.0, see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
