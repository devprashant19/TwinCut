# Results

Everything here happened on real Virtax. The clients know an address and nothing else. They ask, write down what they are told and when, and connect again only where it says so.

<!-- from -->
The figures come from the runs [53157311922](https://github.com/devprashant19/TwinCut/actions/runs/53157311922), [53157981753](https://github.com/devprashant19/TwinCut/actions/runs/53157981753), [53121425929](https://github.com/devprashant19/TwinCut/actions/runs/53121425929), [53157929492](https://github.com/devprashant19/TwinCut/actions/runs/53157929492), [52902207051](https://github.com/devprashant19/TwinCut/actions/runs/52902207051), [52941162649](https://github.com/devprashant19/TwinCut/actions/runs/52941162649) on GitHub's servers, where Virtax 0.1.27 or 0.1.29 or 0.1.30 was installed for each. What the Redis clients wrote down was judged by [`proof/check.py`](../proof/check.py), which shares no code with the rest. `python3 proof/check.py evidence/live/` judges the 42 histories that are kept there once more, on any computer with Python. The older runs kept none. [`live/report.ts`](../live/report.ts) writes the figures from the files in [`evidence/live`](../evidence/live), and CI fails when they differ.
<!-- /from -->

- [Killed in four ways](#killed-in-four-ways)
- [With a second machine](#with-a-second-machine)
- [Many requests at once](#many-requests-at-once)
- [The whole worker gone](#the-whole-worker-gone)
- [The gate's worker gone](#the-gates-worker-gone)
- [Nobody outside](#nobody-outside)
- [On separate servers](#on-separate-servers)
- [Parts of TwinCut killed](#parts-of-twincut-killed)
- [A shop and Postgres](#a-shop-and-postgres)
- [Many short connections](#many-short-connections)
- [Nine kinds of server](#nine-kinds-of-server)
- [In front of a machine in use](#in-front-of-a-machine-in-use)
- [Back to a moment that no point holds](#back-to-a-moment-that-no-point-holds)
- [The request that broke it](#the-request-that-broke-it)
- [Changed from inside](#changed-from-inside)
- [Without one of the safeguards](#without-one-of-the-safeguards)
- [What it costs](#what-it-costs)
- [When requests race](#when-requests-race)

## Killed in four ways

<!-- redis -->
Redis with nothing on disk, eight clients that each ask at most 150 times in a second for a number and store it, killed 12 times in turn by: kernel panic, hypervisor killed, removed, reset. Both columns start from points of the same kind, taken every four seconds.

|  | TwinCut | An ordinary restore |
| --- | ---: | ---: |
| Times the machine was lost | 12 | 12 |
| Writes that clients were told of | 82,421 | 65,863 |
| Values of a shared counter that they were told | 37,465 | 29,942 |
| of those, gone afterwards | **0** | 11,848 |
| given to two clients | **0** | 11,848 |
| Connections broken | **0** of 8 | 72, all 8 at a time |
| Longest wait for an answer | 2.4 s | 3.1 s |

From the moment the machine was killed until its clients had it back took 1.0 to 2.4 s. The points it came back from were 1.2 to 4.4 s old, and the copies went through the log 4.6 times as fast as it was written. More was written in the other column because no gate stood in the way ([what it costs](#what-it-costs)).

**With as much load as the gate lets through**, the copy has more to catch up on. Here the same clients ask again as soon as they have an answer, and points are 30 s apart, as they are if you do not say otherwise:

| What was done | The point was | Back after | of that, going through the log |
| --- | ---: | ---: | ---: |
| kernel panic | 1.5 s old | 1.9 s | 0.8 s |
| hypervisor killed | 4.9 s old | 4.0 s | 3.2 s |
| removed | 3.5 s old | 2.7 s | 2.3 s |
| reset | 0.6 s old | 1.1 s | 0.0 s |
| kernel panic | 3.7 s old | 3.5 s | 2.4 s |
| hypervisor killed | 3.0 s old | 2.7 s | 1.9 s |

1,017,152 writes told, 0 gone, 0 doubled, 0 connections broken. The copies went through the log 1.6 times as fast as it was written, and the longest wait for an answer was 4.0 s. If that is too long, take points more often with `--every`, or say with `--pause` how long it may be.

**300 times in a row.** In a run of its own, with at most 15 rounds of requests a second from each, eight clients kept their eight connections while the machine was lost 300 times in the same four ways: 686,064 writes told, 0 gone, 0 doubled, 0 connections broken. Half of the losses were over within 1.0 s of the kill, and the longest took 2.0 s. No client waited longer than 1.9 s for an answer.
<!-- /redis -->

## With a second machine

<!-- second -->
The same Redis, clients and ways to die. A second machine does everything again beside the first one, and the gate gives it the first one's place. 12 losses, back 0.13 to 0.25 s after the kill. 83,913 writes told, 0 gone, 0 doubled, 0 connections broken. No client waited longer than 0.12 s for an answer.
<!-- /second -->

## Many requests at once

<!-- crowd -->
With `--turns queued` the machine has the requests of all clients at once, in an order that a copy takes them in again. 12 losses, back 0.4 to 1.4 s after the kill. 21,315 writes told, 0 gone, 0 doubled, 0 connections broken.

With as much load as the gate lets through, the clients had 7,026 answers in a second instead of 8,426 with strict turns, in another run on another server. 6 losses, back 1.0 to 3.7 s after the kill, from points that were 0.7 to 22.5 s old. 880,198 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /crowd -->

## The whole worker gone

<!-- workers -->
A Virtax cluster of 3 workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](../live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

| What happened to the worker | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| killed | two | three | 1.1 s | 0.7 s old |
| cut off from the network | three | two | 1.6 s | 3.0 s old |
| killed | two | three | 1.5 s | 2.6 s old |
| cut off from the network | three | two | 2.0 s | 4.4 s old |
| killed | two | three | 1.8 s | 3.9 s old |
| cut off from the network | three | two | 1.7 s | 3.1 s old |

Eight clients that never connect again: 59,863 writes told, 0 gone, 0 doubled, 0 connections broken. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client. Virtax calls a worker dead after 30 s here, as it does unless you say otherwise, and the copy does not wait for that.

With a second machine on the third worker: 6 losses, back 0.18 to 0.29 s after the kill, 51,668 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /workers -->

## The gate's worker gone

<!-- gates -->
The same cluster. A small machine on another worker has the log, and we took the worker away that the gate was on. After the first time the gate and the machine are on one worker, and are lost together:

| What happened to the worker | What was on it | The gate came back on | Clients had their answers again after |
| --- | --- | --- | ---: |
| killed | the gate | two | 25.6 s |
| cut off from the network | the gate and the machine | one | 31.2 s |
| killed | the gate and the machine | two | 26.3 s |
| cut off from the network | the gate and the machine | one | 30.7 s |
| killed | the gate and the machine | two | 24.9 s |
| cut off from the network | the gate and the machine | one | 29.6 s |

Eight clients that never connect again: 140,410 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /gates -->

## Nobody outside

<!-- inside -->
The same cluster again. The command that keeps the machine has ended, and what goes on with it is in the cluster as well. The clients are on one worker. We took the other two away in turn, with everything that was there:

| What happened to the worker | What was on it | All of it was back after |
| --- | --- | ---: |
| killed | the machine, the gate's mirror, the other keeper | 4.5 s |
| killed | the machine, its gate, the keeper at work | 31.3 s |
| cut off from the network | the machine, its gate, the keeper at work | 24.6 s |
| cut off from the network | the machine, its gate, the keeper at work | 28.3 s |
| killed | the machine, its gate, the keeper at work | 26.8 s |
| killed | the machine, its gate, the keeper at work | 32.3 s |

The keeper at work was lost 5 times, and the other one went on. Eight clients that never connect again: 85,615 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /inside -->

## On separate servers

<!-- apart -->
The containers above share a kernel, a processor and a cable. So we did it again with servers that share none of these: runners of GitHub in 3 of its regions, each with a kernel of its own, in an encrypted network that the run makes for itself ([how](../live/servers.sh)). `ctl` has the control node and the storage pool, so every point goes there, and every copy comes from there:

| Server | Region | Processor | Round trip to the others |
| --- | --- | --- | --- |
| ctl | eastus | AMD EPYC 7763 64-Core Processor | one 16 ms, two 6 ms, three 1 ms |
| one | EastUS3 | INTEL(R) XEON(R) PLATINUM 8573C | ctl 16 ms, two 11 ms, three 16 ms |
| two | eastus2 | INTEL(R) XEON(R) PLATINUM 8573C | ctl 6 ms, one 11 ms, three 6 ms |
| three | eastus | Intel(R) Xeon(R) 6973P-C | ctl 2 ms, one 16 ms, two 6 ms |

Virtax calls a server dead after 30 s here, as it does unless you say otherwise. In an earlier run three servers were reset instead, and one of them never started again, so here they are cut off. We took the server away that the machine was on:

| What happened to the server | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| cut off from the network | two | one | 12.8 s | 4.3 s old |
| cut off from the network | one | two | 2.5 s | 2.4 s old |
| cut off from the network | two | one | 4.7 s | 1.4 s old |

Eight clients that never connect again: 2,152 writes told, 0 gone, 0 doubled, 0 connections broken. Then the one that the gate was on, with the log on another one:

| What happened to the server | What was on it | The gate came back on | Clients had their answers again after |
| --- | --- | --- | ---: |
| cut off from the network | the gate | two | 29.4 s |
| cut off from the network | the gate and the machine | one | 32.9 s |
| cut off from the network | the gate and the machine | two | 23.2 s |
| powered off for good | the gate and the machine | one | 27.1 s |

Eight other clients: 25,261 writes told, 0 gone, 0 doubled, 0 connections broken. A server that was powered off did not come back, and the next machine and gate were made without it.
<!-- /apart -->

## Parts of TwinCut killed

<!-- broken -->
| What was killed | Clients | Writes told | Gone | Doubled | Longest wait |
| --- | --- | ---: | ---: | ---: | ---: |
| the copy dies while it is brought up to date | never connect again | 30,997 | 0 | 0 | 1.8 s |
| a request crashes the software, and its copy too | never connect again | 28,328 | 0 | 0 | 3.6 s |
| the keeper dies during a recovery, and another goes on | never connect again | 26,949 | 0 | 0 | 4.7 s |
| the keeper dies together with the machine, and a second one stands by | never connect again | 29,137 | 0 | 0 | 2.9 s |
| the gate's process dies | never connect again | 32,273 | 0 | 0 | 0.5 s |
| the gate's process and the machine die together | never connect again | 32,338 | 0 | 0 | 0.6 s |
| the gate's process dies, and the one that holds its connections | connect again | 31,604 | 0 | 0 | 0.7 s |
| the gate's machine dies, with --sync | connect again | 22,118 | 0 | 0 | 2.6 s |

When the gate's machine and yours are both gone for good and nothing has the log, this is an ordinary restore: `twincut start-over` made both again at their old addresses in 2.5 s. Of 2,100 keys, the 100 that were written after the newest point were gone.
<!-- /broken -->

## A shop and Postgres

<!-- other -->
**A shop in Node.js that keeps its orders in memory and calls a payment service**: 6 losses, 2,784 orders confirmed, 2,784 cards charged, 0 charged twice, 0 orders gone.

**Postgres 17 under pgbench, eight clients in the middle of transactions** (`pgbench -N`: without the updates that wait for each other):

|  | Losses | Transactions pgbench counted | Rows in the history table | Clients cut off | Back after | Transactions per second | without the gate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `--turns strict` | 4 | 6,998 | 6,998 | 0 | 1.9 to 3.9 s | 352 | 1,364 |
| `--turns free` | 4 | 28,061 | 28,061 | 0 | 3.3 to 4.6 s | 1,490 | 3,213 |

A transaction that had made a temporary table before the first loss was still open after the last one, and committed.
<!-- /other -->

## Many short connections

<!-- visits -->
A web server that closes each connection after one answer, as many do. Each visitor connects, is given the next number, and goes. 17,960 visits, 283 in a second, and 8 losses under them, back 1.6 to 3.2 s after the kill: 0 numbers given twice, 0 given to somebody else, 0 counted and never told, 0 visitors turned away. The longest wait was 3.4 s.
<!-- /visits -->

## Nine kinds of server

<!-- software -->
Each server is used as its image comes. 4 clients with a connection each have numbers counted up, and the machine is lost 3 times under them. Every answer has to be the next number, on the connection that was there from the start.

| Server | Answers | Back after | Longest wait | Needs `--cover`, because of |
| --- | ---: | ---: | ---: | --- |
| Redis 7.4 | 10,939 | 0.4 to 1.2 s | 1.1 s |  |
| Valkey 8 | 10,930 | 0.4 to 1.2 s | 1.2 s |  |
| Redis 7.4 over TLS | 10,778 | 0.3 to 1.2 s | 1.2 s | TLS begins with random numbers |
| memcached 1.6, four threads | 10,987 | 0.3 to 1.1 s | 1.1 s |  |
| Postgres 17, with a password | 229 | 0.6 to 1.2 s | 1.8 s | gen_random_uuid() and clock_timestamp() in each answer, random numbers in the login |
| MariaDB 11 | 9,435 | 1.1 to 2.2 s | 2.1 s | random numbers in the login |
| MySQL 8.4 | 7,367 | 1.5 to 3.6 s | 3.5 s | random numbers in the login |
| MongoDB 7 | 10,261 | 1.1 to 1.5 s | 1.4 s |  |
| Node.js 22, an HTTP server | 703 | 0.7 to 1.1 s | 1.3 s | randomUUID() and Date.now() in each answer |
<!-- /software -->

## In front of a machine in use

<!-- in-place -->
Redis is in use, and its clients are connected to it. Then `keep --in-place` puts a gate in front of it at the same address, and after that the machine is lost again and again. In the end `unkeep` gives it its address back. One client asks all the time, to see how long the step itself takes:

|  | Connections it took over | Broken | Longest wait of that client meanwhile | Losses after that | Back after | Writes told | Gone | Doubled |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `--turns strict` | 9 | 0 | 0.8 s | 6 | 1.0 to 2.2 s | 47,910 | 0 | 0 |
| `--turns queued` | 9 | 0 | 1.5 s | 6 | 0.6 to 2.0 s | 41,847 | 0 | 0 |
| with `--mirror` | 9 | 0 | 1.1 s | 4 | 2.1 to 2.5 s | 36,948 | 0 | 0 |

The judge begins with the first answer, which the machine gave before there was a gate.
<!-- /in-place -->

## Back to a moment that no point holds

<!-- rewind -->
**Redis after `FLUSHALL`**: 3,000 keys, then 1 that was written since. After `twincut rewind`, 3,000 again, in 0.6 s.
<!-- /rewind -->

## The request that broke it

<!-- past -->
Among requests that eight clients send without a pause, somebody sets one key to a wrong value. `twincut bisect` gets a check that only knows what is wrong now. It lets copies live up to one moment after the other, 3 at a time, and names the request that made the difference:

| Requests to choose from | Machines that lived up to one | Found the right one after |
| --- | ---: | ---: |
| 44,601 | 25 | 10.4 s |
| 96,290 | 26 | 10.6 s |
| 121,233 | 27 | 12.2 s |

The machine that everybody uses went on meanwhile: 142,409 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /past -->

## Changed from inside

<!-- heal -->
Eight clients ask Redis without a pause. Somebody gets a shell in the machine and gives one key another value. No request shows it, and every point taken after that has it too. `audit` finds between which two points it was. `heal` lets a machine from before it hear all that clients said since, and gives it the other one's place:

| Points to choose from | Copies that were looked at | The audit took | It was narrowed down to | Requests since the change | Undone after | Nothing was let in for |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 5 | 5 | 3.7 s | 4.0 s | 16,721 | 4.7 s | 27 ms |
| 7 | 5 | 6.2 s | 4.0 s | 23,780 | 7.2 s | 11 ms |
| 7 | 6 | 7.4 s | 4.0 s | 23,332 | 6.5 s | 23 ms |
| 7 | 5 | 6.5 s | 4.0 s | 26,643 | 7.2 s | 34 ms |
| 5 | 5 | 5.6 s | 4.0 s | 18,583 | 8.4 s | 14 ms |
| 7 | 5 | 7.1 s | 4.0 s | 31,395 | 12.4 s | 42 ms |

The value was the old one again each time, in the machine and for clients, and a second audit found nothing. In between the machine was lost 3 times as well. 330,399 writes told, 0 gone, 0 doubled, 0 connections broken; and in the other run 256,670 writes told, 0 gone, 0 doubled, 0 connections broken.

In the last round of each run a client read the changed value before anyone undid it. That cannot be taken back, so `heal` refused, and the machine went on as it was.
<!-- /heal -->

## Without one of the safeguards

<!-- controls -->
The same losses, once with the gate as it is and once with one that was built without the safeguard ([`live/controls.ts`](../live/controls.ts), and the patches in [`gate/tests/broken`](../gate/tests/broken)). Where one is missing, clients are told something wrong, or another safeguard stands in for it: then copies are refused that were good, and clients wait for longer or for ever, but hear nothing wrong. What was to come of each was said before the run, and the run fails if something else did.

| Safeguard | The machine was lost by | What came of it without the safeguard | Without it | With it |
| --- | --- | ---: | ---: | --- |
| The gate knows the machine's kernel by its sequence numbers | started again while the gate stood still | **Clients were told something wrong** | 1 of 1 not noticed, **8 connections broken**, **1,939 writes gone**, **1,939 tickets in the hands of someone else** | Back from 4 of 4 after 2.0 s at most, nobody was told anything wrong |
| The copy's kernel is asked how far each connection is | kernel panic, hypervisor killed, removed, reset | Good copies were refused | Back from 4 of 4 after 25.6 s at most, 4 copies refused, nobody was told anything wrong | Back from 4 of 4 after 2.2 s at most, nobody was told anything wrong |
| One request is in the machine at a time | kernel panic, hypervisor killed, removed, reset | Good copies were refused | Back from 0 of 1, 4 copies refused, 8 clients left without an answer, nobody was told anything wrong | Back from 4 of 4 after 2.9 s at most, nobody was told anything wrong |
| What a copy says is compared with what the machine said | kernel panic, hypervisor killed, removed, reset | **Clients were told something wrong** | Back from 4 of 4 after 2.1 s at most, **302 tickets in the hands of someone else** | Back from 0 of 1, 4 copies refused, 8 clients left without an answer, nobody was told anything wrong |
<!-- /controls -->

## What it costs

<!-- cost -->
| Requests per second | straight to Redis | through the gate | `--turns queued` | `--turns free` | `--sync` |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 × AMD EPYC 7763, 1 connection | 6,549 | 2,634 | 2,637 | 2,663 | 639 |
| 4 × AMD EPYC 7763, 8 connections | 18,484 | 4,894 | 7,689 | 7,683 | 2,114 |
| 4 × AMD EPYC 7763, 50 connections | 18,570 | 4,718 | 8,068 | 8,173 | 2,060 |
| 4 × AMD EPYC 7763, 8 connections, 16 requests at a time | 277,778 | 69,686 | 105,263 | 104,167 | 32,787 |
| 2 × Intel Xeon Platinum 8573C, 1 connection | 13,387 | 4,143 |  | 4,032 | 310 |
| 2 × Intel Xeon Platinum 8573C, 8 connections | 31,596 | 1,119 |  | 5,511 | 693 |
| 2 × Intel Xeon Platinum 8573C, 50 connections | 36,298 | 990 |  | 12,070 | 587 |
| 2 × Intel Xeon Platinum 8573C, 8 connections, 16 requests at a time | 392,157 | 15,480 |  | 72,202 | 9,785 |

Each figure is the middle one of 3 rounds, on virtual servers that have those processors for everything: Redis, the gate and whoever asks. One connection waits 0.36 ms for an answer on the first instead of 0.14 ms.

The second server has 2 processors, and was measured with an older gate. There, eight connections together get less than one alone with strict turns. It is not the gate that is slow. With the gate and the machine on the same processor, eight connections get 5,371 requests a second instead of 973 ([`live/cores.ts`](../live/cores.ts)). These servers are virtual themselves, and on that one, two machines that wake each other across processors take 7 times as much processor time for each request. On 2 processors of an AMD EPYC 7763 it makes no difference (3,432 and 3,440). We have not measured on servers that are not virtual.
<!-- /cost -->

## When requests race

With `--turns free` requests race. The gate then refuses a recovery when the race ends another way. In the simulated world of our tests, where everything races all the time, that is nearly always. On Virtax it is a matter of luck:

<!-- refusals -->
In a run of 8 losses it came back from all. In a run of 100 losses it came back from all. Of the 254,098 writes that clients were told of in both runs, 0 were lost and 0 doubled.
<!-- /refusals -->
