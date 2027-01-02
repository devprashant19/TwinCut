# How it works

This page is for someone who wants to check the reasoning or change the code. The [README](../README.md) says what TwinCut does.

**Machine** means the one that is kept. **Client** is whoever connects to it, **service** is whatever it connects to. A **point** is a Virtax point: memory, disks and sockets of one moment.

## The log

Everything that crosses the gate becomes a record in one log, in one order: a connection opened, bytes in, bytes out, an end, a break. Bytes are first written down and then passed on.

One cursor delivers the log to the machine. While all is well it stands at the end. After a loss it is set back, and the same code brings the copy up to date. There is no second path for recovery that could differ from the first ([`core.rs`](../gate/src/core.rs)).

What the cursor does at each record:

| Record | While the machine is brought up to date |
| --- | --- |
| Bytes in | Skips what the copy has, gives it the rest |
| Bytes out | Waits until the copy has said them, and compares |
| A client connected | Connects, unless the copy already holds that connection |
| The machine connected | Waits until the copy does it too |
| An end | The same, on the side that it came from |
| A break | Breaks the connection off on the machine's side, once everything before it was sent |

Three rules hold at every step:

1. **An input is given only after every output before it was said again.** So the copy cannot see a request sooner than the machine did.
2. **Nothing new leaves before the whole log was said again.** What a copy says past the end of the log is kept back until then.
3. **The first byte that differs stops the gate**, and so does one more than the machine said before it ended a connection. A client never gets an answer from a copy that said something else than before.

Rule 3 is what makes the rest safe to try. If any assumption on this page is wrong for some software, the copy says something else and is refused.

## Where a point lies in the log

Virtax answers a capture call in some milliseconds, and the point is ready some hundred milliseconds later. The moment it shows lies in between, and nobody tells the gate where. So the gate marks the log just before the call (`mark-begin`) and once the point is ready (`mark-end`), and the exact place is found later, for each connection by itself, from the copy.

With the point the gate notes a **low** mark: the first record that the machine's kernel had not acknowledged at `mark-begin`. Everything before it is in the point for certain. The log from the low mark of the oldest kept point on is what has to be kept.

The gate also notes how much the machine had said on each connection at both marks. Where that is the same number, nothing was said in between, so it is known how far the machine was. A copy that was started may have said more by the time it is asked. That part is then said again and compared like the rest. A copy that says less than is known is refused.

A client that ends its side while a point is being taken makes a case that cannot be told apart afterwards. The gate holds such an end back until the point is ready.

## Asking the copy

The copy's kernel holds each connection as it was. It has no way to be asked, and nothing that runs in the machine could tell, for it would be as old as the copy. But TCP has to answer a segment that lies outside the window with an ACK, and that ACK states two numbers: what the kernel will send next, and what it expects next (RFC 9293, section 3.10.7.4). Minus the first numbers of the connection, that is how many bytes the copy has written and received.

The gate sends one byte that lies a billion places before the window and gets this answer ([`sys.rs`](../gate/src/sys.rs), `ask`). The software in the copy never sees it. Each connection is asked twice, because a keepalive that crosses the question gives a number that is one too low.

A reset as the answer means that the copy does not know the connection. That is right if it was opened after the point or had ended before it. If neither is so, this point is not used.

One case needs more care: a client that came and went while the point was being taken. Was it after the point, so that its request has to be given again, or before, so that giving it again would count it twice? The side that ends a connection first remembers it for a minute. During a capture that is the machine, because the gate holds the ends of clients back. So a connection that the copy does not know came later. But it remembers only so many, and a connection that it breaks off it forgets at once. So the gate counts what the machine has ended in the last minute, also what a copy ended once more in a replay. When that is more than the kernel is sure to hold, the gate first lets the machine finish what it was asked, and then lets nobody ask anything until the point is there, which takes about a tenth of a second. So nobody comes and goes. If one did all the same, for instance because the machine broke it off before the gate knew that it does such things, the point is never called ready, and the keeper takes the next one.

A kernel that remembers a connection knows it by its two ports, and may have had an earlier one between the same two. So the gate takes its ports one after the other, which makes it long until one comes again, and when a copy states numbers that cannot be of the connection it was asked for, it does not know that one.

An end that the gate has seen is always in the log before the point becomes ready. When a keeper dies during a capture and no other one is at work, the gate gives that point up after ten seconds, so that ends do not wait for ever.

## Joining

The gate now makes a socket for each connection that starts at the copy's numbers. Linux allows this with `TCP_REPAIR`: a socket is given its addresses, sequence numbers and options, and is connected without a packet.

Until all of them are there, the copy's kernel may send on a connection that has no socket at the gate. The gate's own kernel would answer with a reset, and the connection would be gone. So a routing rule lets only marked packets out to the machine, and only the gate's sockets are marked.

Clients were connected to the gate the whole time. For them nothing happens but a wait.

## The machine's door

A server lets only so many connections wait until it accepts them. When its backlog is full, Linux drops every further attempt without a word, the gate's own looks at the machine as well. That makes a trap. A server that works through one connection after the other waits for the request of the one it holds. If the gate holds that request back, because an earlier one in the log cannot be delivered yet, both wait for ever.

So the gate does two things. It connects to each port one client at a time, in the order in which they came, and the next one only once this one is up and the machine was seen to be the same. And it reads from a client only when the machine has let it in, so a request never stands in the log before the machine can take it. A copy accepts its connections in the same order as the machine did, because the log says which came first.

An attempt that was dropped would be repeated by the kernel after one second, then two. The gate notices sooner: when the machine answers a look that began after the attempt, the attempt was dropped, and the gate tries again at once.

A point can be taken while clients are at the door. The gate notes which, since the copy does not have to know them.

## Ends and breaks

A connection can end, or it can break, and the machine is told which. A server that takes half of an answer for all of it would do something else than it should. One that is never told that its client left would talk to nobody for ever.

