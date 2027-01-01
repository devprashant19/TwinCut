# Results

Everything here happened on real Virtax. The clients know an address and nothing else. They ask, write down what they are told and when, and connect again only where it says so.

<!-- from -->
The figures come from the runs [53184993698](https://github.com/devprashant19/TwinCut/actions/runs/53184993698), [53192475825](https://github.com/devprashant19/TwinCut/actions/runs/53192475825), [53192426883](https://github.com/devprashant19/TwinCut/actions/runs/53192426883), [52902207051](https://github.com/devprashant19/TwinCut/actions/runs/52902207051), [52941162649](https://github.com/devprashant19/TwinCut/actions/runs/52941162649) on GitHub's servers, where Virtax 0.1.27 or 0.1.30 was installed for each. What the Redis clients wrote down was judged by [`proof/check.py`](../proof/check.py), which shares no code with the rest. `python3 proof/check.py evidence/live/` judges the 43 histories that are kept there once more, on any computer with Python. The older runs kept none. [`live/report.ts`](../live/report.ts) writes the figures from the files in [`evidence/live`](../evidence/live), and CI fails when they differ.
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
| Writes that clients were told of | 68,156 | 73,223 |
| Values of a shared counter that they were told | 30,980 | 33,293 |
| of those, gone afterwards | **0** | 18,609 |
| given to two clients | **0** | 18,609 |
| Connections broken | **0** of 8 | 88, all 8 at a time |
| Longest wait for an answer | 1.8 s | 2.0 s |

From the moment the machine was killed until its clients had it back took 0.5 to 1.8 s. The points it came back from were 1.1 to 4.6 s old, and the copies went through the log 6.7 times as fast as it was written. More was written in the other column because no gate stood in the way ([what it costs](#what-it-costs)).

**With as much load as the gate lets through**, the copy has more to catch up on. Here the same clients ask again as soon as they have an answer, and points are 30 s apart, as they are if you do not say otherwise:

| What was done | The point was | Back after | of that, going through the log |
| --- | ---: | ---: | ---: |
| kernel panic | 3.3 s old | 3.3 s | 2.0 s |
| hypervisor killed | 2.7 s old | 2.4 s | 1.5 s |
| removed | 1.8 s old | 1.6 s | 1.1 s |
| reset | 5.7 s old | 5.0 s | 3.6 s |
| kernel panic | 5.0 s old | 4.4 s | 3.2 s |
| hypervisor killed | 1.5 s old | 1.6 s | 0.7 s |

458,468 writes told, 0 gone, 0 doubled, 0 connections broken. The copies went through the log 1.6 times as fast as it was written, and the longest wait for an answer was 4.9 s. If that is too long, take points more often with `--every`, or say with `--pause` how long it may be.

**300 times in a row.** In a run of its own, with at most 15 rounds of requests a second from each, eight clients kept their eight connections while the machine was lost 300 times in the same four ways: 239,694 writes told, 0 gone, 0 doubled, 0 connections broken. Half of the losses were over within 1.2 s of the kill, and the longest took 1.8 s. No client waited longer than 1.7 s for an answer.
<!-- /redis -->

## With a second machine

<!-- second -->
The same Redis, clients and ways to die. A second machine does everything again beside the first one, and the gate gives it the first one's place. 12 losses, back 0.13 to 0.24 s after the kill. 65,945 writes told, 0 gone, 0 doubled, 0 connections broken. No client waited longer than 0.14 s for an answer.
<!-- /second -->

## Many requests at once

<!-- crowd -->
With `--turns queued` the machine has the requests of all clients at once, in an order that a copy takes them in again. 12 losses, back 0.3 to 1.2 s after the kill. 21,150 writes told, 0 gone, 0 doubled, 0 connections broken.

With as much load as the gate lets through, the clients had 8,728 answers in a second instead of 3,442 with strict turns, in another run on another server. 6 losses, back 1.8 to 4.8 s after the kill, from points that were 1.7 to 8.8 s old. 1,243,394 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /crowd -->

## The whole worker gone

<!-- workers -->
A Virtax cluster of 3 workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](../live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

| What happened to the worker | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| killed | two | three | 2.0 s | 2.9 s old |
| cut off from the network | three | two | 1.4 s | 1.2 s old |
| killed | two | three | 1.9 s | 4.0 s old |
| cut off from the network | three | two | 1.9 s | 2.9 s old |
| killed | two | three | 2.1 s | 4.4 s old |
| cut off from the network | three | two | 2.0 s | 4.1 s old |

Eight clients that never connect again: 43,637 writes told, 0 gone, 0 doubled, 0 connections broken. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client. Virtax calls a worker dead after 30 s here, as it does unless you say otherwise, and the copy does not wait for that.

With a second machine on the third worker: 6 losses, back 0.23 to 2.63 s after the kill, 56,677 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /workers -->

## The gate's worker gone

<!-- gates -->
The same cluster. A small machine on another worker has the log, and we took the worker away that the gate was on. After the first time the gate and the machine are on one worker, and are lost together:

| What happened to the worker | What was on it | The gate came back on | Clients had their answers again after |
| --- | --- | --- | ---: |
| killed | the gate | two | 23.5 s |
| cut off from the network | the gate and the machine | one | 25.7 s |
| killed | the gate and the machine | two | 30.5 s |
| cut off from the network | the gate and the machine | one | 30.5 s |
| killed | the gate and the machine | two | 25.3 s |
| cut off from the network | the gate and the machine | one | 26.2 s |

Eight clients that never connect again: 156,519 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /gates -->

## Nobody outside

<!-- inside -->
The same cluster again. The command that keeps the machine has ended, and what goes on with it is in the cluster as well. The clients are on one worker. We took the other two away in turn, with everything that was there:

| What happened to the worker | What was on it | All of it was back after |
| --- | --- | ---: |
| killed | the machine, the gate's mirror, the other keeper | 3.6 s |
| killed | the machine, its gate, the keeper at work | 29.7 s |
| cut off from the network | the machine, its gate, the keeper at work | 24.9 s |
| cut off from the network | the machine, its gate, the keeper at work | 32.3 s |
| killed | the machine, its gate, the keeper at work | 26.3 s |
| killed | the machine, its gate, the keeper at work | 26.7 s |

The keeper at work was lost 5 times, and the other one went on. Eight clients that never connect again: 68,951 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /inside -->

## On separate servers

<!-- apart -->
The containers above share a kernel, a processor and a cable. So we did it again with servers that share none of these: runners of GitHub in 2 of its regions, each with a kernel of its own, in an encrypted network that the run makes for itself ([how](../live/servers.sh)). `ctl` has the control node and the storage pool, so every point goes there, and every copy comes from there:

| Server | Region | Processor | Round trip to the others |
| --- | --- | --- | --- |
| ctl | eastus | Intel(R) Xeon(R) 6973P-C | one 6 ms, two 1 ms, three 6 ms |
| one | eastus2 | AMD EPYC 7763 64-Core Processor | ctl 6 ms, two 6 ms, three 0 ms |
| two | eastus | AMD EPYC 7763 64-Core Processor | ctl 1 ms, one 5 ms, three 5 ms |
| three | eastus2 | AMD EPYC 9V45 96-Core Processor | ctl 6 ms, one 0 ms, two 6 ms |

Virtax calls a server dead after 30 s here, as it does unless you say otherwise. In an earlier run three servers were reset instead, and one of them never started again, so here they are cut off. We took the server away that the machine was on:

| What happened to the server | The machine was on | It came back on | after | from a point that was |
| --- | --- | --- | ---: | ---: |
| cut off from the network | two | one | 2.6 s | 3.6 s old |
| cut off from the network | one | two | 8.5 s | 1.3 s old |
| cut off from the network | two | one | 2.8 s | 2.4 s old |
| cut off from the network | one | three | 5.8 s | 3.8 s old |
| stayed, and the machine was removed | three | one | 3.3 s | 1.9 s old |
| cut off from the network | one | three | 3.5 s | 2.2 s old |
| stayed, and the machine was removed | three | one | 2.9 s | 1.5 s old |
| cut off from the network | one | three | 3.6 s | 2.3 s old |
| stayed, and the machine was removed | three | one | 3.1 s | 1.5 s old |
| cut off from the network | one | three | 3.9 s | 3.7 s old |
| stayed, and the machine was removed | three | one | 5.1 s | 3.2 s old |
| cut off from the network | one | three | 4.2 s | 2.7 s old |
| stayed, and the machine was removed | three | one | 4.1 s | 2.6 s old |
| cut off from the network | one | three | 4.0 s | 2.2 s old |
| stayed, and the machine was removed | three | one | 4.4 s | 2.6 s old |
| cut off from the network | one | three | 4.4 s | 3.3 s old |
| stayed, and the machine was removed | three | one | 6.1 s | 3.8 s old |
| cut off from the network | one | three | 4.2 s | 3.1 s old |
| stayed, and the machine was removed | three | one | 5.7 s | 3.4 s old |
| cut off from the network | one | three | 4.5 s | 2.0 s old |

Eight clients that never connect again: 101,043 writes told, 0 gone, 0 doubled, 0 connections broken. Then the one that the gate was on, with the log on another one:

| What happened to the server | What was on it | The gate came back on | Clients had their answers again after |
| --- | --- | --- | ---: |
| cut off from the network | the gate | two | 23.2 s |
| cut off from the network | the gate and the machine | one | 28.9 s |
| cut off from the network | the gate and the machine | two | 31.8 s |
| cut off from the network | the gate and the machine | one | 24.9 s |
| cut off from the network | the gate and the machine | two | 24.4 s |
| cut off from the network | the gate and the machine | one | 29.2 s |
| cut off from the network | the gate and the machine | two | 32.9 s |
| cut off from the network | the gate and the machine | one | 33.4 s |
| powered off for good | the gate and the machine | two | 33.6 s |

Eight other clients: 116,967 writes told, 0 gone, 0 doubled, 0 connections broken. A server that was powered off did not come back, and the next machine and gate were made without it.
<!-- /apart -->

## Parts of TwinCut killed

<!-- broken -->
| What was killed | Clients | Writes told | Gone | Doubled | Longest wait |
| --- | --- | ---: | ---: | ---: | ---: |
| the copy dies while it is brought up to date | never connect again | 30,685 | 0 | 0 | 1.5 s |
| a request crashes the software, and its copy too | never connect again | 28,598 | 0 | 0 | 3.3 s |
| the keeper dies during a recovery, and another goes on | never connect again | 25,826 | 0 | 0 | 4.9 s |
| the keeper dies together with the machine, and a second one stands by | never connect again | 29,105 | 0 | 0 | 2.9 s |
| the gate's process dies | never connect again | 32,116 | 0 | 0 | 0.4 s |
| the gate's process and the machine die together | never connect again | 31,000 | 0 | 0 | 1.1 s |
| the gate's process dies, and the one that holds its connections | connect again | 31,122 | 0 | 0 | 0.8 s |
| the gate's machine dies, and with it the end of its log | connect again | 25,254 | 0 | 0 | 5.3 s |
| the gate's machine dies, with --sync | connect again | 20,920 | 0 | 0 | 3.2 s |

When the gate's machine and yours are both gone for good and nothing has the log, this is an ordinary restore: `twincut start-over` made both again at their old addresses in 2.0 s. Of 2,100 keys, the 100 that were written after the newest point were gone.
<!-- /broken -->

## A shop and Postgres

<!-- other -->
**A shop in Node.js that keeps its orders in memory and calls a payment service**: 6 losses, 2,356 orders confirmed, 2,356 cards charged, 0 charged twice, 0 orders gone.

**Postgres 17 under pgbench, eight clients in the middle of transactions** (`pgbench -N`: without the updates that wait for each other):

|  | Losses | Transactions pgbench counted | Rows in the history table | Clients cut off | Back after | Transactions per second | without the gate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `--turns strict` | 4 | 20,772 | 20,772 | 0 | 0.8 to 4.1 s | 865 | 3,223 |
| `--turns free` | 4 | 15,195 | 15,195 | 0 | 1.7 to 3.6 s | 817 | 2,695 |

A transaction that had made a temporary table before the first loss was still open after the last one, and committed.
<!-- /other -->

## Many short connections

<!-- visits -->
A web server that closes each connection after one answer, as many do. Each visitor connects, is given the next number, and goes. 13,129 visits, 212 in a second, and 8 losses under them, back 0.8 to 2.6 s after the kill: 0 numbers given twice, 0 given to somebody else, 0 counted and never told, 0 visitors turned away. The longest wait was 3.0 s.
<!-- /visits -->

## Nine kinds of server

<!-- software -->
Each server is used as its image comes. 4 clients with a connection each have numbers counted up, and the machine is lost 3 times under them. Every answer has to be the next number, on the connection that was there from the start.

| Server | Answers | Back after | Longest wait | Needs `--cover`, because of |
| --- | ---: | ---: | ---: | --- |
| Redis 7.4 | 11,001 | 0.3 to 1.1 s | 1.1 s |  |
| Valkey 8 | 10,976 | 0.4 to 1.1 s | 1.0 s |  |
| Redis 7.4 over TLS | 10,780 | 0.4 to 1.1 s | 1.1 s | TLS begins with random numbers |
| memcached 1.6, four threads | 10,961 | 0.4 to 1.1 s | 1.0 s |  |
| Postgres 17, with a password | 524 | 0.6 to 1.2 s | 1.4 s | gen_random_uuid() and clock_timestamp() in each answer, random numbers in the login |
| MariaDB 11 | 9,997 | 1.2 to 1.4 s | 1.4 s | random numbers in the login |
| MySQL 8.4 | 9,245 | 1.3 to 2.0 s | 2.0 s | random numbers in the login |
| MongoDB 7 | 10,513 | 0.8 to 1.3 s | 1.2 s |  |
| Node.js 22, an HTTP server | 1,230 | 0.7 to 1.2 s | 1.2 s | randomUUID() and Date.now() in each answer |
<!-- /software -->

## In front of a machine in use

<!-- in-place -->
Redis is in use, and its clients are connected to it. Then `keep --in-place` puts a gate in front of it at the same address, and after that the machine is lost again and again. In the end `unkeep` gives it its address back. One client asks all the time, to see how long the step itself takes:

|  | Connections it took over | Broken | Longest wait of that client meanwhile | Losses after that | Back after | Writes told | Gone | Doubled |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `--turns strict` | 9 | 0 | 1.3 s | 6 | 0.5 to 2.0 s | 65,578 | 0 | 0 |
| `--turns queued` | 9 | 0 | 1.2 s | 6 | 0.3 to 1.3 s | 21,720 | 0 | 0 |
| with `--mirror` | 9 | 0 | 1.4 s | 4 | 0.8 to 2.3 s | 42,608 | 0 | 0 |

The judge begins with the first answer, which the machine gave before there was a gate.
<!-- /in-place -->

## Back to a moment that no point holds

<!-- rewind -->
**Redis after `FLUSHALL`**: 3,000 keys, then 1 that was written since. After `twincut rewind`, 3,000 again, in 0.4 s.
<!-- /rewind -->

## The request that broke it

<!-- past -->
Among requests that eight clients send without a pause, somebody sets one key to a wrong value. `twincut bisect` gets a check that only knows what is wrong now. It lets copies live up to one moment after the other, 3 at a time, and names the request that made the difference:

| Requests to choose from | Machines that lived up to one | Found the right one after |
| --- | ---: | ---: |
| 32,928 | 24 | 11.9 s |
| 76,113 | 26 | 12.7 s |
| 117,338 | 27 | 17.6 s |

The machine that everybody uses went on meanwhile: 125,011 writes told, 0 gone, 0 doubled, 0 connections broken.
<!-- /past -->

## Changed from inside

<!-- heal -->
Eight clients ask Redis without a pause. Somebody gets a shell in the machine and gives one key another value. No request shows it, and every point taken after that has it too. `audit` finds between which two points it was. `heal` lets a machine from before it hear all that clients said since, and gives it the other one's place:

| Points to choose from | Copies that were looked at | The audit took | It was narrowed down to | Requests since the change | Undone after | Nothing was let in for |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 4 | 4 | 4.4 s | 3.2 s | 15,330 | 15.9 s | 66 ms |
| 7 | 5 | 8.9 s | 4.0 s | 29,063 | 25.8 s | 50 ms |
| 7 | 5 | 11.3 s | 2.2 s | 29,605 | 27.5 s | 53 ms |
| 6 | 6 | 12.0 s | 4.0 s | 24,500 | 24.1 s | 62 ms |
| 4 | 4 | 2.6 s | 4.0 s | 12,483 | 5.7 s | 28 ms |
| 7 | 5 | 5.2 s | 4.0 s | 26,528 | 6.9 s | 18 ms |

The value was the old one again each time, in the machine and for clients, and a second audit found nothing. In between the machine was lost 3 times as well. 475,363 writes told, 0 gone, 0 doubled, 0 connections broken; and in the other run 211,302 writes told, 0 gone, 0 doubled, 0 connections broken.

In the last round of each run a client read the changed value before anyone undid it. That cannot be taken back, so `heal` refused, and the machine went on as it was.
<!-- /heal -->

## Without one of the safeguards

<!-- controls -->
The same losses, once with the gate as it is and once with one that was built without the safeguard ([`live/controls.ts`](../live/controls.ts), and the patches in [`gate/tests/broken`](../gate/tests/broken)). Where one is missing, clients are told something wrong, or another safeguard stands in for it: then copies are refused that were good, and clients wait for longer or for ever, but hear nothing wrong. What was to come of each was said before the run, and the run fails if something else did.

| Safeguard | The machine was lost by | What came of it without the safeguard | Without it | With it |
| --- | --- | ---: | ---: | --- |
| The gate knows the machine's kernel by its sequence numbers | started again while the gate stood still | **Clients were told something wrong** | 1 of 1 not noticed, **8 connections broken**, **1,422 writes gone**, **1,416 tickets in the hands of someone else** | Back from 4 of 4 after 1.3 s at most, nobody was told anything wrong |
| The copy's kernel is asked how far each connection is | kernel panic, hypervisor killed, removed, reset | Good copies were refused | Back from 4 of 4 after 40.6 s at most, 10 copies refused, nobody was told anything wrong | Back from 4 of 4 after 3.6 s at most, nobody was told anything wrong |
| One request is in the machine at a time | kernel panic, hypervisor killed, removed, reset | Good copies were refused | Back from 0 of 1, 4 copies refused, 8 clients left without an answer, nobody was told anything wrong | Back from 4 of 4 after 1.9 s at most, nobody was told anything wrong |
| What a copy says is compared with what the machine said | kernel panic, hypervisor killed, removed, reset | **Clients were told something wrong** | Back from 4 of 4 after 1.6 s at most, **150 tickets in the hands of someone else** | Back from 0 of 1, 4 copies refused, 8 clients left without an answer, nobody was told anything wrong |
<!-- /controls -->

## What it costs

<!-- cost -->
| Requests per second | straight to Redis | through the gate | `--turns queued` | `--turns free` | `--sync` |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 × AMD EPYC 9V45, 1 connection | 13,643 | 6,406 | 6,450 | 6,406 | 811 |
| 4 × AMD EPYC 9V45, 8 connections | 34,783 | 10,400 | 14,881 | 14,728 | 3,726 |
| 4 × AMD EPYC 9V45, 50 connections | 36,832 | 10,582 | 15,723 | 16,420 | 3,213 |
| 4 × AMD EPYC 9V45, 8 connections, 16 requests at a time | 512,821 | 150,376 | 202,020 | 206,186 | 63,291 |
| 2 × Intel Xeon Platinum 8573C, 1 connection | 13,387 | 4,143 |  | 4,032 | 310 |
| 2 × Intel Xeon Platinum 8573C, 8 connections | 31,596 | 1,119 |  | 5,511 | 693 |
| 2 × Intel Xeon Platinum 8573C, 50 connections | 36,298 | 990 |  | 12,070 | 587 |
| 2 × Intel Xeon Platinum 8573C, 8 connections, 16 requests at a time | 392,157 | 15,480 |  | 72,202 | 9,785 |

Each figure is the middle one of 3 rounds, on virtual servers that have those processors for everything: Redis, the gate and whoever asks. One connection waits 0.14 ms for an answer on the first instead of 0.07 ms.

The second server has 2 processors, and was measured with an older gate. There, eight connections together get less than one alone with strict turns. It is not the gate that is slow. With the gate and the machine on the same processor, eight connections get 5,371 requests a second instead of 973 ([`live/cores.ts`](../live/cores.ts)). These servers are virtual themselves, and on that one, two machines that wake each other across processors take 7 times as much processor time for each request. On 2 processors of an AMD EPYC 7763 it makes no difference (3,432 and 3,440). We have not measured on servers that are not virtual.
<!-- /cost -->

## When requests race

With `--turns free` requests race. The gate then refuses a recovery when the race ends another way. In the simulated world of our tests, where everything races all the time, that is nearly always. On Virtax it is a matter of luck:

<!-- refusals -->
In a run of 8 losses it came back from all. In a run planned for 100 losses it came back from 28. At the next one the race went another way (`the machine said "7\r\n:3361\r\n:26885\r\n:3362\r" before and now says "6\r\n"`). Every point was refused, and the clients got no more answers. Of the 108,751 writes that clients were told of in both runs, 0 were missing in a later answer and 0 doubled. Where no copy was let in, nobody could count them at the end.
<!-- /refusals -->
