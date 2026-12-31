import React from "react";
import { Commands } from "../site/Copy";
import { How } from "../site/How";
import { Losses } from "../site/Losses";
import { Player } from "../site/Player";
import { cost, full, long, losses, moved, pg, REPO, scenes, shop, side, tourRun } from "../site/facts";
import "../site/site.css";

const n = (x: number) => x.toLocaleString("en-US");
const s = (ms: number) => (ms / 1000).toFixed(1);
const FILE = `${REPO}/blob/main`;

const TRY = `git clone ${REPO}
cd TwinCut
./live/install.sh        # installs Virtax: use a server you can throw away
pnpm install && pnpm --filter '@twincut/cli...' build && pnpm gate
pnpm tsx live/tour.ts counting`;

const KEEP = `pnpm twincut keep redis --port 6379 --every 4`;

function Mark() {
  return (
    <svg viewBox="0 0 40 24" width="40" height="24" aria-hidden="true">
      <rect x="1" y="5" width="14" height="14" rx="4" fill="none" stroke="#ff5547" strokeWidth="2" strokeDasharray="3 3" />
      <rect x="25" y="5" width="14" height="14" rx="4" fill="#8fd16a" />
      <rect x="18.5" y="0" width="3" height="24" rx="1.5" fill="#f3a93c" />
    </svg>
  );
}

