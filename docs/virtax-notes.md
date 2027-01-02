# What we saw of Virtax

TwinCut loses Virtax machines on purpose, up to 300 times in one run, and looks closely at what happens then. These are the things that shaped it. Each says where it was seen, what TwinCut does about it, and what would make that easier. All of it was seen from outside, through the SDK, `vx` and the network, on 0.1.27 to 0.1.30. None of it is a complaint: most of these are the right thing to do for a cluster that does not know about a gate.

## 1. After a kernel panic a machine is running again, and nothing says so

We wrote `c` to `/proc/sysrq-trigger` and read `vx machine get` every 50 ms for 15 seconds. The phase was `running` each time, `ended` was empty, and nothing else changed either. At the end the uptime in the machine was 14.5 seconds. So a new kernel was up well within a second, at the same address and with an empty memory ([the run](https://github.com/devprashant19/TwinCut/actions/runs/52810573211), [the script](https://github.com/devprashant19/TwinCut/blob/c1f86b3/live/deaths/run.sh)). It answers old connections with resets and new ones as if nothing had happened.

For most software that is what one wants. For a gate it is the most dangerous moment there is: a machine that has forgotten everything and looks well.

*What TwinCut does:* it asks the kernel itself, ten times a second, by the first sequence numbers of three connections ([Is it still the same machine?](how-it-works.md#is-it-still-the-same-machine)).

*What would help:* a count of starts, or the time of the last one, beside `phase`. We asked for it in [#3369](https://github.com/boxd-sh/virtax/issues/3369).

## 2. A point does not say which moment it shows

`capture` is answered after 6 ms and the point is ready after 139 ms (the middle of 187 points of a Redis under load, on 0.1.29; the slowest took 211 ms and 1.2 s). The machine goes on all the while. The moment that the point shows is somewhere in that time, and a busy server answers dozens of requests meanwhile. `made` is a time of day, which cannot be compared with anything that went over the network.

*What TwinCut does:* it notes its place in the log before the call and after the point is ready. When a copy starts, it asks the copy's own kernel over TCP how much of each connection it has. That is exact to the byte, and nothing has to run in the machine for it.

*What would help:* how many packets or bytes the machine's network device had passed on in each direction at the moment of the capture. A program in front of a machine could then tell what a point holds before anything is made from it.

## 3. A machine whose worker is gone keeps its address until the worker is called dead

A machine can be removed once its worker says that it has stopped. When the worker is gone, nobody says so until the cluster calls the worker dead: after `dead_after`, which is 30 seconds by default. Until then the machine cannot be removed, and its address is taken. That is right, because the worker may be cut off and well. When we waited for it, a recovery took 8.6 to 14.7 seconds with `dead_after` at 15 (since 0.1.30 it is 30 or more), and all but one or two seconds of it was this ([`workers.ts`](../live/workers.ts)).

*What TwinCut does:* it does not wait. The copy starts at a free address and wears the old one inside ([When a worker is gone](how-it-works.md#when-a-worker-is-gone)).

*What would help:* a way to take an address from a machine that may still be running, for those who have made sure that nobody listens to it any more.

## 4. A worker that was cut off goes on running its machines

We cut a worker off with a firewall rule and let it back in later. It ran the old machine all along, learned that this machine was gone when it was reached again, and stopped it a few seconds after that. If a copy had been given the same address by then, two machines said that they had it. What was sent to the address reached the new one.

*What TwinCut does:* clients never speak to a machine, only to the gate, and the gate drops the old machine before a copy is made. The test waits until the worker has let go before it takes the next one.

## 5. A copy at another address keeps its old connections, but not its old address

A machine made from a point gets a new address when the network gives it one. The system inside puts it in place of the old one a moment after the machine goes on. The sockets keep the old address, so the connections are all there and none of them can say anything.

*What TwinCut does:* packet rules in the copy's own kernel, right behind the network card, put one address in the place of the other, and the old address goes on the loopback. Since the change comes a moment after the start, the keeper tries again until it has happened.

## 6. A machine that has just come back may not take a command yet

`machine.exec` right after a machine started from a point sometimes fails, while the network answers already.

*What TwinCut does:* what a copy has to be told before it may speak goes through `exec`, and is tried again for five seconds. Where the tests use it, they ask with `true` first.

## 7. A forced stop can meet a machine that is just starting over

In [a run on 0.1.27](https://github.com/devprashant19/TwinCut/actions/runs/52889374544) we lost a machine 300 times in a row, 75 times each by a kernel panic, a reset, a killed hypervisor and a removal, and asked for a forced stop as soon as the loss was noticed. What was left was gone within 1.6 seconds 299 times, and once, after a kernel panic, only after 31. We think that this one stop met the machine while it was starting over and was not taken notice of, but we have not seen it from inside.

*What TwinCut does:* it asks again every 150 ms until the machine says that it has stopped. It has not happened since.

## 8. Two machines that wake each other are slow on some servers

A gate and its machine wake each other for every packet. On a runner with two Intel Xeon 8573C processors, itself virtual, eight connections made 950 requests a second when the host put the two where it liked and 5,367 when they shared a processor. On an AMD EPYC 7763 it made no difference. We measured it with [`cores.ts`](../live/cores.ts); the figures are in [`cores.json`](../evidence/live/cores.json) and [`cores-elsewhere.json`](../evidence/live/cores-elsewhere.json).

*What would help:* a word at `create` for "near that machine", down to the processor.

## 9. A move that is called off is an answer, not an error

`machine.move(…, { wait: true })` does not fail when the cluster calls the move off. It answers with `calledOff` and the reason. The types say so, and we overlooked it: for three minutes [a keeper that could not move](https://github.com/devprashant19/TwinCut/actions/runs/53067613821) was asked to several times a second, and each time all seemed well. The worker it was to go to had been killed and started again, in a cluster whose workers are containers on one server. The reason was `round 0 of the machine's memory did not reach two: the other worker did not hold round 0: Invalid argument (os error 22)` ([the run that showed it](https://github.com/devprashant19/TwinCut/actions/runs/53069178060)). A machine made anew on that worker started without trouble.

*What TwinCut does:* it reads the answer, says why, and makes another keeper there instead.

*What would help:* an error, as when a call is refused, or a word on it in the comment of `move`.

## 10. A copy is placed on a worker whose processor cannot run it

A machine is shown the same processor for life, and a copy of it runs only where there is all of that. The cluster places copies without looking at it. On [four servers with different processors](https://github.com/devprashant19/TwinCut/actions/runs/53063368322), a copy went to a worker that could never run it, and that worker tried five times in about 100 seconds. The copy's `waiting` says what is wrong after the first try, some three seconds after the start: `processor 0: this host's processor lacks features the machine uses: leaf 0x7.0 Ecx …`. A machine in this state is `stopped` and wanted `running`, and `remove` is refused until somebody asks for a `stop`.

*What TwinCut does:* it reads `waiting` while it waits for a copy, takes the copy away after the first try, and never asks that worker again.

*What would help:* placement that knows processors, or a failure of its own kind at once. We asked for it in [#3367](https://github.com/boxd-sh/virtax/issues/3367).

## 11. Only the first worker makes disks from images

A disk from an image is made by the first worker by name, also when that one is dead. `image.oci` then waits for ever, and nothing says for what. We saw it when [the first of three servers was powered off](https://github.com/devprashant19/TwinCut/actions/runs/53068132917) and a new gate was to be made. Copies of disks are not affected.

*What TwinCut does:* it leaves a disk of each image that nothing ever runs from, and copies that.

*What would help:* another worker when the first one is dead, or a reason in the disk's state. We asked for it in [#3368](https://github.com/boxd-sh/virtax/issues/3368).

## 12. Before 0.1.30, a machine took no command while a point of it was taken

For the moment in which a point is marked, a machine was `paused`, and `machine.exec` was refused: `wrong-phase`, with `phase: 'paused'`. With a point every few seconds, a program that looks into its machines from time to time met that sooner or later. We did in [this run](https://github.com/devprashant19/TwinCut/actions/runs/53080212032). Nothing of the command had been done then, and the answer said so well enough to ask again.

*What TwinCut does:* the keeper needs no command in the machine that it protects, except to halt it when a gate [steps in](how-it-works.md#stepping-in-front-of-a-machine-in-use) or goes away again. It asks again for five seconds then. Its tests wait 200 ms and ask again.

*Since 0.1.30* a call into the machine waits for the end of that moment and is carried.

## 13. The address of a machine that is gone is soon given to another

In [a run that lost three workers in turn](https://github.com/devprashant19/TwinCut/actions/runs/53121425929), a copy was given an address 25 seconds after another copy had got it and been lost. There is nothing wrong with that. But a gate that keeps packet rules for the addresses it once knew holds them against the newcomer.

*What TwinCut does:* the gate lets go of an address as soon as none of its machines has it, and the keeper names each address before a copy starts there.

## 14. What points leave behind fills the pool

A point freezes what was written to the machine's disk since the last one, and such pieces are not put together again ([#3053](https://github.com/boxd-sh/virtax/issues/3053)). We met it from the far end. On 0.1.30, with a pool of 64 GiB, a machine that we lost again and again came back [284 times](https://github.com/devprashant19/TwinCut/actions/runs/53157311922) in one run and [271 times](https://github.com/devprashant19/TwinCut/actions/runs/53153712422) in another. Each copy writes to its disk as it starts, and each point after that kept its places. Then the pool had 15.8 GiB free, under the 16 GiB that it keeps for what is new. A disk that is there already cannot write then, so a copy could not go on, and a point was never ready. Nothing that clients had been told was lost.

*What TwinCut does:* it looks at the pool and takes points less often once little is left ([The keeper](how-it-works.md#the-keeper)). A point that does not get ready is given up. The test that loses a machine 300 times has a larger pool.

*What would help:* what is planned already, disk layers that are merged as those of memory are.

## What we did not have to work around

- **Points of a running machine take little time.** Most of our tests take one every four seconds, under load.
- **A copy is the same machine.** In all the bytes that were compared, no copy of software that behaves the same way each time ever said something else.
- **A point can be read on every worker** as soon as it is ready. Losing a worker needs nothing special but the address.
- **Labels are enough to keep state in.** A keeper that starts anew finds its machines, points and settings by them, and needs no database.
