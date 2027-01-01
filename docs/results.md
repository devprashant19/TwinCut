# Results

Everything here happened on real Virtax. The clients know an address and nothing else. They ask, write down what they are told and when, and connect again only where it says so.

<!-- from -->
The figures come from the runs [52934326880](https://github.com/devprashant19/TwinCut/actions/runs/52934326880), [53029865158](https://github.com/devprashant19/TwinCut/actions/runs/53029865158), [52934365828](https://github.com/devprashant19/TwinCut/actions/runs/52934365828), [53068132917](https://github.com/devprashant19/TwinCut/actions/runs/53068132917), [52902207051](https://github.com/devprashant19/TwinCut/actions/runs/52902207051), [52941162649](https://github.com/devprashant19/TwinCut/actions/runs/52941162649) on GitHub's servers, where Virtax 0.1.27 and 0.1.29 was installed for each. What the Redis clients wrote down was judged by [`proof/check.py`](../proof/check.py), which shares no code with the rest. These runs are from before the histories were kept, so nobody can judge them again from here. [`live/report.ts`](../live/report.ts) writes the figures from the files in [`evidence/live`](../evidence/live), and CI fails when they differ.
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
| Writes that clients were told of | 150,868 | 237,773 |
| Values of a shared counter that they were told | 68,578 | 108,086 |
| of those, gone afterwards | **0** | 8,185 |
| given to two clients | **0** | 8,185 |
| Connections broken | **0** of 8 | 72, all 8 at a time |
| Longest wait for an answer | 3.0 s | 3.1 s |

From the moment the machine was killed until its clients had it back took 1.3 to 3.2 s. The points it came back from were 0.8 to 3.6 s old, and the copies went through the log 3.2 times as fast as it was written. More was written in the other column because no gate stood in the way ([what it costs](#what-it-costs)).

**With as much load as the gate lets through**, the copy has more to catch up on. Here the same clients ask again as soon as they have an answer, and points are 30 s apart, as they are if you do not say otherwise:

| What was done | The point was | Back after | of that, going through the log |
| --- | ---: | ---: | ---: |
| kernel panic | 1.0 s old | 2.6 s | 0.2 s |
| hypervisor killed | 27.1 s old | 12.2 s | 11.4 s |
| removed | 13.7 s old | 6.4 s | 6.0 s |
| reset | 20.7 s old | 10.8 s | 8.8 s |
| kernel panic | 21.5 s old | 10.7 s | 8.7 s |
| hypervisor killed | 4.5 s old | 2.5 s | 1.7 s |

1,374,718 writes told, 0 gone, 0 doubled, 0 connections broken. The copies went through the log 2.4 times as fast as it was written, and the longest wait for an answer was 12.1 s. If that is too long, take points more often with `--every`, or say with `--pause` how long it may be.

**300 times in a row.** In a run of its own, with at most 15 rounds of requests a second from each, eight clients kept their eight connections while the machine was lost 300 times in the same four ways: 608,873 writes told, 0 gone, 0 doubled, 0 connections broken. Half of the losses were over within 1.6 s of the kill, and the longest took 4.3 s. No client waited longer than 4.1 s for an answer.
<!-- /redis -->

## With a second machine

<!-- second -->
The same Redis, clients and ways to die. A second machine does everything again beside the first one, and the gate gives it the first one's place. 4 losses, back 0.18 to 0.77 s after the kill. 64,087 writes told, 0 gone, 0 doubled, 0 connections broken. No client waited longer than 0.64 s for an answer.
<!-- /second -->

## Many requests at once

<!-- crowd -->
There is no run yet.
<!-- /crowd -->

## The whole worker gone

<!-- workers -->
A Virtax cluster of 3 workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](../live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

| What happened to the worker | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| killed | one | three | 13.6 s | 1.8 s old |
| cut off from the network | three | one | 8.8 s | 3.1 s old |
| killed | one | three | 8.6 s | 4.0 s old |
| cut off from the network | three | one | 13.6 s | 2.2 s old |
| killed | one | three | 14.7 s | 3.0 s old |
| cut off from the network | three | one | 14.6 s | 1.3 s old |

Eight clients that never connect again: 269,089 writes told, 0 gone, 0 doubled, 0 connections broken. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client. Virtax calls a worker dead after 15 s in this cluster, and after 30 s unless you say otherwise.
<!-- /workers -->

## The gate's worker gone

<!-- gates -->
There is no run yet.
<!-- /gates -->

## Nobody outside

<!-- inside -->
There is no run yet.
<!-- /inside -->

## On separate servers

<!-- apart -->
The containers above share a kernel, a processor and a cable. So we did it again with servers that share none of these: runners of GitHub in 4 of its regions, each with a kernel of its own, in an encrypted network that the run makes for itself ([how](../live/servers.sh)). `ctl` has the control node and the storage pool, so every point goes there, and every copy comes from there:

| Server | Region | Processor | Round trip to the others |
| --- | --- | --- | --- |
| ctl | southcentralus | AMD EPYC 9V45 96-Core Processor | one 55 ms, two 18 ms, three 33 ms |
| one | westus2 | INTEL(R) XEON(R) PLATINUM 8573C | ctl 55 ms, two 59 ms, three 60 ms |
| two | EastUS3 | INTEL(R) XEON(R) PLATINUM 8573C | ctl 19 ms, one 58 ms, three 17 ms |
| three | eastus | Intel(R) Xeon(R) 6973P-C | ctl 33 ms, one 60 ms, two 16 ms |

Virtax calls a server dead after 30 s here, as it does unless you say otherwise. We took the server away that the machine was on:

| What happened to the server | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| cut off from the network | one | three | 28.7 s | 5.6 s old |
| reset at once | three | one | 39.6 s | 2.8 s old |
| powered off for good | one | three | 33.5 s | 5.3 s old |

Eight clients that never connect again: 1,049 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /apart -->

## Parts of TwinCut killed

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

When the gate's machine and yours are both gone for good and nothing has the log, this is an ordinary restore: `twincut start-over` made both again at their old addresses in 4.8 s. Of 2,100 keys, the 100 that were written after the newest point were gone.
<!-- /broken -->

## A shop and Postgres

<!-- other -->
**A shop in Node.js that keeps its orders in memory and calls a payment service**: 6 losses, 1,884 orders confirmed, 1,884 cards charged, 0 charged twice, 0 orders gone.

**Postgres 17 under pgbench, eight clients in the middle of transactions** (`pgbench -N`: without the updates that wait for each other):

|  | Losses | Transactions pgbench counted | Rows in the history table | Clients cut off | Back after | Transactions per second | without the gate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `--turns strict` | 4 | 7,510 | 7,510 | 0 | 1.8 to 4.8 s | 390 | 1,718 |
| `--turns free` | 4 | 5,795 | 5,795 | 0 | 1.3 to 6.2 s | 236 | 1,006 |

A transaction that had made a temporary table before the first loss was still open after the last one, and committed.
<!-- /other -->

## Many short connections

<!-- visits -->
There is no run yet.
<!-- /visits -->

## Nine kinds of server

<!-- software -->
There is no run yet.
<!-- /software -->

## In front of a machine in use

<!-- in-place -->
There is no run yet.
<!-- /in-place -->

## Back to a moment that no point holds

<!-- rewind -->
**Redis after `FLUSHALL`**: 3,000 keys, then 1 that was written since. After `twincut rewind`, 3,000 again, in 0.6 s.
<!-- /rewind -->

## The request that broke it

<!-- past -->
There is no run yet.
<!-- /past -->

## Changed from inside

<!-- heal -->
There is no run yet.
<!-- /heal -->

## Without one of the safeguards

<!-- controls -->
There is no run yet.
<!-- /controls -->

## What it costs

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

On the second, eight connections together get less than one alone with strict turns. It is not the gate that is slow there. With the gate and the machine on the same processor, eight connections get 5,371 requests a second instead of 973 ([`live/cores.ts`](../live/cores.ts)). These servers are virtual themselves, and on this one, two machines that wake each other across processors take 7 times as much processor time for each request. On an AMD EPYC 7763 it makes no difference (3,432 and 3,440). We have not measured on servers that are not virtual.
<!-- /cost -->

## When requests race

With `--turns free` requests race. The gate then refuses a recovery when the race ends another way. In the simulated world of our tests, where everything races all the time, that is nearly always. On Virtax it is a matter of luck:

<!-- refusals -->
In a run of 8 losses it came back from all. In a run planned for 100 losses it came back from 32. At the next one the race went another way (`the machine said "3\r\n:3361\r\n:26916\r\n:3362\r" before and now says "2\r\n"`). Every point was refused, and the clients got no more answers. Of the 183,058 writes that clients were told of in both runs, 0 were lost and 0 doubled.
<!-- /refusals -->