A break is delivered like anything else in the log, but it differs in one way: a reset takes with it what was not sent yet. The log says that the machine got those bytes, so the gate waits until its kernel has sent them. A client that breaks off while its request is in the machine keeps its turn until the answer begins or the patience is over. The break would hide that answer, and then nobody could say when the next request may follow.

Some are gone without a word, because their host lost its power or its network. The machine could never find out by itself, because the gate's kernel answers in their place when it asks. So the gate asks the clients and services, and after 60 seconds without an answer it takes the connection for broken.

## Answers that no copy could give again

A copy that draws a random number draws another one than the machine did, says something else and is refused. For an answer like that there is only one safe moment to tell it: when a point holds it, because no copy will ever have to say it again.

`--cover PORT` names a port whose answers wait for that, and `--cover-opening PORT` holds back only the first few of each connection, which is where TLS and passwords have their random numbers. The gate writes such an answer down, tells the keeper that somebody waits, and passes it on once a point that began after it is ready. The keeper takes points one right after the other as long as anyone waits. If the machine is lost first, nobody has heard the answer, so whatever the copy says in its place is as good.

One thing would spoil this. Virtax answers the capture call before the moment that the point shows is surely over, and a copy runs on from that moment before anyone can ask it. If the machine gave a covered answer in between, the point might lie in the middle of it. The copy would have written the rest with other random numbers, and its kernel would only say how far it is, not that it is another answer. So while a point is being taken, the gate takes nothing from the machine on covered connections: it closes the window of each of them, lets no request in, and leaves new calls at the door ([`hush.rs`](../gate/src/io/hush.rs)). The machine writes its answer into its own kernel, where the point has it whole or not at all. Once the point is ready the gate opens the windows and takes what is there.

The machine has to know that there is no room before the capture starts. Otherwise it would still be sending, the gate would drop what it sends, and a kernel whose data was dropped tries again later and later: an answer could wait for many seconds on a slow network. So the gate asks the machine's kernel a numbered question on each of these connections, tells it that there is no room, and asks once more. The second answer shows whether anything arrived in between. Only when nothing did, the capture begins. This takes two round trips, and at most 300 ms.

What is left is an answer with a random number on a port that was *not* named, given in the very moment of a capture. There the copy's word counts for how far it was.

So the client waits for a point, some hundred milliseconds, and only on the ports that were named. `--excuse` is for the milder case: a date in a header, which may differ because nobody sends it back.

## Turns

When two requests are in the machine at once, it may handle them in either order. The log shows when they were given and when the answers came, but not the order in between. A copy that takes the other order counts differently and is refused.

With **strict** turns, the default, the gate gives the machine one client request at a time. The next one follows when the answer begins, or after `--patience` (a second) when there is none, as with a blocking read. While more of a request comes in, or while the machine waits for a service that it asked during this turn, it may take longer: twice the patience, or 10 seconds. After that, requests may race, and the status counts how often it came to that (`overtaken`). A client that ends its side right after a request keeps its turn like any other. Answers from services are never held back, since the request that has the turn may be waiting for one.

With **queued** turns the machine has as many requests at once as there are clients that ask, and a copy still takes them in the same order ([`queue.rs`](../gate/src/core/queue.rs)). This is for software with one thread that waits for its connections with `epoll`, such as Redis, Valkey or Node.js, on a machine with one processor. Such a server takes requests in the order in which Linux hands it the connections that have something to read. That is the order in which they came in, with one exception, and the exception is why free turns fail with Redis. Linux leaves a connection on its list after it handed it out, and takes it off only when the server asks for the next ones and nothing more has come in. A client that was just answered and asks again within that time finds its old place, ahead of others that asked before it. Whether it is that quick is a matter of microseconds, and another one in the copy.

The gate cannot see the list, but it can tell from the log when a connection is off it: once a request was answered that was given after this client's own last answer. To read that one the server has asked for the next ones since. So a client whose last answer is older than such a request may ask beside others at once. One whose answer is newer waits until the machine has nothing else. In practice a crowd of clients goes in together, then one alone, then the crowd again. Since the rule speaks of nothing but places in the log, and a copy is given each input only after the output that came before it, it holds in the copy as well.

Some requests go alone as with strict turns: the first of each connection, because the server has to let it in first, and those that come in several parts or are longer than 4 KiB, because the server may take in others between two parts. A client that sends the next request before it has all of an answer is found out by that, and its answers count for less: that something it said was read is then shown only by the answer to something that others asked later, and that its connection is off the list by one more of those. How long ago it spoke shows nothing, since a copy gets everything faster. The very first time this happens within one answer cannot be told from an ordinary request, and is left to chance. So are packets that overtake each other on the way to the machine. With `--service` queued turns are refused, because a service answers whenever it likes.

[`queued.rs`](../gate/tests/queued.rs) puts a model of that list in the place of the machine, with dice for the time that everything takes and other dice for each copy. CI runs a few hundred such worlds each time, and `SEEDS=10000000 cargo test --release --test queued` runs 10 million, with 14.7 million losses. No copy took another order. With free turns 5,100,589 of 10 million worlds ended with a refusal. [`worlds.txt`](../evidence/worlds.txt) is what that run printed. On the kernel's own TCP, a server that waits with `epoll` has up to 15 requests at once and is lost six times ([`run.py`](../gate/tests/net/run.py)), and a second machine takes in more than 100,000 requests in the same order beside it.

With **free** turns requests race. Even Redis, which has one thread, does not always take them in the same order again. The gate refuses such a recovery.

## Is it still the same machine?

Virtax starts a machine again after a kernel panic. It takes less than a second, the machine is called running all the while, and the new kernel answers at the same address. It answers old connections with resets and new ones with an empty memory. A gate that believed it would tell every client that its connection is gone.