function Versus() {
  const rows: [string, string, string][] = [
    ["The machine was lost", `${side.twincut.times} times`, `${side.plain.times} times`],
    ["Numbers clients were told, then gone", n(side.twincut.gone), n(side.plain.gone)],
    ["Numbers given to two clients", n(side.twincut.doubled), n(side.plain.doubled)],
    ["Connections broken", n(side.twincut.breaks), n(side.plain.breaks)],
    ["Longest wait for an answer", `${side.twincut.longestWaitS.toFixed(1)} s`, `${side.plain.longestWaitS.toFixed(1)} s`],
  ];
  return (
    <table className="versus">
      <thead>
        <tr>
          <td />
          <th scope="col" className="ours">TwinCut</th>
          <th scope="col">Ordinary restore</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([what, ours, theirs], i) => (
          <tr key={what} className={i > 0 && i < 4 ? "big" : ""}>
            <th scope="row">{what}</th>
            <td className="ours">{ours}</td>
            <td className="theirs">{theirs}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function Home() {
  return (
    <>
      <a className="skip" href="#main">Skip to the content</a>
      <header className="top">
        <a href="#main" className="brand"><Mark /> TwinCut</a>
        <nav aria-label="On this page">
          <a href="#how">How it works</a>
          <a href="#proof">Results</a>
          <a href="#limits">Limits</a>
          <a href="#film">Film</a>
          <a href="#try">Try it</a>
          <a className="repo" href={REPO}>GitHub</a>
        </nav>
      </header>

      <main id="main">
        <section className="hero">
          <h1>
            A machine dies.
            <br />
            Its clients see <em>a pause</em>.
          </h1>
          <p className="lead">
            TwinCut brings a lost <a href="https://virtax.dev">Virtax</a> machine back, up to the last byte it said. Open connections stay open, and
            the software inside is not changed.
          </p>
          <Player scenes={scenes} run={tourRun} />
        </section>

        <section className="band" aria-labelledby="versus">
          <div className="split">
            <div>
              <h2 id="versus">The usual way back loses what came after the last snapshot</h2>
              <p>
                We ran Redis with nothing on disk and eight clients, and killed its machine {side.twincut.times} times: kernel panic, hypervisor killed,
                machine removed, reset. Then we did the same with an ordinary restore, from snapshots of the same kind, taken every four seconds.
              </p>
            </div>
            <Versus />
          </div>
        </section>

        <section id="how" aria-labelledby="how-title">
          <h2 id="how-title">How it works</h2>
          <p className="under">
            The snapshot is old. What makes up the difference is a log of everything that clients said and heard since.
          </p>
          <How />
        </section>

        <section id="proof" className="band" aria-labelledby="proof-title">
          <h2 id="proof-title">{long.times} losses in a row, on the same eight connections</h2>
          <p className="under">
            {n(long.writes)} writes were confirmed to clients. {long.lost} were gone, {long.doubled} were doubled, and {long.broken} connections broke. Half
            of the losses were over within {s(long.medianMs)} s, and the longest took {s(long.longestMs)} s.
          </p>
          <Losses losses={losses} />

          <div className="cards">
            <article>
              <strong>{n(full.writes)}</strong>
              <h3>writes at full load, none gone</h3>
              <p>
                As many as the gate lets through, with a point every 30 s. There is more to catch up on then: the longest wait was {full.longestWaitS.toFixed(1)} s.
              </p>
            </article>
            <article>
              <strong>{n(shop.charges)}</strong>
              <h3>cards charged for {n(shop.confirmed)} orders</h3>
              <p>
                A shop that calls a payment service, lost {shop.times} times. The copy gets the answers that the service gave the first time, so no card is
                charged again.
              </p>
            </article>
            <article>
              <strong>{moved.times} of {moved.times}</strong>
              <h3>lost workers survived</h3>
              <p>
                The whole worker was killed or cut off, and the machine came back on another in {s(moved.fastestMs)} to {s(moved.slowestMs)} s. The three
                workers were containers on one server.
              </p>
            </article>
            <article>
              <strong>{n(pg.history_holds)}</strong>
              <h3>Postgres transactions, all still there</h3>
              <p>pgbench counted {n(pg.pgbench_counted)}. Its eight clients were in the middle of transactions each time the machine was lost.</p>
            </article>
          </div>
          <p className="source">
            Every figure is read from <a href={`${REPO}/tree/main/evidence/live`}>the files that the test runs wrote</a>. A{" "}
            <a href={`${FILE}/proof/check.py`}>separate checker</a> judged what the Redis clients had written down.
          </p>
        </section>

        <section id="limits" aria-labelledby="limits-title">
          <h2 id="limits-title">What it costs, and where it stops</h2>
          <div className="limits">
            <div className="cost">
              <h3>It is slower</h3>
              <p>The gate lets in one request at a time, so that a copy can do the same again. Requests in a second, from eight clients of Redis:</p>
              {cost.map((c) => (
                <div key={c.on} className="cost-row">
                  <span className="cost-on">{c.on}</span>
                  <div className="cost-bar"><i style={{ width: "100%" }} /><b>{n(Math.round(c.direct))} without</b></div>
                  <div className="cost-bar gated"><i style={{ width: `${(c.gated / c.direct) * 100}%` }} /><b>{n(Math.round(c.gated))} with TwinCut</b></div>
                </div>
              ))}
            </div>
            <dl>
              <dt>Software has to give the same answer again</dt>
              <dd>
                If it told a client the time or a fresh random number since the last point, a copy will say something else. TwinCut notices at the first
                byte that differs, and refuses that copy.
              </dd>
              <dt>TLS ends in front of the gate</dt>
              <dd>The gate has to see the bytes as they are.</dd>
              <dt>The gate is in the way of everything</dt>
              <dd>
                If its own process dies, clients have to connect again. No confirmed write is lost then, as the log is in a file. If the gate&apos;s machine may
                be lost too, start it with <code>--sync</code>.
              </dd>
            </dl>
          </div>
        </section>

        <section id="film" className="band" aria-labelledby="film-title">
          <h2 id="film-title">All of it in three minutes</h2>
          {/* Its captions are part of the picture. */}
          <video controls preload="none" poster="/film.jpg" src="/film.mp4" playsInline />
        </section>

        <section id="try" aria-labelledby="try-title">
          <h2 id="try-title">Kill one yourself</h2>
          <p className="under">
            On a Linux server with <code>/dev/kvm</code>, Node 22, pnpm and Rust. The last line starts a client that counts, makes the kernel panic under it, and
            shows you the client counting on.
          </p>
          <Commands>{TRY}</Commands>
          <p className="under">On a machine you have already, this takes a point every four seconds and looks after it:</p>
          <Commands>{KEEP}</Commands>
        </section>
      </main>

      <footer>
        <a href={REPO}>Code</a>
        <a href={`${FILE}/docs/how-it-works.md`}>How it works, in full</a>
        <a href={`${REPO}/tree/main/evidence/live`}>Evidence</a>
        <a href="/experiment">The experiment it began with</a>
      </footer>
    </>
  );
}
