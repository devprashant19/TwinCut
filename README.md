# TwinCut

A machine dies. An older copy of it takes over, and all that its clients see is a pause.

You run Redis, Postgres or something of your own in one Virtax machine, and it is lost with its memory and its disk. The usual way back is the last point: every write since then is gone, and every connection breaks. TwinCut starts from the same point and brings it up to the last byte. Clients keep the connections they have. They wait, for up to 15 seconds in our tests, and see no error.

The software in the machine is not changed and knows nothing of it. Nothing is installed in the machine.

Three limits to know first. All traffic goes through a gate that lets in one request at a time, which costs [half of the throughput or much more](#what-it-does-not-do). TLS has to end in front of the gate. And software that answers with the time or with fresh random numbers is brought back only if no client was told such an answer since the last point.

## What happened when we killed machines

<!-- redis -->
Redis with nothing on disk, eight clients that each ask at most 150 times in a second for a number and store it, killed 12 times in turn by: kernel panic, hypervisor killed, removed, reset. Both columns start from points of the same kind, taken every four seconds.

|  | TwinCut | An ordinary restore |
| --- | ---: | ---: |
| Times the machine was lost | 12 | 12 |
| Writes that clients were told of | 150,868 | 237,773 |
| Values of a shared counter that they were told | 68,578 | 108,086 |
| of those, gone afterwards | **0** | 8,185 |
| given to two clients | **0** | 8,185 |
| Connections broken | **0** of 8 | 72, all 8 at a time |
| Longest wait for an answer | 3.0 s | 3.1 s |

From the moment the machine was killed until its clients had it back took 1.3 to 3.2 s. The points it came back from were 0.8 to 3.6 s old, and the copies went through the log 3.2 times as fast as it was written. More was written in the other column because no gate stood in the way ([what it costs](#what-it-does-not-do)).

**With as much load as the gate lets through**, the copy has more to catch up on. Here the same clients ask again as soon as they have an answer, and points are 30 s apart, as they are if you do not say otherwise:

| What was done | The point was | Back after | of that, going through the log |
| --- | ---: | ---: | ---: |
| kernel panic | 1.0 s old | 2.6 s | 0.2 s |
| hypervisor killed | 27.1 s old | 12.2 s | 11.4 s |
| removed | 13.7 s old | 6.4 s | 6.0 s |
| reset | 20.7 s old | 10.8 s | 8.8 s |
| kernel panic | 21.5 s old | 10.7 s | 8.7 s |
| hypervisor killed | 4.5 s old | 2.5 s | 1.7 s |

1,374,718 writes told, 0 gone, 0 doubled, 0 connections broken. The copies went through the log 2.4 times as fast as it was written, and the longest wait for an answer was 12.1 s. If that is too long, take points more often with `--every`.

**300 times in a row.** In a run of its own, with at most 15 rounds of requests a second from each, eight clients kept their eight connections while the machine was lost 300 times in the same four ways: 608,873 writes told, 0 gone, 0 doubled, 0 connections broken. Half of the losses were over within 1.6 s of the kill, and the longest took 4.3 s. No client waited longer than 4.1 s for an answer.
<!-- /redis -->

The same with other software:

<!-- other -->
- **A shop in Node.js that keeps its orders in memory and calls a payment service**: 6 losses, 1,884 orders confirmed, 1,884 cards charged, 0 charged twice, 0 orders gone.
- **Postgres 17 under pgbench, eight clients in the middle of transactions** (`pgbench -N`: without the updates that wait for each other):

|  | Losses | Transactions pgbench counted | Rows in the history table | Clients cut off | Back after | Transactions per second | without the gate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `--turns strict` | 4 | 7,510 | 7,510 | 0 | 1.8 to 4.8 s | 390 | 1,718 |
| `--turns free` | 4 | 5,795 | 5,795 | 0 | 1.3 to 6.2 s | 236 | 1,006 |

A transaction that had made a temporary table before the first loss was still open after the last one, and committed.
<!-- /other -->

And with the parts of TwinCut itself:

<!-- broken -->
| What was killed | Clients | Writes told | Gone | Doubled | Longest wait |
| --- | --- | ---: | ---: | ---: | ---: |
| the copy dies while it is brought up to date | never connect again | 28,353 | 0 | 0 | 2.3 s |
| a request crashes the software, and its copy too | never connect again | 26,145 | 0 | 0 | 4.1 s |
| the keeper dies during a recovery, and another goes on | never connect again | 24,854 | 0 | 0 | 4.9 s |
| the keeper dies together with the machine, and a second one stands by | never connect again | 26,640 | 0 | 0 | 3.1 s |
| the gate's process dies | connect again | 30,255 | 0 | 0 | 0.9 s |
| the gate's process and the machine die together | connect again | 28,398 | 0 | 0 | 2.7 s |
| the gate's machine dies, with --sync | connect again | 12,734 | 0 | 0 | 7.0 s |

When the gate's machine and yours are both gone for good, no log is left, and this is an ordinary restore: `twincut start-over` made both again at their old addresses in 4.8 s. Of 2,100 keys, the 100 that were written after the newest point were gone.
<!-- /broken -->

With the whole worker gone:

<!-- workers -->
A Virtax cluster of 3 workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

| What happened to the worker | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| killed | one | three | 13.6 s | 1.8 s old |
| cut off from the network | three | one | 8.8 s | 3.1 s old |
| killed | one | three | 8.6 s | 4.0 s old |
| cut off from the network | three | one | 13.6 s | 2.2 s old |
| killed | one | three | 14.7 s | 3.0 s old |
| cut off from the network | three | one | 14.6 s | 1.3 s old |

Eight clients that never connect again were told of 269,089 writes: 0 gone, 0 doubled, 0 connections broken. Nearly all of the wait is Virtax making sure. It lets nobody remove a machine from a silent worker before it calls that worker dead, after 15 s in this cluster and 30 s unless you say otherwise. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client.
<!-- /workers -->

And back to a moment that no point holds:

<!-- rewind -->
- **Redis after `FLUSHALL`**: 3,000 keys, then 1 that was written since. After `twincut rewind`, 3,000 again, in 0.6 s.
<!-- /rewind -->

<!-- from -->
Every figure on this page is from [run 52934326880](https://github.com/devprashant19/TwinCut/actions/runs/52934326880), [run 52934365828](https://github.com/devprashant19/TwinCut/actions/runs/52934365828), [run 52902207051](https://github.com/devprashant19/TwinCut/actions/runs/52902207051), [run 52941162649](https://github.com/devprashant19/TwinCut/actions/runs/52941162649), on servers that were installed for it with Virtax 0.1.27. What the Redis clients wrote down was judged by [`proof/check.py`](proof/check.py), which shares no code with the rest. These runs are from before the histories were kept, so nobody can judge them again from here. [`live/report.ts`](live/report.ts) writes the figures here from the files in [`evidence/live`](evidence/live).
<!-- /from -->

## Try it

On a fresh Linux server with `/dev/kvm`, Node 22, pnpm and Rust, and with `sudo`, `curl`, `jq`, `iptables` and an SSH server, which Ubuntu calls `openssh-server`. The first script installs Virtax, so do not use a server you care about. It ends with a line that says where the cluster is. Run that line too.

```sh
./live/install.sh
pnpm install && pnpm --filter '@twincut/cli...' build && pnpm gate
pnpm tsx live/tour.ts counting
```

The last one starts Redis with nothing on disk and a client that asks for the next number again and again on one connection. Then it makes the machine's kernel panic. The client goes on counting:

<!-- tried -->
```
client    113
client    114
operator  echo c > /proc/sysrq-trigger
client    115
keeper    LOST: the machine does not answer
client    116
keeper    BACK from redis-mybbvznh-2, 3.9 s old, 1480 ms after the loss was noticed: 858 bytes fed again, 341 compared
client    117
client    118
```
<!-- /tried -->

It goes on to kill the machine in two more ways, and then with a request that crashes Redis.

On a cluster of your own, `VIRTAX_API` and `VIRTAX_API_KEY` say which one. If you have no machine to try it on, make one:

```sh
vx network create --name try
vx disk from-image docker.io/library/redis:7.4-alpine --name redis
vx disk wait DISK
vx machine create DISK --name redis --memory 256M --net eth0=NETWORK -- redis-server --save '' --protected-mode no
```

`DISK` and `NETWORK` are the ids that the first two print. Then keep it:

```sh
pnpm twincut keep redis --port 6379
```

It prints an address, and clients connect there. Now kill the machine in any way you like. This is what `keep` says of a loss:

<!-- said -->
```
08:55:06.005 point redis-mybbvznh-2, ready after 216 ms
08:55:09.681 LOST: the machine does not answer
08:55:11.182 BACK from redis-mybbvznh-2, 3.9 s old, 1480 ms after the loss was noticed: 858 bytes fed again, 341 compared
```
<!-- /said -->

If somebody deletes everything, go back to right before that request. This one breaks the connections, because clients were told of things that are gone now:

```sh
pnpm twincut rewind redis --before FLUSHALL
```

To repeat the runs above on the server from the beginning:

```sh
pnpm tsx live/rounds.ts 12      # also: plain.ts, orders.ts, postgres.ts, faults.ts, over.ts, rewind.ts, speed.ts
```

The runs with three workers need only one server too. [`live/cluster.sh`](live/cluster.sh) makes each node a container with an address, a disk and a system of its own, and gives them a shared pool over NVMe/TCP:

```sh
./live/cluster.sh up
pnpm tsx live/workers.ts 4
```

Without Virtax, `python3 gate/tests/net/run.py` runs the gate against a small server on the TCP of your own kernel, in namespaces that need no root. It takes about four minutes.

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

<!-- controls -->

<!-- /controls -->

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

## Why not a second machine that is always running?

A standby that gets the same input takes over sooner, and needs a second machine at all times. It has also had every request that the first one had. A request that crashes the software crashes both, and a payment service that the machine calls is called by both, unless something in between sees to that. TwinCut keeps a log instead:

- The copy is started when it is needed. Until then there are your machine and the gate's small one, and what the points take in the pool.
- A request that killed the machine and then its copy is taken out, and the others go on.
- The copy hears from the log what a service answered. The service is not asked again.
- The log can be stopped before any request that is still in it, which is how `rewind` works.

The price is a pause that grows with the age of the point, and the [throughput](#what-it-does-not-do).

## What it does not do

- **One request at a time.** So that a copy does the same as the machine did, the gate lets one client's request in and waits until its answer begins, for up to a second (`--patience`). One that takes longer, or that gets no answer, like a blocking read, holds the others up for that second. After it they may race. So may the requests behind an answer that has begun and is still being made, such as a long stream: the gate cannot see that, and does not count it. If a race then ends another way in the copy, the copy is refused. All this costs throughput:

<!-- cost -->
| Requests per second | straight to Redis | through the gate | `--turns free` | `--sync` |
| --- | ---: | ---: | ---: | ---: |
| AMD EPYC 9V45, 1 connection | 13,254 | 5,147 | 4,313 | 581 |
| AMD EPYC 9V45, 8 connections | 27,586 | 6,219 | 10,707 | 2,126 |
| AMD EPYC 9V45, 50 connections | 33,113 | 5,637 | 15,432 | 2,264 |
| AMD EPYC 9V45, 8 connections, 16 requests at a time | 408,163 | 80,321 | 143,885 | 24,845 |
| Intel Xeon Platinum 8573C, 1 connection | 13,387 | 4,143 | 4,032 | 310 |
| Intel Xeon Platinum 8573C, 8 connections | 31,596 | 1,119 | 5,511 | 693 |
| Intel Xeon Platinum 8573C, 50 connections | 36,298 | 990 | 12,070 | 587 |
| Intel Xeon Platinum 8573C, 8 connections, 16 requests at a time | 392,157 | 15,480 | 72,202 | 9,785 |

Each figure is the middle one of 3 rounds, on virtual servers with two cores for everything. One connection waits 0.17 ms for an answer on the first instead of 0.07 ms.

On the second, eight connections together get less than one alone. It is not the gate that is slow there. With the gate and the machine on the same processor, eight connections get 5,371 requests a second instead of 973 ([`live/cores.ts`](live/cores.ts)). These servers are virtual themselves, and on this one, two machines that wake each other across processors take 7 times as much processor time for each request. On an AMD EPYC 7763 it makes no difference (3,432 and 3,440). We have not measured on servers that are not virtual.
<!-- /cost -->

- `--turns free` lets requests race. The gate then refuses a recovery when the race ends another way. In the simulated world of our tests, where everything races all the time, that is nearly always. On Virtax it is a matter of luck, so use it only where a refusal does no harm:

<!-- refusals -->
In a run of 8 losses it came back from all. In a run planned for 100 losses it came back from 32. At the next one the race went another way (`the machine said "3\r\n:3361\r\n:26916\r\n:3362\r" before and now says "2\r\n"`). Every point was refused, and the clients got no more answers. Of the 183,058 writes that clients were told of in both runs, 0 were lost and 0 doubled.
<!-- /refusals -->
- **Output made of fresh randomness is refused**: TLS in the machine, session keys, random identifiers, if they are newer than the point. End TLS in front of the gate. `--excuse` names output that may differ, such as the `Date` of HTTP.
- **So are answers that come from a clock**, if a client was told one since the point: `TIME`, `now()`, what is left of a time to live. When only the moment matters, as with a key that had expired, the copy is tried once more at the original pace. The machine is then away for as long as the point is old.
- **When every point is refused, clients go on waiting.** Nobody is told anything wrong, but nobody gets an answer either. `twincut start-over` then goes back to the newest point the ordinary way, and what came after it is gone. Clients also wait while no worker has room for a copy, or while the cluster does not answer. The keeper tries again until it can.
- **Only a machine that is lost, or in which nothing listens any more, is brought back.** When something in the machine holds the port and starts a crashed program again, its clients see what they would see without TwinCut.
- **Clients connect to the gate**, so an ingress or a name that pointed at the machine has to point there. New connections are let in one after the other at each port.
- **Outgoing connections have to go through the gate** (`--service`). The machine makes others again after a loss. UDP is not covered.
- **One machine with one network, made from a container image.** After the first loss it runs on a disk of the keeper's. The disk it was first made with stays, and you can remove it.
- **A point has to be there.** A machine lost before its first point is ready is lost. The same holds while it moves more than the gate can remember, some 64 MB in a second with the default size ([how much is kept](docs/how-it-works.md#how-much-is-kept)).
- If the gate itself is lost, connections break, and the answers that were given are still true. With `--sync` this holds even when its whole machine dies, as long as its disk is there. When the gate's worker is gone for good, its log is gone too. The machine runs on, and `keep` with the same `--port` puts a new gate in front of it, at the old address. When both are gone for good, `start-over` goes back to the newest point.
- **When a worker is lost, clients wait until Virtax calls it dead**, 30 seconds unless `dead_after` in the cluster's configuration says otherwise.

## What is in here

| | |
| --- | --- |
| [`gate/`](gate) | The gate, in Rust. `libc` is its only dependency. |
| [`packages/keeper/`](packages/keeper) | The keeper, a library over the Virtax SDK |
| [`apps/cli/`](apps/cli) | `twincut keep`, `status`, `rewind`, `start-over`, `unkeep` |
| [`live/`](live) | The tests on Virtax. [They run](.github/workflows/live.yml) whenever the gate, the keeper or the tests change on `main`. |
| [`proof/`](proof) | The clients that write down what they are told, the form in which that is kept, and the checker. It needs Python alone, and [spoiled histories](proof/test_check.py) test it. |
| [`evidence/`](evidence/live) | What those tests saved. The figures on this page come from here. |
| [`apps/web/`](apps/web) | The site |
| [`docs/`](docs/how-it-works.md) | How it works, in full |
| [`experiment/`](experiment/README.md) | The first part of the project: what goes wrong when machines that talk to each other are restored from points of different moments. Nothing above needs it, except that the site shows its results. |

The gate's decisions are in [`core.rs`](gate/src/core.rs), which does no input or output. [`model.rs`](gate/tests/model.rs) runs it in some hundreds of random worlds with thousands of deaths, and checks that every client was told the truth. [`run.py`](gate/tests/net/run.py) then does it with real sockets. Whether these tests would notice a mistake is tested as well: for each rule of the gate, [`broken/`](gate/tests/broken) has a patch that breaks it, and a test has to fail.

## License

Apache License 2.0, see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