Linux gives a new kernel away. The first sequence number of a connection is a hash of its addresses with a secret that the kernel draws when it starts, plus a clock. The gate opens three connections from fixed ports ten times a second, reads the numbers and calls the attempts off before the software hears of them. It also asks every other port that clients come to, since behind each may be a program of its own, and one that was seen to listen has to go on with that. The clock is the same in all three, so the *differences* between the numbers stay as they are for as long as that kernel lives ([`pulse.rs`](../gate/src/pulse.rs)).

A crash can fake four things: that a connection was accepted, that the machine opened one, that it ended one, and that it broke one. None of them counts before a look that began afterwards shows the same kernel, with something listening. When a process is killed, its connections end one after the other and its listening port may be the last to go, so the gate waits until 10 ms went by without another end (and at most 100 ms), and looks then.

The gate also takes the machine for lost after half a second without any answer. A busy machine whose backlog is full drops every new connection and is alive all the same. So a machine that does not answer the usual question is also sent an acknowledgement that belongs to nothing, and any kernel answers that with a reset. A copy that never answered so far gets more time, since its network may come up later than the machine.

While the machine is suspect, or has not answered for 200 ms, nothing more is read from clients. What they send stays with them. Otherwise an upload to a dead machine could fill the log before anyone said that it is dead, and the points would go.

The secret is part of the memory, so a copy has it too. A copy counts as brought up to date only after the gate has seen it there, and a point counts only after a look that began once the point was ready. Otherwise a machine that came up empty at the wrong moment could pass for the copy, or be captured as if it were the machine.

The keeper hears of the rest from Virtax: machines that stop or are removed. Virtax does not say who stopped one. A machine whose kernel died and one that its owner stopped look alike, so both are brought back, and so is one that somebody removed. To stop a machine for good, `unkeep` it first. A machine that is paused or hibernated is different, since only somebody who asks for it does that: the keeper leaves it alone, says so once, and takes no points of it. Its clients wait, and go on with it when it goes on.

## A second machine

With `--standby` the keeper makes a copy from the newest point while the machine lives, on another worker, and the gate brings it up to date. It does not stop there. It gets every input as the machine gets it, and does everything again a few milliseconds behind it ([`second.rs`](../gate/src/io/second.rs)). When the machine is lost, the gate gives it the first one's place. It has to catch up with what came in during the last moments and nothing else.

Two machines cannot have one address, and a connection cannot change the one it has. So the copy has a new address on the network and keeps the old one on its loopback, and its own kernel puts one in the place of the other in every packet, right behind the network card ([`mask.rs`](../gate/src/mask.rs)). No program in it notices. The same rules let it reach the gate and nobody else, until it is the machine. The gate asks its kernel about each connection, joins them, and compares, as after a loss.

Nothing depends on it. It is one more reader of the log, with a cursor of its own. If it says another byte than the machine did, or falls too far behind, it is given up, and the keeper makes a new one, less often each time if they do not last. If it is ahead, what it said waits for the machine to say it too: only what the machine said is told to anyone. When both are lost at once, there are the points.

While it is there, a silent machine is taken for lost after 100 ms and not after half a second: a wrong guess costs little when another machine is up to date. The gate asks every 20 ms then.

It costs as much memory and processor time as the first one. Without `--standby` a kept machine costs a gate and its points.

## When a worker is gone

The keeper puts the gate on another worker than the machine, if there is one ([`place.ts`](../packages/keeper/src/place.ts)). A copy goes where the machine was, unless that worker is dead or full, or the gate is there. So after the loss of a worker the two may share one for a while, and the next recovery takes them apart again. A full worker is one whose machines were given all that it may give by the cluster's own count. If the cluster says that there is no room after all, the next worker is asked. When none is left, the keeper waits and asks again every few seconds. It does the same when the cluster has no leader or does not answer. That says nothing against a point, so no point is given up for it.

A point is used only once it is ready, which means that all of it is in the pool, where every worker can read it. One that is still not ready after 30 seconds, and after 20 times as long as the one before it took, is given up, and another is taken. A copy on another worker therefore starts like any other. The old machine is what is in the way. Its address is free only when it has been removed, and Virtax refuses to remove a machine that its worker has not stopped, until it calls the worker dead (`dead_after`, 30 seconds unless the cluster says otherwise).

Workers can have different processors. A machine is shown the same processor for life, and a copy only runs where there is all of it. Virtax places copies without looking at that, and a worker that lacks something tries again and again. So the keeper reads what the worker says of the copy, leaves it after the first try, and goes to another one. The gate's own machine does not depend on that. If no worker that is left can run the next gate from the point that was taken of the last one, the keeper starts a machine from that point's disk on a worker that is there, takes a new point of it, and makes the gate from that.

So the keeper does not wait for that. It asks for the removal, and if the address is not free a quarter of a second later, it starts the copy at another one ([`seat.ts`](../packages/keeper/src/seat.ts)). The copy wears the old address inside, as a second machine does. The gate knows both, and its clients know neither. The removal goes on in the background, and is asked for again and again until Virtax carries it out. If only the gate's own worker has room, the keeper waits a little longer first, because the two should not be lost together.

This is safe because of the gate, and not because the old machine is known to be dead. Two machines may run at the same time, but the gate let go of the first before it told the keeper to make the second, and nobody else hears either. Only the connections that a machine makes itself could tell somebody something. They have to go through the gate, and a copy with a new address may reach nobody else until the old machine is gone.

A silent worker need not be dead. It may be cut off from the others and run the old machine all along. That machine cannot do harm: clients speak to the gate, and the gate let go of the old machine before the copy was made. When the worker is reached again, Virtax tells it that the machine is gone, and it stops it some seconds later. If the copy has the old address, two machines say until then that they have it, and Virtax sends what is meant for it to the new one. The old one has had no input since it was cut off, so what it sends again was said by the copy long before, and the gate's kernel drops it as a repetition. Software that talks without being asked, by a clock, could get a few bytes in at the wrong moment here. If the old one reaches a service by itself and not through the gate, that is not covered.

