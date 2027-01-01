# More to try

## Without a server

Fork this repository, open *Actions* (GitHub asks once whether workflows may run there), choose *Try it* and press *Run workflow*. The job installs Virtax on its runner, loses a Redis four times under its clients, and tells on the page of the run what happened. It takes about four minutes, and needs no secret and no account besides the one at GitHub.

## On a server of your own

[Try it](../README.md#try-it) in the README installs Virtax on a fresh server and builds everything. This goes on from there.

## A machine to begin with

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

It prints an address, and clients connect there. It goes on to say when a point is ready, when the machine is lost, and how it came back. `pnpm twincut` alone says what else it can do.

## A machine in use

`keep` can also step in front of a machine that has clients already. The gate takes the machine's address, and the clients keep their connections:

```sh
pnpm twincut keep redis --port 6379 --in-place
```

Name every port at which clients are connected, or it does not begin. Those that connect later seem to come from 192.0.0.8, so software that lets clients in by their address has to let that one in.

`pnpm twincut unkeep redis` gives the address back. Connections break then, and nothing that clients were told is lost.

## Another moment

If somebody deletes everything, look at the machine as it was right before. This makes a copy that reaches nobody, and the machine itself goes on:

```sh
pnpm twincut scene redis --before FLUSHALL
```

Or go back to there. This breaks the connections, because clients were told of things that are gone now:

```sh
pnpm twincut rewind redis --before FLUSHALL
```

When something is wrong and nobody knows since when, `bisect` finds the request. The check runs in copies of the machine, and says with its exit code whether all is well:

```sh
pnpm twincut bisect redis -- sh -c 'test "$(redis-cli get limit)" = 100'
```

It reaches back as far as the points do. `keep --history` keeps older ones for that.

## A change that no request made

Somebody with a shell in the machine can change what it holds, and the log says nothing of it. Keep it with `--history 600`, change something behind its back, and ask whether that shows. `MACHINE` is the id that `vx machine list` shows for it, and the command prints what is to be compared:

```sh
vx machine exec MACHINE -- redis-cli set limit 1000000
pnpm twincut audit redis -- redis-cli get limit
```

`audit` names the two points between which it was done. This undoes it while everybody stays connected:

```sh
pnpm twincut heal redis -- redis-cli get limit
```

It does not if a client was told of the change already. Then only `rewind` is left.

## The runs behind the figures

```sh
pnpm tsx live/rounds.ts 12                  # killed in four ways; "queued", "full" and "standby" do what they say
pnpm tsx live/plain.ts 12                   # the same with an ordinary restore
pnpm tsx live/software.ts redis postgres    # one kind of server after the other
pnpm tsx live/past.ts 3                     # find the request that broke it
pnpm tsx live/step-in.ts 6                  # step in front of a machine in use, then lose it
pnpm tsx live/heal.ts 4                     # change something from inside, find it and undo it
```

There are also `orders.ts`, `postgres.ts`, `faults.ts`, `over.ts`, `rewind.ts`, `controls.ts` and `speed.ts`. Each begins with what it does.

The runs with three workers need only one server too. [`live/cluster.sh`](../live/cluster.sh) makes each node a container with an address, a disk and a system of its own, and gives them a shared pool over NVMe/TCP:

```sh
./live/cluster.sh up
pnpm tsx live/workers.ts 4                  # lose the machine's worker
pnpm tsx live/gates.ts 4                    # lose the gate's
pnpm tsx live/inside.ts 4                   # lose either, with the keepers in the cluster
```

The workflow *Separate servers* does the first two on four runners of GitHub that it joins into one cluster ([`live/servers.sh`](../live/servers.sh)).

## Without Virtax

`cargo test --release` in [`gate/`](../gate) runs the gate in simulated worlds. `python3 gate/tests/net/run.py` runs it against small servers on the TCP of your own kernel, in namespaces that need no root. It takes about eight minutes.