## Stepping in front of a machine in use

`keep` gives the gate an address of its own, and clients have to go there. With `--in-place` the gate takes the machine's address, also while clients are connected to it. They stay connected ([`met.rs`](../gate/src/met.rs), [`step-in.ts`](../packages/keeper/src/step-in.ts)).

Everything that takes long is done first: the gate's machine is made ready and removed again, and only its point and a disk are left. Then:

1. The machine is halted. Packet rules in its own kernel drop all that comes in or goes out. A small program in it lists the connections to the ports that are kept, with what both sides once agreed on and will never say again: how windows are scaled, how large a segment may be, whether segments have time stamps. Clients at any other port would lose their connections. If there are some, it is not halted, and `keep` says which ports to name.
2. The keeper takes a point of it as it stands there, and removes it. The machine lives on in that point.
3. The gate starts at the address that is free now, and a copy from the point starts at another one. The copy has all the connections, and believes that it talks to the clients at its old address. Its own kernel leads that to the gate, as for a [second machine](#a-second-machine). It may speak only once nothing is left of the machine.
4. The gate asks both kernels of each connection how far they are, the client's and the copy's, and builds its two ends in between. Its log begins there, as if it had been there all along and nobody had said anything yet. What was on its way is sent again by whichever kernel has not heard that it arrived. A client is asked the way a keepalive asks, so that a firewall on the way lets it through. One that is gone by now is in the log with its break.

The numbers have to fit together. If a client heard more than the machine in the point has said, the machine went on after the point, and that connection is given up. The rules in step 1 are there so that this cannot happen.

**It can be called off.** The halt ends by itself after a minute, also if the keeper is gone by then, for the end of it is in the packet rules. If the point is not ready within half of that, or anything else fails before the machine is removed, the keeper lifts it, and clients have seen a pause. If a step fails later, a copy from the same point starts at the old address, without a gate, and goes on with the same connections.

Right before the machine is removed, the halt is made nine minutes long. Virtax may need up to three to remove a machine, and it must not say a word meanwhile that the copy does not know of. If the keeper is lost in that time, the next `keep`, `unkeep` or `start-over` looks for the machine that the point was taken of. If it still runs, it goes on as it is, and the point is dropped. If it has stopped, its removal is finished, and the point has all of it. If no command comes, clients wait for those nine minutes at most and the machine goes on by itself.

**The way back is the same one.** `unkeep` halts the machine too, and then takes a last point. So nobody was told anything that is not in it. Once the gate is gone, a copy from that point gets the address and the packet rules are taken out of it. Connections break then, since the gate's kernel had other numbers than the machine's. It is done only while the gate says that all is well, and if it fails before the gate is gone, the gate goes on as it was. With `--even-if-lost` the machine gets its address in any case, as it is.

**What breaks.** Connections that are just beginning or ending at the moment of the halt are reset on both sides. So are those that the machine has made itself, to a database for example: they do not go through the gate. Its programs hear that as soon as the copy speaks. The other side hears it when it next sends something. As with any connection that breaks, the last request on it may have been carried out without an answer. `keep` says how many there were.

**What the machine sees of new clients.** Whoever connects later connects to the gate, and the gate connects to the machine. Without `--in-place` all of them seem to come from the gate's address. With it, that address is the machine's own, so they seem to come from 192.0.0.8 instead, which belongs to no network. Software that lets clients in by their address has to let that one in, for example with a line in `pg_hba.conf`. A rule like `samenet` does not cover it. As it stands for every client, such a list no longer tells them apart.

## Calls to services

The machine reaches a service through a port of the gate (`--service`). In a replay the copy opens the connection again and asks again. The gate compares the question with the log and gives the answer from the log. The service hears of it once.

If the machine is lost between the question and the answer, the answer is waited for and logged as usual. The copy gets it in its place.

## A request that kills the machine

Bringing a copy up to date gives it the request that the machine died of, and it dies too. That request has to go, and nobody says which one it is.

At each death the gate notes which requests waited for an answer. When the machine dies again soon after it was brought up to date, the gate leaves one of them out of the log. A break of that connection takes its place, and points that may hold the request are set aside. But this is only a **trial**. The next copy has to say every byte that anyone was ever told, as always. Then it has to live for two seconds more, and until then nothing new leaves and nobody hears of anything. If it does both, the request is gone, and its client hears that its connection broke. If the copy says something else or dies again, the request is put back in its place, and another one is tried.

So the gate may guess wrong without doing harm. A request that anyone heard of cannot go: a job that was started and then counted for someone else, a message that was passed on to a listener, a call to a service. The copy without it would not say what the log holds.

What it tries first:

- **At the second death**, only the first request that waited both times, was new when the machine first died, and came after all that the machine had begun to say by then. If there is none, nothing is left out, since two losses may be chance.
- **From the third death on**, any that waited each time: new ones first, from the oldest, then those that had waited for long. A worker that waits for a job has its request open at every death, and is not what the machine dies of.
- **After four in vain**, all of them at once, because two clients may have sent the same thing.

It is not enough to take what came in last. Redis takes a tenth of a second to die of a request, and by then the gate has given it the next one. A copy finds both before it, and may answer the other one first.

A connection that the machine ended is an answer as well. Some protocols have no other. And a request that came in behind another one of the same client is looked at too, once the first was answered.

A copy that dies before it has caught up counts as a death. One that never started does not, and neither does one that was refused for what it said.

The gate cannot tell a request that kills from one that was open during two losses from outside, a few seconds apart. The client of that one loses its connection, and its request was not carried out. In the simulated world, which has far more losses than any cluster, that happens to about one in fifty of the requests that are taken out.

If nothing helps, the keeper tries the points it has and [gives up](#the-keeper).

## Going back to a request

A point is a moment every few seconds. A point and the log together are every moment since. `twincut rewind redis --before FLUSHALL` ends the log right before the last place where a client said those bytes, and brings a copy up to that end. What came before them in the same piece stays. Every byte is compared on the way, as in any recovery.

Clients were told of what came after, so their connections break. Services keep what they were asked in the meantime. It reaches back as far as the oldest kept point.

## Looking at the past

A point and the log are also a record of every moment since that point. `twincut scene` makes one of them come true again, beside the machine and without touching it ([`scene.ts`](../packages/keeper/src/scene.ts)):

1. The gate's program reads the log on the gate's disk, cuts it off right before a request, and keeps only what a copy of the nearest point before it needs ([`past.rs`](../gate/src/past.rs)).
2. A copy of that point starts on a network of its own that has nobody else in it, with no way out.
3. The program goes into the copy, puts the addresses of the machine and of the gate on its loopback, and plays the log to it there. The clients and services are all this one process ([`io/scene.rs`](../gate/src/io/scene.rs)). It is the replay that a recovery uses, with the same comparison of every byte.
4. The copy stands there as the machine did at that moment, with its connections open. `vx machine exec` can look around in it, and also change things, since nobody else will ever hear of it.

`twincut bisect` does that many times. A check says whether all is well in a machine. It has to fail now and hold at the oldest point. In between lie some tens of thousands of requests, and one of them made the difference. The log is copied once, so that all looks are at the same past. Then three machines at a time live up to a quarter, half and three quarters of what is left, and the check is run in each. That leaves a quarter each time, and in the end one request. The gate is told to hold on to the points meanwhile (`pin`).

It finds what one request did. If something broke only through two requests together, it names the second one. It reaches back as far as the points do: `--history` keeps older ones for that, spaced over the time that was asked for, as long as the log fits in the gate's memory.

## Changed from inside

All that the machine is told comes through the gate, except for what somebody does in it: a shell, a program that was put there. The log says nothing of that, and every point taken afterwards has it. But the log is what makes it show. Two copies, one from an old point and one from a new one, are alike once both have heard the same requests. Where they are not, something else changed the machine in between.

`audit` starts copies from the oldest and the newest point, lets each hear everything up to now, and runs a command of yours in both that prints what should be compared. If that differs, it looks at the points between, several at once, until two neighbours are left ([`scene.ts`](../packages/keeper/src/scene.ts)). A copy that is refused counts as different too, because then a client was told something that does not follow from the requests. Without a command, that is all it looks for. The machine itself is not touched. What the command prints has to follow from the requests alone. A time or a memory address in it would look like a change.

`heal` goes back to the point before the last one without the change. That last one may have been taken while somebody was at it, and a command that was not done yet would be in its memory, and be done again in the copy. A second machine from there catches up beside the one that lives, as with [`--standby`](#a-second-machine), and every byte it says is compared with what clients were told. Once it is level, the gate stops letting requests in, waits until both have answered the same, and lets the new one take the other's place. Nobody loses a connection or a write, and the points that hold the change are given up, so that no later loss brings it back.

If a client was told of the change, the copy from before it says something else. It is refused, and the machine goes on as it is. A number that somebody has seen cannot be taken back behind their back. `rewind` is left for that, and it breaks connections openly.

## How much is kept

The log from the oldest point on is held in the gate's memory, up to `--hold` MiB. The keeper sets that to a quarter of the gate's machine, so 128 MiB of 512. When the log is longer, the gate gives up points, the oldest first, and at last the only one. The keeper takes the next point early once what came after the newest one fills a quarter of the room, at most once a second. So a machine that moves less than about 64 MB in a second always has a point. One that moves much more may have none, and is lost if it dies then.

What is on its way is held besides the log. When either side of a connection is 1 MiB behind, the gate stops reading from the other side. That holds for what a copy says beyond the log, and with `--sync` for what waits for the disk, too. While there is no machine, nothing is read from clients or services.

## When the gate is lost

The gate writes its log to a file. Each record has a checksum. A last record that was not written to its end is dropped. When only the gate's processes died, nothing that it describes was passed on. After a power cut it may also be a record whose end reads as zeros from the start of a disk block on, and then more than that may be missing (see below). Any other damage makes the file unusable, because it might hide an answer that somebody was given. With `--sync` the gate can tell the two apart: the log says now and then how much of it the disk has for certain. What it does not have yet may be missing anywhere after a power cut, since blocks are written in any order. Nothing followed from that part, so it is cut off. If what is damaged was there for certain, or there is no `--sync`, the gate takes the log from its mirror. Without one it does as described below.

A gate that writes a log is two processes. The first does next to nothing: it opens every connection to clients and services, and keeps a second hand on each. The other one is the gate. When that one dies, whether it was killed, ran out of memory or hit a mistake of its own, its kernel says nothing to anyone, because the connections are still open in the first process. That one starts a new gate from the log and gives it the connections. The machine is then brought back from a point, as after any loss, and nobody has to connect again.

For this the log and the connections have to agree to the byte. What a client says is looked at, written to the log, and only then taken from its connection. So a gate that died in between finds it in both, and takes what the log has already from the connection. For the other direction the kernel knows how much was given to it, and the log has the rest. What a client has not received yet stays in the log, also when no point needs it any more.

Behind a client that reads slowly, the gate leaves what the machine says in its own kernel, so that the machine has to wait as well. But that kernel has told the machine that it arrived, and a point that is taken now holds it as delivered. No copy would ever say it again. So the log gets it too before the point counts.

If the first process dies too, the connections are gone, but the log and any point still rebuild every answer that was given. The gate's disk is written without waiting, which is enough when its processes die. With `--sync` nothing leaves before the disk has it, and then it also holds when the gate's whole machine dies.

**When the gate's machine starts again and there was no `--sync`, or the log is damaged**, the last part of the log may be missing, and nobody can see that from the file. A copy made from it could forget what clients were told. But the machine has everything as long as it runs. So the gate keeps a note beside the log of which machine that is, and by what its kernel is known. It writes it only once that machine has all that clients were told, and takes it back before a copy hears anything ([`standing.rs`](../gate/src/standing.rs)). If the same kernel still answers there, the gate begins a new log in front of it and the keeper takes a new point. Clients connect again, and nothing they were told is forgotten. If the machine is gone as well, or the note is, nothing is brought back from a log that may be short: the gate says so, clients wait, and what happens next is for you to choose. Until the first new point is ready, a loss of the machine cannot be undone.

When the file has grown to a few times what the points need, it is written anew beside the old one and takes its name. That can keep a disk busy for a while, so a forked copy of the gate does it, from the memory as it was at that moment. The gate goes on meanwhile. What comes in goes to the old file and is copied behind the new one, and the new one takes the name once both hold the same.

**When the log cannot be written**, because the disk is full or broken, the gate stands still ([`still.rs`](../gate/src/io/still.rs)). It takes nothing from any connection and passes nothing on, for the next gate would know nothing of it. Clients wait, and none is cut off. `twincut status` says why under `log.stuck`, and the keeper says it once. The gate tries again ten times a second, and goes on where it stood as soon as the disk takes the log. A record of which the disk took only the first part is then written over from where it begins. If the disk said that it lost something it had taken, nobody knows what is in the file, and all of the log is written anew from the gate's memory.

When the gate's machine is lost for good and there is no mirror (below), but the machine runs on, `keep` with the same `--port` puts a new gate in front of it, at the old address. The points behind the old gate are of no use to the new one, which has not seen what came after them. They go once it has a point of its own. When both are lost, the points are all that is left. Each of them carries in its labels what it takes to make the machine again, and the gate's address. `start-over` uses that: the machine is what it was at the newest point, at the same two addresses. The old points stay until the new gate has one of its own, so when a step of this fails it can be done again. For the same reason `unkeep` does not remove the points of a machine that does not run, unless it is told to with `--even-if-lost`. A gate's disk is a copy of one that the first gate left behind. In Virtax one worker makes all disks from images, the first by name, and when that one is gone, nobody does.

## When the gate's machine is lost

With `--mirror`, a small machine on another worker takes the log as it is written, and says how much of it it has ([`mirror.rs`](../gate/src/mirror.rs)). Nothing goes to a client or a service before the mirror has it. When the gate's machine is lost, another one gets its address and the log from the mirror, and builds the gate's end of every connection again. The log says how each one began. How much a client has received, its own kernel says when it is asked with a byte outside the window, just as the kernel of a copy does. The rest is sent again from the log. Then the machine is brought back from a point, as after any loss. Clients see a pause and nothing else.

**Clients have to be woken.** What a client said while there was no gate is lost, and its kernel says it again after 0.2 seconds, then after 0.4, and so on, twice as long each time. After an outage of 15 seconds it would sleep for another 10. So the next gate compares what each client has sent with what is in the log. Where something is missing, it tells the client's kernel that there was no way to the host. TCP takes one doubling back for each such message (RFC 6069), and sends at once when that time is over already. A client whose kernel does not know this waits as it would have.

**An acknowledgement is a promise too.** Once the gate's kernel has told a client that its bytes arrived, the client forgets them. If the gate's machine is lost before the mirror has them, nobody has them any more. So what the kernel says to clients and services goes to the gate first, through a network device of its own ([`acks.rs`](../gate/src/acks.rs)). The gate lowers the number to what the mirror has, and tells the client the rest when the mirror has more. To the client this is a slower network. Someone who calls is told that they are connected once the mirror knows how that connection began.

**A new machine at an old address has to be silent.** Its kernel knows none of the clients and would answer the next byte of each with a reset. The same device prevents that, since what no gate reads there goes nowhere. It has to be so from the moment that the machine has the address. The next gate is therefore made from a point of the first gate's machine, taken when its kernel was silent already and no gate had run on it.

**There is one gate.** The mirror takes the log of one gate only. Whoever wants to be the next one asks it for the log, and from then on it takes nothing from the one before. That one can then not pass anything on either, also if it was only cut off and not dead. When it reaches the mirror again it is told so. It is `fenced` then: it says nothing to anybody any more, not even that something arrived. If there is another gate, the keeper removes this one. If there is none, somebody who has the key took the log and did not go on with it. Then the keeper gives this gate another mirror, and it goes on. That is safe, since clients know one address, one machine has it at a time, and this is the one. So nobody was told anything that its own log does not have.

**Who only calls cannot fill the log.** With a mirror, each call is in the log before it is answered. So the gate takes 4096 in ten seconds that were not followed by anything, and 1024 from one address. One more gets no answer, as if it had been lost on the way, and its kernel calls again after a second. While somebody floods the gate with calls from made-up addresses, others wait for a place too. Those who are connected notice nothing.

**When the mirror is lost, clients wait**, since the gate cannot keep its promise. The keeper gives the mirror three seconds. Then it takes the mirror's label away and tells the gate to go on alone. The order matters: the next gate is made only from a mirror with that label, so none ever begins with a log that lacks what the last one said alone. After that the keeper makes another mirror. It gets the whole log first, and clients wait for that too. As long as there is no mirror, connections break when the gate's machine is lost. When there is one again, the kernel may have told a client in between that something arrived which the gate has not read yet. If the machine is lost at just that moment, that client's connection is broken, and no other.

Some cases stay open. A firewall between the gate and a client that drops what is outside the window hides that client, and it is given up after `--silence` seconds. A client that was told that it is connected, and that the gate had not let in yet, gets its data in the smallest pieces that TCP knows. And when the workers of the gate and of the mirror are lost at the same time, it is as if there had been no mirror.

## The keeper

The keeper ([`keeper.ts`](../packages/keeper/src/keeper.ts)) takes the points and carries out recoveries. It keeps nothing to itself: what a machine needs to be made again is in a file on the gate's machine and in the labels of each point, and everything it makes has a label. It can be killed and started again, and the next one goes on from what the gate and the cluster hold. A half-made gate is removed, and a point that nobody waits for any more is given up when the next one begins.

How long a pause is depends on how much the copy has to catch up with. So a point is not only due every `--every` seconds. The gate counts for how long the machine has really worked since the newest point, and the keeper takes the next one once a copy would need longer than `--pause` seconds for the same. How fast a copy is for this software it learns from each recovery.

**The storage pool is not endless.** A point freezes what the machine has written to its disk since the last one. Virtax does not put these pieces together yet ([their issue](https://github.com/boxd-sh/virtax/issues/3053)), so each keeps one or two places of 64 MiB until the machine and its disk are gone, also when the point was removed long ago. A full pool would be worse than a loss, since then no machine on it can write. So once less than a quarter of the pool is free for that, points become rarer: with half of that quarter left they are 4 times as far apart, and with a quarter of it 16 times ([`room.ts`](../packages/keeper/src/room.ts)). `keep` says so. A recovery then has more to catch up with. A machine that writes nothing to its disk costs next to nothing.

Several keepers may run for one machine. The one at work tells the gate so every second. Another one can take over once the gate has heard nothing for three seconds, and until then the gate refuses it every step of a recovery. One that only stands by says so, since nothing that it was told counts before it is at work.

**When the cluster's API is away**, such as for an upgrade, the gate goes on passing everything through. A machine that is lost in that time comes back only after it. The keeper says once that the cluster does not answer, asks again after a wait that grows to five seconds, and says once that it is back. Of a command that got no answer it does not know whether the gate has heard it. What only asks is asked again, and so is what does no harm twice, such as `lost` or `expect`. For `take-over` and `change-over` it reads from the gate's status whether that has begun, and tells the gate once more only if not. When the status does not show that the gate has gone on with a copy, the keeper makes another one, since a copy may be asked only once. So a copy that was catching up all the while is not thrown away, and no point is held to be bad because nobody could be asked. `rewind` goes back further each time. It is never said twice, and whoever asked for it hears that nobody knows. The keeper ends when the gate itself is gone for good and nobody else has its log: when its machine was removed, or its worker is dead, or its program has not run for 30 seconds.

**What is fixed.** The gate's ports, services, turns, patience, covers, excuses, memory, address, `--sync`, `--mirror` and `--in-place` are fixed when it is made. They are written down where it runs. `keep` compares what it is asked for with that, and when something differs, it names it and changes nothing. What it is not asked for it does not compare. The rest concerns only the keeper, and counts from the moment that a keeper with it is at work. `--gate` counts when a gate is made.

**In the cluster itself.** With `--in-cluster` the keepers are machines too ([`staff.ts`](../packages/keeper/src/staff.ts)), and nothing has to go on running elsewhere. There are two, on different workers, and as far from the machine and its gate as the cluster has room for. Virtax starts a keeper again when its program ends. When its whole machine is lost, the other one is at work three seconds later, and sees to it that there are two again. After the loss of a worker both may be on the same one. When there is another worker, one of them moves there while it runs.

Each keeper's machine has a copy of the program, which is one file for Node.js. The key to the cluster's API is a secret of the cluster, so no list of machines shows it. A keeper's machine can open connections to the addresses of the API and to nothing else. Virtax lets no machine open one to a server of the cluster, so the API needs a name or an address for the outside. `--api` says which, if it is not the one in `VIRTAX_API`.

When it is a name, the rules of the keepers' machines hold the addresses that the name has. The keeper at work looks them up once a minute, and lets all keepers reach the new ones. One that the name has no more stays for an hour, since a connection may be open to it. If the name cannot be looked up, or has only an address such as `127.0.0.1`, `keep` says so before it does anything, and later the rules stay as they were. One case is left: if a name gets other addresses and the old ones stop answering within the same minute, no keeper reaches the API any more to change its own rules. Then `keep --in-cluster` has to be said once more. Names are looked up through the cluster's name servers, so a question for a name does get out of a keeper's machine.

**Whoever gets into a keeper's machine has the cluster.** A key of Virtax may do all that the person may who made it, and there is none that may do less. What a keeper needs is much anyway: it makes and removes machines, reads and writes in them, and runs commands there. So give the keepers a key of their own (`vx key create --name`, with `--expires` if you renew it in time), which can be taken back without touching any other. Saying `keep --in-cluster` again with another key in `VIRTAX_API_KEY` replaces the keepers and the secret. `twincut events` shows what the keepers have said, and `twincut status` which of them is at work.

**When workers are far apart.** A copy takes in one request after another, so each costs a round trip between it and the gate. Within a data centre that is nothing. Between regions it is most of the time that a recovery takes: with 30 ms, 7,000 requests need more than three minutes. So the gate says how far away the copy's kernel is, by the questions that it asks it anyway, and how much of the log is left. When distance is what a copy waits for and it would need more than ten seconds more, the keeper gives it up, makes another one from the same point that is nearer, if need be on the gate's own worker, and goes there first from then on.

With `--mirror --in-cluster` everything that TwinCut is made of exists on two workers. Any one of them can be lost, with all that is on it.

The order in a recovery matters. The gate is told `lost` before anything new can take the machine's address. Otherwise the old connections of the gate would send to a kernel that does not know them.

A copy runs on disks of its own, which are removed when nothing holds them any more. The disk that the machine was first made with is never touched. It is not used again after the first loss, and yours to remove.

It tries the newest point, then the older ones, then the newest one again at the pace of the original, for software in which the order of events depends on time. If all are refused, it gives up. Clients still wait at that point, and nothing wrong has reached them.

That lasts. The reason is written down on the gate's machine, `twincut status` shows it, and no keeper tries the same points again, however often it is started. The keepers in the cluster stay there and wait for what somebody decides. `keep --try-again` tries all points once more, `rewind` goes back to before a request, and `start-over` restores the newest point the ordinary way.

## Who may talk to what

The gate, its mirror and the machine are in the network that the machine was in from the start, and TwinCut puts no wall around them. What each of them takes, and from whom:

| | Who can reach it | What it asks for |
| --- | --- | --- |
| The gate's ports | Everybody in the network | Nothing. Passwords and TLS are between the client and the machine, as before |
| The machine's own ports | Everybody in the network, past the gate | The same. The log has nothing of what is said there, so no client should go there |
| The mirror, port 7000 | Everybody in the network | The key of this gate, within a second |
| The gate's commands | Whoever may run something in the gate's machine | The key to the cluster's API |

**The key of a gate and its mirror** is 32 random bytes that the keeper makes with the gate. It is in a file that only root can read, on the machines of the gate and of the mirror, and in the point that the next gate is made from. It is not in any label, event, log or command line. Whoever has the key to the cluster's API can read it there, and could do everything else as well.

Both have to prove that they have it before anything of the log is said ([`mirror.rs`](../gate/src/mirror.rs)). Each thinks of 32 random bytes, and the other one answers with an HMAC-SHA-256 of both, of the address that was called, and of which of the two it is. So an answer that somebody heard is good for no other time, place or side. Every message after that has an HMAC too, with a key that both make from the same numbers, over how many there were before and what it says. Where one does not fit, the connection ends and the gate calls again. A stranger is told nothing, is not the next gate, and does not make the gate a former one.

At most 32 callers can be at it at once, and four from one address. When one more comes, the one that has been at it for longest has to go. A gate needs a few milliseconds, so whoever calls and says nothing keeps no gate out.

**What the key does not do:**

- It hides nothing. The log is in clear text on the disks of the gate and of the mirror, and on the way between their workers, with all that clients and the machine say to each other. Where clients use TLS up to the machine, the log has what they sent, and that is encrypted. For the rest it takes a network between the workers that is, and disks that are.
- Whoever can hold up or drop what is between the gate and the mirror can still make clients wait, until the keeper has the gate go on without a mirror.
- A gate that was made before there was such a key has none, and gets no other mirror. The keeper says so, and `unkeep` and `keep` make a new gate.

## How this is tested

- [`model.rs`](../gate/tests/model.rs) runs the decisions against a simulated world: a server with shared state, clients, a payment service, points at any moment, deaths at any moment, requests that kill the server, and others that wait for something that never comes. It keeps its own books of what each client was told. `SEEDS=5000 cargo test --release` runs more of it.
- [`queued.rs`](../gate/tests/queued.rs) does the same with many requests at once and a server with one thread, on a model of the list from which Linux hands out connections.
- [`run.py`](../gate/tests/net/run.py) runs the program with real sockets in network namespaces. The stand-in for a machine can save its memory and connections and start again from them.
- [`broken/`](../gate/tests/broken) has a small patch for each rule of the gate that breaks this rule and no other. [`try.py`](../gate/tests/broken/try.py) puts each into a copy of the gate, runs the tests above, and says which of them noticed. Some faults show on real TCP only when two things meet, so those tests get up to three tries. One that nobody notices is a hole in the tests, and fails the build.
- [`live/`](../live) does it on Virtax with Redis, Postgres and Node.js, and kills machines in four ways: kernel panic, reset, the hypervisor's process killed, the machine removed. A run fails when a client was told something wrong, when it waited for longer than the limit that is saved with the figures, and with strict turns also when the newest point was refused and an older one had to do.
- [`live/workers.ts`](../live/workers.ts) does it on a cluster of three workers, each a container on one server, and takes away the one that the machine is on: it is killed, or it is cut off, lives on and comes back. [`live/gates.ts`](../live/gates.ts) takes away the one that the gate is on, while a [stranger](../live/stranger.py) in the same network asks the mirror for the log. [`live/gate-worker.ts`](../live/gate-worker.ts) does that where nothing mirrors the log, so that connections break. In [`live/inside.ts`](../live/inside.ts) the keepers run in the cluster too, and two workers are lost in turn with whatever is on them.
- [`servers.yml`](../.github/workflows/servers.yml) does the same on servers that are really apart. Each is a runner of its own at GitHub, and they join an encrypted network that the run makes for itself ([`link.py`](../live/link.py)). The machine's server is cut off and comes back, then the gate's, and last the one that has both is powered off for good.
- [`live/heal.ts`](../live/heal.ts) changes a value from a shell in the machine while clients write, looks for it with `audit`, undoes it with `heal`, and lets the same judge read what the clients were told. In the end a client reads the changed value first, and then `heal` has to refuse.
- [`try.yml`](../.github/workflows/try.yml) is for trying it in a fork, with one click. It tells on the page of the run what happened, and leaves what the clients wrote down for anyone to judge.
- [`live/controls.ts`](../live/controls.ts) loses machines behind the gate as it is, and in the same ways behind gates that were built with four of those patches: one takes any kernel for the machine's, one does not ask a copy how far it is, one lets several requests in at a time, and one compares nothing. No switch of the gate does that. Without the first and the last one, clients are told something wrong. Without the other two nobody is: a copy then says something else or nothing at all, the comparison or the clock refuses it although its point was good, and the clients wait. What has to come of each is written in [`safeguards.ts`](../live/safeguards.ts), and the run fails if anything else does.
- [`proof/check.py`](../proof/check.py) reads what the clients wrote down and says whether one server, asked every question once, could have given those answers. Each live run keeps all of that next to its verdict ([`history.py`](../proof/history.py) has the form), with the version of Virtax, the gate's commit, the kernel, the processor, and each copy that was refused. A run that fails keeps what its clients had written down until then. Where a history is missing, for instance because it is over 8 MB, the file says why. `python3 proof/check.py evidence/live/` judges them again without a cluster. It fails when a saved verdict is not what the history shows, and when clients were told something wrong in a run that was not made to show that. [`test_check.py`](../proof/test_check.py) spoils a history in eleven ways, and each has to be found for what it is.
