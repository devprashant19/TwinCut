"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";
import { ArrowRight, ArrowUp, Check, ChevronDown, Copy, Play, Terminal } from "lucide-react";
import { TwinCutStageGL } from "./gl/TwinCutStageGL";
import { StoryChrome, type StoryChromeHandle } from "./chrome/StoryChrome";
import { TwinCutOscilloscope } from "../components/fx/TwinCutOscilloscope";
import { FailoverLabView } from "../components/consoles/FailoverLabView";
import { LiveReplayView } from "../components/consoles/LiveReplayView";
import { FaultLabView } from "../components/consoles/FaultLabView";
import { LIVE_EVIDENCE } from "../data/live-evidence";
import { getRecordedRun } from "../lib/evidence";

gsap.registerPlugin(ScrollTrigger);

/** Where a scene is there in full. Between two of these, one fades into the next. */
const RESTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0.03], [0.071, 0.078], [0.103, 0.114], [0.139, 0.152], [0.2, 0.243], [0.273, 0.282], [0.305, 0.314], [0.337, 0.342],
  [0.386, 0.43], [0.456, 0.515], [0.548, 0.615], [0.648, 0.705], [0.738, 0.795], [0.828, 0.88], [0.912, 0.942], [0.974, 1],
];

/** How long the page has to be still before it goes on to a scene that is only half there. */
const STILL_MS = 160;

/** Where each scene ends. */
const SCENE_ENDS = [0.045, 0.17, 0.26, 0.355, 0.438, 0.53, 0.63, 0.72, 0.81, 0.895, 0.956];

const FAQS = [
  {
    q: "Does TwinCut modify Redis, PostgreSQL, or my application?",
    a: "No. Nothing is installed in the guest VM, and the software inside does not know it ran behind TwinCut or that a restore happened.",
  },
  {
    q: "How does it survive kernel panics and hypervisor crashes without dropping sockets?",
    a: "clients stay connected to TwinCut's Rust gate. When pulse.rs detects an ISN hash change or Virtax reports a lost machine, keeper starts a sibling from an older Virtax point, gate probes exact byte positions via RFC 9293 out-of-window ACKs (ask), replays the delta log at 2.4x-3.2x, and splices sockets using Linux TCP_REPAIR.",
  },
  {
    q: "What if the restored VM behaves non-deterministically or diverges?",
    a: "Rule 3 is fail-closed: before emitting any reply past the log, gate compares every reproduced byte against the original output log. The very first differing byte stops recovery instead of corrupting clients.",
  },
  {
    q: "What does strict turn ordering cost in throughput?",
    a: "Because strict turns queue one client request at a time through the gate, pipelined throughput drops (e.g., 80.3k req/s gated vs 408k direct on 8×16 Redis; 390 vs 1,718 pgbench TPS on Postgres 17). For deterministic zero-loss failover, it trades peak single-node concurrency for exact replayability.",
  },
  {
    q: "How does the P0..A2 Mixed-Restore Experiment relate to Live Gate + Keeper?",
    a: "The P0..A2 matrix explains why naive point-in-time VM restores break transactional systems (3 DUP + 2 MISSING out of 24 across booking-v1 and 530,104 UCI retail-v1 rows) unless sender/receiver cuts are coordinated — proving why Gate log + Witness/Guard enforcement is essential.",
  },
];

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm"
      onClick={() => {
        navigator.clipboard?.writeText(text).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1600);
      }}
      aria-label={`Copy command: ${text}`}
    >
      {copied ? <Check size={14} color="#39FF88" /> : <Copy size={14} />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export function StoryShowcase() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cursorRef = useRef<HTMLDivElement | null>(null);
  const lenisRef = useRef<Lenis | null>(null);

  const chromeRef = useRef<StoryChromeHandle | null>(null);

  // The page is drawn anew only when one of these changes, and not each time that it moves.
  const [scene, setScene] = useState(0);
  const [activeStepNum, setStepNum] = useState("01");
  const [archChapter, setChapter] = useState("01");
  const [openFaq, setOpenFaq] = useState<number>(0);

  const jumpTo = useCallback((ratio: number) => {
    const track = trackRef.current;
    if (!track) return;
    const maxY = Math.max(1, track.scrollHeight - window.innerHeight);
    const y = ratio * maxY;
    if (lenisRef.current) lenisRef.current.scrollTo(y, { duration: 1.0 });
    else window.scrollTo({ top: y, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const mobile = window.innerWidth < 920;

    let gl: TwinCutStageGL | null = null;
    if (canvasRef.current) {
      gl = new TwinCutStageGL(canvasRef.current, reduced);
    }

    // Lagging custom cursor orb on desktop fine pointers
    let cursorRaf = 0;
    const cursorEl = cursorRef.current;
    if (cursorEl && !reduced && !mobile) {
      let tx = -100;
      let ty = -100;
      let cx = -100;
      let cy = -100;
      const move = (e: PointerEvent) => {
        tx = e.clientX;
        ty = e.clientY;
        cursorEl.style.opacity = "1";
      };
      window.addEventListener("pointermove", move, { passive: true });
      const loopCursor = () => {
        cx += (tx - cx) * 0.2;
        cy += (ty - cy) * 0.2;
        cursorEl.style.transform = `translate3d(${cx}px, ${cy}px, 0) translate(-50%, -50%)`;
        cursorRaf = requestAnimationFrame(loopCursor);
      };
      cursorRaf = requestAnimationFrame(loopCursor);
      // cleanup listener attached below
      cursorEl.dataset.bound = "1";
      const prevCleanup = () => window.removeEventListener("pointermove", move);
      (cursorEl as HTMLDivElement & { _clean?: () => void })._clean = prevCleanup;
    }

    if (reduced || mobile || !trackRef.current || !rootRef.current) {
      return () => {
        cancelAnimationFrame(cursorRaf);
        gl?.destroy();
      };
    }

    const lenis = new Lenis({ lerp: 0.1, smoothWheel: true });
    lenisRef.current = lenis;
    lenis.on("scroll", ScrollTrigger.update);

    // Once the page is still in the middle of a change, it goes on the way it went. The wheel ends that at any time.
    let still = 0;
    const settle = () => {
      const p = lenis.limit > 0 ? lenis.scroll / lenis.limit : 0;
      const next = RESTS.findIndex(([, end]) => p <= end);
      const rest = RESTS[next];
      if (!rest || p >= rest[0]) return;
      const to = lenis.direction < 0 ? RESTS[next - 1]![1] : rest[0];
      lenis.scrollTo(to * lenis.limit, { duration: 0.9, easing: (t) => 0.5 - Math.cos(Math.PI * t) / 2 });
    };
    const wait = () => {
      window.clearTimeout(still);
      still = window.setTimeout(() => (lenis.isScrolling ? wait() : settle()), STILL_MS);
    };
    lenis.on("scroll", wait);
    const tickerFn = (time: number) => lenis.raf(time * 1000);
    gsap.ticker.add(tickerFn);
    gsap.ticker.lagSmoothing(0);

    const ctx = gsap.context(() => {
      const q = (sel: string) => rootRef.current?.querySelectorAll(sel) ?? [];
      const sceneSel = (name: string) => rootRef.current?.querySelector(`[data-scene="${name}"]`);

      const scenes = [
        "s01-hero",
        "s02-words",
        "s03-lies",
        "s04-steps",
        "s05-arch",
        "s06-failover",
        "s07-matrix",
        "s08-live",
        "s09-faults",
        "s10-demo",
        "s11-start",
        "s12-faq",
      ];

      const sceneEls = scenes.map(sceneSel);
      let active = -1;
      const setActive = (idx: number) => {
        if (idx === active) return;
        active = idx;
        sceneEls.forEach((el, i) => el?.classList.toggle("is-active", i === idx));
        setScene(idx);
      };
      setActive(0);

      const tl = gsap.timeline({ defaults: { ease: "none" } });

      // Total duration = 100 normalized units mapped directly to ScrollTrigger [0..1]
      tl.set("[data-scene='s01-hero']", { autoAlpha: 1 }, 0);

      // 0 -> 7: Dissolve Hero U-Cradle into 3-Arm Spiral Galaxy & Show Word 1
      if (gl) {
        tl.to(gl.state, { sweep: 1, uSplines: 0.15, tunnel: 0.25, lensY: 0, morph: 0.9, uMorph: 0.85, duration: 7 }, 0)
          .to(gl.state, { scatter: 1, camZ: 7.4, beamIn: 0.15, beamOut: 0.15, embers: 0.4, duration: 6 }, 4);
      }
      tl.to("[data-scene='s01-hero']", { autoAlpha: 0, y: -28, duration: 3.5 }, 3)
        .fromTo("[data-scene='s02-words']", { autoAlpha: 0 }, { autoAlpha: 1, duration: 2.2 }, 5)
        .fromTo(".words-stage .w1", { opacity: 0, rotationX: 80 }, { opacity: 1, rotationX: 0, duration: 1.5 }, 5.5)
        .to(".words-stage .w1", { opacity: 0, rotationX: -85, duration: 1.2 }, 7.8)
        .fromTo(".words-stage .w2", { opacity: 0, rotationX: 85 }, { opacity: 1, rotationX: 0, duration: 1.2 }, 9.1)
        .fromTo(".words-orbit .orb", { opacity: 0, scale: 0.82, y: 18 }, { opacity: 1, scale: 1, y: 0, stagger: 0.3, duration: 1.6 }, 9.2)
        .to(".words-stage .w2", { opacity: 0, rotationX: -85, duration: 1.2 }, 11.4)
        .fromTo(".words-stage .w3", { opacity: 0, rotationX: 85 }, { opacity: 1, rotationX: 0, duration: 1.2 }, 12.7)
        .to(".words-orbit .orb", { opacity: 0, duration: 1.5 }, 15.2)
        .to("[data-scene='s02-words']", { autoAlpha: 0, duration: 2.0 }, 15.8);

      // 17.5 -> 25.6: Four Ways Failover & Restores Break (cornerFlyIn + horizontal drift)
      tl.fromTo("[data-scene='s03-lies']", { autoAlpha: 0, y: 26 }, { autoAlpha: 1, y: 0, duration: 2.0 }, 17.5)
        .fromTo(
          ".lies-card",
          { x: "32vw", y: "18vh", rotationZ: -8, rotationY: -22, scale: 0.72, opacity: 0 },
          { x: 0, y: 0, rotationZ: 0, rotationY: 0, scale: 1, opacity: 1, stagger: 0.5, duration: 2.3, ease: "power2.out" },
          18,
        )
        .to(".lies-row", { x: -420, duration: 4.0 }, 20.0)
        .to("[data-scene='s03-lies']", { autoAlpha: 0, y: -24, duration: 1.3 }, 24.3);

      // 26.1 -> 34.8: Three Steps Beam Deck
      if (gl) {
        tl.to(gl.state, { scatter: 0.25, uSplines: 0.85, beamIn: 1.0, beamOut: 0.9, spin: 1.2, duration: 4 }, 26.0);
      }
      tl.fromTo("[data-scene='s04-steps']", { autoAlpha: 0 }, { autoAlpha: 1, duration: 1.2 }, 26.1)
        .set(".steps-card-1", { opacity: 0 }, 26.1)
        .set(".steps-card-2", { opacity: 0 }, 26.1)
        .fromTo(".steps-card-0", { opacity: 1, y: 0, scale: 1 }, { opacity: 0, y: -26, scale: 0.95, duration: 1.1 }, 28.2)
        .fromTo(".steps-card-1", { opacity: 0, y: 30, rotationX: -10 }, { opacity: 1, y: 0, rotationX: 0, duration: 1.1 }, 29.4)
        .to(".steps-card-1", { opacity: 0, y: -26, scale: 0.95, duration: 1.1 }, 31.4)
        .fromTo(".steps-card-2", { opacity: 0, y: 30, rotationX: -10 }, { opacity: 1, y: 0, rotationX: 0, duration: 1.1 }, 32.6)
        .to("[data-scene='s04-steps']", { autoAlpha: 0, duration: 1.6 }, 34.2);

      // 35 -> 43: Architecture 4-Chapter Spine
      if (gl) {
        tl.to(gl.state, { scatter: 0.85, tunnel: 0.15, camZ: 8.2, duration: 4 }, 35.5);
      }
      tl.fromTo("[data-scene='s05-arch']", { autoAlpha: 0 }, { autoAlpha: 1, duration: 2.5 }, 36)
        .fromTo(".arch-spine-fill", { scaleY: 0.15 }, { scaleY: 1, duration: 6 }, 37)
        .to("[data-scene='s05-arch']", { autoAlpha: 0, duration: 2 }, 43);

      // 44 -> 81: Strictly non-overlapping Embedded Interactive Glass Windows
      if (gl) {
        tl.to(gl.state, { tunnel: 0.12, uSplines: 0.25, beamIn: 0.12, beamOut: 0.12, embers: 0.2, scatter: 0.55, duration: 2.5 }, 43.8);
      }
      const pgSpecs: Array<[string, number, number]> = [
        ["s06-failover", 44.0, 51.5],
        ["s07-matrix", 53.2, 61.5],
        ["s08-live", 63.2, 70.5],
        ["s09-faults", 72.2, 79.5],
      ];
      pgSpecs.forEach(([name, enter, leave]) => {
        tl.fromTo(
          `[data-scene='${name}']`,
          { autoAlpha: 0, y: 26, scale: 0.97 },
          { autoAlpha: 1, y: 0, scale: 1, duration: 1.5 },
          enter,
        ).to(`[data-scene='${name}']`, { autoAlpha: 0, y: -22, duration: 1.3 }, leave);
      });

      // 81.2 -> 89.3: Interactive Oscilloscope Demo + Horizon U-Dome Rise
      if (gl) {
        tl.to(gl.state, { horizon: 0.95, tunnel: 0.14, scatter: 0.18, uSplines: 0.42, camZ: 6.6, embers: 0.35, beamIn: 0.18, beamOut: 0.18, duration: 2 }, 81.2);
      }
      tl.fromTo("[data-scene='s10-demo']", { autoAlpha: 0, scale: 0.97 }, { autoAlpha: 1, scale: 1, duration: 1.5 }, 81.2)
        .to("[data-scene='s10-demo']", { autoAlpha: 0, y: -22, duration: 1.3 }, 88.0);

      // 89.7 -> 95.4: Quickstart CLI & Hardware Verified Grid
      if (gl) {
        tl.to(gl.state, { warp: 0.14, horizon: 0.9, tunnel: 0.12, uSplines: 0.28, embers: 0.2, duration: 2 }, 89.7);
      }
      tl.fromTo("[data-scene='s11-start']", { autoAlpha: 0, y: 24 }, { autoAlpha: 1, y: 0, duration: 1.4 }, 89.7)
        .to("[data-scene='s11-start']", { autoAlpha: 0, duration: 1.2 }, 94.2);

      // 95.8 -> 100: FAQ & Triple-Echo Kinetic Footer
      if (gl) {
        tl.to(gl.state, { warp: 0.06, tunnel: 0.12, horizon: 0.95, embers: 0.2, scatter: 0.16, uSplines: 0.3, duration: 2 }, 95.8);
      }
      tl.set("[data-scene='s12-faq']", { autoAlpha: 0 }, 0)
        .fromTo("[data-scene='s12-faq']", { autoAlpha: 0, y: 24 }, { autoAlpha: 1, y: 0, duration: 1.5 }, 95.8);

      // Pad timeline to full 100 units
      tl.to({}, { duration: 0.01 }, 100);

      ScrollTrigger.create({
        trigger: trackRef.current,
        start: "top top",
        end: "bottom bottom",
        // The scroll is smooth already. To smooth it twice only makes it late.
        scrub: true,
        animation: tl,
        onUpdate(self) {
          const p = self.progress;
          chromeRef.current?.show(p);
          setStepNum(p < 0.29 ? "01" : p < 0.32 ? "02" : "03");
          setChapter(p < 0.38 ? "01" : p < 0.4 ? "02" : p < 0.42 ? "03" : "04");
          const ends = SCENE_ENDS.findIndex((end) => p < end);
          setActive(ends < 0 ? SCENE_ENDS.length : ends);
        },
      });

      void q;
    }, rootRef);

    return () => {
      cancelAnimationFrame(cursorRaf);
      window.clearTimeout(still);
      const cClean = (cursorEl as (HTMLDivElement & { _clean?: () => void }) | null)?._clean;
      cClean?.();
      ctx.revert();
      gsap.ticker.remove(tickerFn);
      lenis.destroy();
      gl?.destroy();
    };
  }, []);

  const recordedMatrix = getRecordedRun("booking-v1");
  const matrixCounts = {
    pass: recordedMatrix.cells.filter((c) => c.observed === "PASS").length,
    dup: recordedMatrix.cells.filter((c) => c.observed === "DUP").length,
    missing: recordedMatrix.cells.filter((c) => c.observed === "MISSING").length,
    block: recordedMatrix.cells.filter((c) => c.observed === "BLOCK").length,
  };

  const fullAgeMs = LIVE_EVIDENCE.fullStrict.rounds.reduce((sum, r) => sum + r.point_age_ms, 0);
  const fullReplayMs = LIVE_EVIDENCE.fullStrict.rounds.reduce((sum, r) => sum + r.replay_ms, 0);
  const fullCatchupX = fullReplayMs > 0 ? (fullAgeMs / fullReplayMs).toFixed(2) : "2.41";
  const coreAnywhere = LIVE_EVIDENCE.cores.rows.find((r) => r.round === 1 && r.where === "anywhere" && r.connections === 8);
  const corePinned = LIVE_EVIDENCE.cores.rows.find((r) => r.round === 1 && r.where === "on one processor" && r.connections === 8);
  const coreBoost =
    coreAnywhere && corePinned ? (corePinned.requests_per_second / coreAnywhere.requests_per_second).toFixed(2) : "4.96";

  return (
    <div id="top" ref={rootRef} className="story">
      <canvas ref={canvasRef} className="story-canvas" aria-hidden="true" />
      <div className="story-grain" aria-hidden="true" />
      <div className="story-vignette" aria-hidden="true" />
      <div ref={cursorRef} className="s-cursor" aria-hidden="true" />

      <StoryChrome ref={chromeRef} onJump={jumpTo} />

      <div ref={trackRef} className="story-track">
        <div className="story-stage">
          {/* SCENE 01: HERO */}
          <section data-scene="s01-hero" className="scene scene-hero is-active" aria-label="TwinCut Overview">
            <div className="hero-top">
              <h1 className="hero-title">
                <span className="l1">One machine.</span>
                <span className="l2">Lost live —</span>
                <span className="l3">zero drop.</span>
              </h1>

              <div className="hero-sub">
                <p className="s-body">
                  You run Redis, Postgres 17, or Node in a Virtax VM and lose its memory and disk. TwinCut starts an
                  older checkpoint, catches it up byte-for-byte through <code>gate</code>, and splices open sockets via{" "}
                  <code>TCP_REPAIR</code>.
                </p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                  <button type="button" className="s-btn s-btn-primary" onClick={() => jumpTo(0.84)}>
                    <Play size={14} />
                    Watch Live Demo
                  </button>
                  <Link href="/experiment" className="s-btn">
                    Inspect P0..A2 Matrix
                    <ArrowRight size={14} />
                  </Link>
                </div>
              </div>
            </div>

            <div className="hero-bottom">
              <div className="hero-badge">
                <span className="s-label">Built on Virtax Checkpoints + Linux TCP_REPAIR</span>
                <p className="hero-badge-statement">
                  Zero code changes inside the guest VM · Zero broken client TCP connections · 72/72 live Nebius+AWS
                  trials &amp; 300/300 consecutive kills verified.
                </p>
              </div>

              <div className="hero-cards">
                <Link href="/failover" className="s-glass hero-card">
                  <span className="hero-card-kicker">
                    <span>GATE + KEEPER</span>
                    <span>VERIFIED</span>
                  </span>
                  <strong className="hero-card-val" style={{ color: "#39FF88" }}>
                    {LIVE_EVIDENCE.fullStrict.verdict.acknowledged_writes.toLocaleString()} Writes
                  </strong>
                  <span className="hero-card-sub">0 lost · 0 doubled · 0/8 broken sockets</span>
                </Link>

                <Link href="/experiment" className="s-glass hero-card">
                  <span className="hero-card-kicker">
                    <span>MIXED-RESTORE</span>
                    <span>{recordedMatrix.cells.length} CELLS</span>
                  </span>
                  <strong className="hero-card-val" style={{ color: "#1CE8FF" }}>
                    {matrixCounts.pass} PASS · {matrixCounts.block} BLOCK
                  </strong>
                  <span className="hero-card-sub">
                    Exposes {matrixCounts.dup} DUP &amp; {matrixCounts.missing} MISSING under naive restore
                  </span>
                </Link>
              </div>
            </div>
          </section>

          {/* SCENE 02: THESIS ROLL WORDS + ORBITING KPI PILLS */}
          <section data-scene="s02-words" className="scene" aria-label="Failover Thesis">
            <div className="words">
              <div className="s-label words-kicker">ORDINARY RESTORE VS TWINCUT GATE</div>
              <div className="words-stage">
                <div className="s-display w w1">ONE MACHINE</div>
                <div className="s-display w w2">IT DIES LIVE</div>
                <div className="s-display w w3">NOT ONE BYTE LOST</div>
              </div>
              <ul className="words-orbit" aria-label="Measured highlights">
                <li className="orb orb-1">
                  <b>{LIVE_EVIDENCE.longStrict.recovered}/{LIVE_EVIDENCE.longStrict.asked_for}</b>
                  <span>Consecutive kills survived</span>
                </li>
                <li className="orb orb-2">
                  <b style={{ color: "#1CE8FF" }}>0 / 8</b>
                  <span>Connections dropped</span>
                </li>
                <li className="orb orb-3">
                  <b>{(LIVE_EVIDENCE.longStrict.median_back_ms / 1000).toFixed(2)}s</b>
                  <span>Median recovery back_ms</span>
                </li>
                <li className="orb orb-4">
                  <b style={{ color: "#00F5B8" }}>{fullCatchupX}x</b>
                  <span>Full-load replay speedup</span>
                </li>
              </ul>
            </div>
          </section>

          {/* SCENE 03: FOUR WAYS FAILOVER & RESTORES BREAK */}
          <section data-scene="s03-lies" className="scene" aria-label="Four failure modes">
            <div className="lies">
              <div className="lies-text">
                <span className="s-label">WHY NAIVE CHECKPOINTS FAIL</span>
                <h2 className="s-display lies-title">Four ways a VM restore lies</h2>
                <p className="s-body">
                  A green health check on a restored VM does not prove transactional integrity or open TCP sockets.
                </p>
                <ul className="lies-legend">
                  <li><i className="lg-cyan" /><span><strong>Client Stream</strong> Kept connected at Gate</span></li>
                  <li><i className="lg-neon" /><span><strong>Synchronized</strong> Safe cut or exact replay</span></li>
                  <li><i className="lg-crit" /><span><strong>Diverged</strong> Lost writes, DUP, or broken TCP</span></li>
                </ul>
              </div>

              <div className="lies-track">
                <div className="lies-row">
                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">01 · ORDINARY RESTORE</span>
                      <span className="lies-tag">
                        {(LIVE_EVIDENCE.plain.verdict.forgotten ?? 0).toLocaleString()} LOST · {LIVE_EVIDENCE.plain.verdict.breaks} BREAKS
                      </span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>SILENT DATA &amp; SOCKET LOSS</h3>
                    <pre className="lies-code">{`plain.json (${LIVE_EVIDENCE.plain.roundsCount} kills):
forgotten: ${(LIVE_EVIDENCE.plain.verdict.forgotten ?? 0).toLocaleString()} values
doubled:   ${LIVE_EVIDENCE.plain.verdict.doubled.toLocaleString()} keys
breaks:    ${LIVE_EVIDENCE.plain.verdict.breaks} / ${LIVE_EVIDENCE.plain.verdict.unanswered} unanswered`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      Without Gate replay &amp; TCP_REPAIR, every kill severs all {LIVE_EVIDENCE.plain.verdict.connections} clients and drops recent writes.
                    </p>
                  </article>

                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">02 · P1 / P2 + FRESH</span>
                      <span className="lies-tag">DUP · DOUBLE CHARGE</span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>DUPLICATE SIDE EFFECT</h3>
                    <pre className="lies-code">{`Sender: P -> pre-act
Receiver: R1/R2 -> post-act
Policy: fresh / stable -> DUP`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      Replaying sender without receiver witness or guard executes a second ledger charge (<code>receipt=2</code>).
                    </p>
                  </article>

                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">03 · A0 + STALE RECEIVER</span>
                      <span className="lies-tag">MISSING · PHANTOM ACK</span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>CONFIRMED BUT EMPTY</h3>
                    <pre className="lies-code">{`Sender: ackBefore = 1
Receiver: 0 durable rows
verdict: MISSING (unsafe)`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      Sender believes order committed while older receiver snapshot erased the row unless blocked by <code>guard</code>.
                    </p>
                  </article>

                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">04 · --TURNS FREE RACE</span>
                      <span className="lies-tag">REFUSED · DIVERGED</span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>CONCURRENT REORDER</h3>
                    <pre className="lies-code">{`long-free.json:
${LIVE_EVIDENCE.longFree.recovered}/${LIVE_EVIDENCE.longFree.asked_for} survived, then
Rule 3 stopped divergence`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      Unserialized pipelined commands race across clients; Gate Rule 3 halts before emitting corrupt replies.
                    </p>
                  </article>
                </div>
              </div>
            </div>
          </section>

          {/* SCENE 04: THREE STEPS */}
          <section data-scene="s04-steps" className="scene" aria-label="How TwinCut Works">
            <div className="steps">
              <div className="steps-beam" aria-hidden="true" />
              <div className="steps-text">
                <span className="s-label">HOW IT WORKS</span>
                <h2 className="s-display steps-heading">
                  <span>TRACE.</span>
                  <span>PROBE.</span>
                  <span>SPLICE.</span>
                </h2>
                <p className="s-body">
                  Three kernel-level guarantees inside Rust <code>gate/</code> and TypeScript <code>keeper</code> keep clients unaware anything died.
                </p>
                <div className="steps-progress">
                  <span className="steps-count">{activeStepNum}</span>
                  <div className="steps-bar">
                    <i className="is-lit" />
                    <i className={activeStepNum !== "01" ? "is-lit" : ""} />
                    <i className={activeStepNum === "03" ? "is-lit" : ""} />
                  </div>
                </div>
              </div>

              <div className="steps-stack">
                <article className="s-glass steps-card steps-card-0">
                  <div className="s-label">STEP 01 · INTERCEPT &amp; MARK</div>
                  <div>
                    <h3 className="s-display" style={{ fontSize: 26, marginBottom: 10 }}>Record Ordered Log at Gate</h3>
                    <p className="s-body">
                      Every connection open, input byte, output byte, and reset is logged in one strict order (<code>core.rs</code>).
                      Virtax captures checkpoints inside <code>mark-begin → point → mark-end</code> windows.
                    </p>
                  </div>
                  <div className="steps-chips">
                    <span className="steps-chip">gate/src/core.rs</span>
                    <span className="steps-chip">--every 4</span>
                    <span className="steps-chip">mark-begin / low-mark</span>
                  </div>
                </article>

                <article className="s-glass steps-card steps-card-1">
                  <div className="s-label">STEP 02 · ISN PULSE &amp; SEQ PROBE</div>
                  <div>
                    <h3 className="s-display" style={{ fontSize: 26, marginBottom: 10 }}>Ask Copy Kernel Without Touching Guest</h3>
                    <p className="s-body">
                      <code>pulse.rs</code> polls 3 ports at 10Hz to catch silent guest panics via ISN clock deltas. When restoring an
                      older point, <code>sys.rs ask()</code> sends an out-of-window segment so TCP ACK reveals exact byte counts.
                    </p>
                  </div>
                  <div className="steps-chips">
                    <span className="steps-chip">gate/src/pulse.rs</span>
                    <span className="steps-chip">RFC 9293 §3.10.7.4</span>
                    <span className="steps-chip">zero guest agent</span>
                  </div>
                </article>

                <article className="s-glass steps-card steps-card-2">
                  <div className="s-label">STEP 03 · BYTE-EXACT REPLAY &amp; TCP_REPAIR</div>
                  <div>
                    <h3 className="s-display" style={{ fontSize: 26, marginBottom: 10 }}>Replay Log &amp; Splice Sockets Cleanly</h3>
                    <p className="s-body">
                      Gate feeds missing inputs while checking every reply byte against the log (Rule 3). Once caught up,
                      <code>TCP_REPAIR</code> attaches sockets matching the copy&apos;s kernel sequence numbers — zero client errors.
                    </p>
                  </div>
                  <div className="steps-chips">
                    <span className="steps-chip">TCP_REPAIR</span>
                    <span className="steps-chip">Rule 3 Byte-Verify</span>
                    <span className="steps-chip">0 broken sockets</span>
                  </div>
                </article>
              </div>
            </div>
          </section>

          {/* SCENE 05: ARCHITECTURE DEEP DIVE */}
          <section data-scene="s05-arch" className="scene" aria-label="Architecture Spine">
            <div className="arch">
              <div className="arch-top">
                <div>
                  <span className="s-label">HYBRID NEBIUS + AWS + RUST + VIRTAX</span>
                  <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.3vw, 56px)", marginTop: 6 }}>
                    Inside TwinCut's Dual Engine
                  </h2>
                </div>
                <div className="arch-num">({archChapter}) / 04</div>
              </div>

              <div className="arch-grid">
                <div className="arch-spine"><div className="arch-spine-fill" /></div>
                <div style={{ display: "grid", gap: 14 }}>
                  <div className="tc-card">
                    <div className="s-label">01 · Keeper &amp; Virtax Control</div>
                    <p className="s-body" style={{ marginTop: 6, fontSize: 14 }}>
                      Manages rolling memory+disk+socket points across cluster workers and stands up clean replacement VMs automatically.
                    </p>
                  </div>
                  <div className="tc-card">
                    <div className="s-label">02 · Mixed-Restore 5-Point Oracle</div>
                    <p className="s-body" style={{ marginTop: 6, fontSize: 14 }}>
                      Isolated <code>egress: false</code> siblings (<code>booking-v1</code> + UCI <code>retail-v1</code> 530k rows) classify <code>PASS</code>, <code>DUP</code>, <code>MISSING</code>, and <code>BLOCK</code>.
                    </p>
                  </div>
                </div>

                <div className="tc-card" style={{ display: "grid", gap: 12 }}>
                  <div className="s-label">Live Hardware Measurements (GitHub Run 52934326880 &amp; 52941162649)</div>
                  <div className="tc-split-2" style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>
                    <div>
                      Redis Full-Load:<br />
                      <strong style={{ color: "var(--tc-neon)" }}>
                        {LIVE_EVIDENCE.fullStrict.verdict.acknowledged_writes.toLocaleString()} writes · {LIVE_EVIDENCE.fullStrict.verdict.lost} lost
                      </strong>
                    </div>
                    <div>
                      Postgres 17:<br />
                      <strong style={{ color: "var(--tc-cyan)" }}>
                        {LIVE_EVIDENCE.pgStrict.verdict.pgbench_counted.toLocaleString()}/{LIVE_EVIDENCE.pgStrict.verdict.history_holds.toLocaleString()} txns · {LIVE_EVIDENCE.pgStrict.verdict.clients_aborted} abort
                      </strong>
                    </div>
                    <div>
                      Node Orders:<br />
                      <strong style={{ color: "var(--tc-teal)" }}>
                        {LIVE_EVIDENCE.orders.verdict.confirmed.toLocaleString()}/{LIVE_EVIDENCE.orders.verdict.charges.toLocaleString()} charged 1×
                      </strong>
                    </div>
                    <div>
                      Xeon Core Affinity:<br />
                      <strong style={{ color: "var(--tc-neon)" }}>
                        {Math.round(corePinned?.requests_per_second ?? 5371).toLocaleString()} req/s ({coreBoost}× vs {Math.round(coreAnywhere?.requests_per_second ?? 1082).toLocaleString()})
                      </strong>
                    </div>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--text-3)" }}>
                    WireGuard private link (<code>10.99.0.1 ↔ 10.99.0.2:7400</code>) + PostgreSQL 16 lease fencing &amp; crash reconciliation.
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* SCENES 06..09: EMBEDDED CONSOLES INSIDE GLASS WINDOWS */}
          <section data-scene="s06-failover" className="scene" aria-label="Failover Showcase">
            <div className="pg">
              <div className="pg-copy">
                <div className="s-label"><span className="pg-n">01</span> FAILOVER BENCHMARKS</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>Redis, Postgres &amp; Node</h2>
                <ul className="pg-points">
                  <li>300 consecutive kills survived with 0 dropped sockets</li>
                  <li>Postgres 17 pgbench open temp-table transactions preserved</li>
                  <li>1.37M acked writes at full gate load with zero duplicates</li>
                </ul>
                <Link href="/failover" className="s-btn s-btn-primary">Open Failover Benchmarks <ArrowRight size={14} /></Link>
              </div>
              <div className="pg-window">
                <div className="pg-bar">
                  <i className="pg-dot" style={{ background: "#ff5f57" }} />
                  <i className="pg-dot" style={{ background: "#febc2e" }} />
                  <i className="pg-dot" style={{ background: "#39ff88" }} />
                  <span className="pg-url">twincut.local/failover</span>
                </div>
                <div className="pg-inner"><FailoverLabView compact /></div>
              </div>
            </div>
          </section>

          <section data-scene="s07-matrix" className="scene" aria-label="Experiment Matrix Showcase">
            <div className="pg">
              <div className="pg-copy">
                <div className="s-label"><span className="pg-n">02</span> 6×4 POLICY MATRIX</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>P0..A2 Skew Audit</h2>
                <ul className="pg-points">
                  <li>Compare <code>fresh</code>, <code>stable</code>, <code>guard</code>, and <code>witness</code> policies side-by-side</li>
                  <li>Real UCI <code>retail-v1</code> dataset (<code>L-0001..L-0005</code> from 530,104 clean lines)</li>
                  <li>Isolated <code>egress=false</code> siblings prevent external leakage</li>
                </ul>
                <Link href="/experiment" className="s-btn s-btn-primary">Open Interactive 6×4 Console <ArrowRight size={14} /></Link>
              </div>
              <div className="pg-window">
                <div className="pg-bar">
                  <i className="pg-dot" style={{ background: "#ff5f57" }} />
                  <i className="pg-dot" style={{ background: "#febc2e" }} />
                  <i className="pg-dot" style={{ background: "#39ff88" }} />
                  <span className="pg-url">twincut.local/experiment</span>
                </div>
                <div className="pg-inner">
                  <div style={{ display: "grid", gap: 12 }}>
                    <div className="s-label">Recorded Summary · {recordedMatrix.scenario} · {recordedMatrix.lineAlias}</div>
                    <div className="tc-kpis-4">
                      <div className="tc-card"><strong>PASS</strong><div className="mono" style={{ fontSize: 22, color: "var(--tc-neon)" }}>{matrixCounts.pass}</div></div>
                      <div className="tc-card"><strong>BLOCK</strong><div className="mono" style={{ fontSize: 22, color: "var(--tc-cyan)" }}>{matrixCounts.block}</div></div>
                      <div className="tc-card"><strong>DUP</strong><div className="mono" style={{ fontSize: 22, color: "var(--crit)" }}>{matrixCounts.dup}</div></div>
                      <div className="tc-card"><strong>MISSING</strong><div className="mono" style={{ fontSize: 22, color: "var(--warn)" }}>{matrixCounts.missing}</div></div>
                    </div>
                    <div className="tc-card tc-split-2">
                      <div>
                        <span className="tc-badge tc-badge-DUP">P2 · stable → DUP</span>
                        <p className="s-body" style={{ fontSize: 13, marginTop: 6 }}>Pre-act sender + post-act receiver re-runs action without proof → 2 rows (<code>receipt=1, 2</code>).</p>
                      </div>
                      <div>
                        <span className="tc-badge tc-badge-PASS">P2 · guard → PASS</span>
                        <p className="s-body" style={{ fontSize: 13, marginTop: 6 }}>Idempotent guard verifies ledger marker before committing → single receipt <code>1</code>.</p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section data-scene="s08-live" className="scene" aria-label="Live Cluster Replay Showcase">
            <div className="pg">
              <div className="pg-copy">
                <div className="s-label"><span className="pg-n">03</span> GUIDED LIVE REPLAY</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>Stream Real Recoveries</h2>
                <ul className="pg-points">
                  <li>Replay real captured output from <code>evidence/live/tour.json</code></li>
                  <li>Inspect Redis counting, Postgres TXNs, and ordinary failure contrast</li>
                  <li>Connects to live Fastify SSE <code>/api/v1/runs/:id/stream</code> when running</li>
                </ul>
                <Link href="/live" className="s-btn s-btn-primary">Open Live Replay <ArrowRight size={14} /></Link>
              </div>
              <div className="pg-window">
                <div className="pg-bar">
                  <i className="pg-dot" style={{ background: "#ff5f57" }} />
                  <i className="pg-dot" style={{ background: "#febc2e" }} />
                  <i className="pg-dot" style={{ background: "#39ff88" }} />
                  <span className="pg-url">twincut.local/live</span>
                </div>
                <div className="pg-inner"><LiveReplayView compact seen={scene === 7} /></div>
              </div>
            </div>
          </section>

          <section data-scene="s09-faults" className="scene" aria-label="Fault Lab Showcase">
            <div className="pg">
              <div className="pg-copy">
                <div className="s-label"><span className="pg-n">04</span> FAULTS, REWIND &amp; WORKERS</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>Kill TwinCut Itself</h2>
                <ul className="pg-points">
                  <li>7 double-failure drills including keeper/gate crashes &amp; poison pills</li>
                  <li><code>twincut rewind --before</code> recovers 3,000 flushed keys in 583 ms</li>
                  <li>3-worker Virtax eviction migrates open connections across hosts</li>
                </ul>
                <Link href="/faults" className="s-btn s-btn-primary">Open Fault Lab <ArrowRight size={14} /></Link>
              </div>
              <div className="pg-window">
                <div className="pg-bar">
                  <i className="pg-dot" style={{ background: "#ff5f57" }} />
                  <i className="pg-dot" style={{ background: "#febc2e" }} />
                  <i className="pg-dot" style={{ background: "#39ff88" }} />
                  <span className="pg-url">twincut.local/faults</span>
                </div>
                <div className="pg-inner"><FaultLabView compact /></div>
              </div>
            </div>
          </section>

          {/* SCENE 10: INTERACTIVE DUAL-CHANNEL OSCILLOSCOPE DEMO */}
          <section data-scene="s10-demo" className="scene" aria-label="Interactive Live Demo">
            <div className="demo-wrap">
              <div className="s-copy-panel" style={{ display: "grid", gap: 16 }}>
                <span className="s-label">LIVE PRODUCT SIMULATOR</span>
                <h2 className="s-display" style={{ fontSize: "clamp(32px, 3.3vw, 54px)" }}>Watch It Splice</h2>
                <p className="s-body">
                  Inject a fault right inside the console. Notice how the Cyan Client TCP channel never drops while
                  Gate buffers requests, catches up at {fullCatchupX}x, and hands the live sockets to the restored sibling.
                </p>
                <Link href="/demo" className="s-btn s-btn-primary">
                  Open Fullscreen Simulator <ArrowRight size={14} />
                </Link>
              </div>
              <TwinCutOscilloscope compact seen={scene === 9} />
            </div>
          </section>

          {/* SCENE 11: QUICKSTART */}
          <section data-scene="s11-start" className="scene" aria-label="Quickstart CLI">
            <div className="start-grid">
              <div className="s-copy-panel" style={{ display: "grid", gap: 18 }}>
                <span className="s-label">TRY IT LOCALLY OR IN CLOUD</span>
                <h2 className="s-display" style={{ fontSize: "clamp(32px, 3.4vw, 58px)" }}>Run It Yourself</h2>
                <p className="s-body">
                  Start the local P0..A2 verification suite in seconds with zero cloud dependencies, or attach <code>twincut keep</code> to a live KVM Virtax worker.
                </p>
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  <Link href="/experiment" className="s-btn s-btn-primary">Open Console <ArrowRight size={14} /></Link>
                  <Link href="/failover" className="s-btn">All Benchmarks</Link>
                </div>
              </div>

              <div style={{ display: "grid", gap: 16 }}>
                <div className="s-glass" style={{ padding: 22, display: "grid", gap: 12 }}>
                  <div className="s-label" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Terminal size={14} /> 01 · KEEP A VIRTAX MACHINE ALIVE BEHIND TCP
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", background: "rgba(2,8,10,0.65)", padding: "10px 14px", borderRadius: 10, border: "1px solid var(--s-glass-line)" }}>
                    <code style={{ border: 0, background: "transparent", padding: 0 }}>
                      twincut keep my-redis --port 6379 --turns strict --every 4
                    </code>
                    <CopyButton text="twincut keep my-redis --port 6379 --turns strict --every 4" />
                  </div>
                </div>

                <div className="s-glass" style={{ padding: 22, display: "grid", gap: 12 }}>
                  <div className="s-label" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Terminal size={14} /> 02 · RUN P0..A2 EXPERIMENT &amp; TIME-TRAVEL REWIND
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", background: "rgba(2,8,10,0.65)", padding: "10px 14px", borderRadius: 10, border: "1px solid var(--s-glass-line)" }}>
                    <code style={{ border: 0, background: "transparent", padding: 0 }}>
                      pnpm smoke &amp;&amp; pnpm matrix &amp;&amp; pnpm verify-evidence
                    </code>
                    <CopyButton text="pnpm smoke && pnpm matrix && pnpm verify-evidence" />
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* SCENE 12: FAQ & TRIPLE ECHO FOOTER */}
          <section data-scene="s12-faq" className="scene" aria-label="FAQ and Footer">
            <div className="faq-wrap">
              <div className="faq-cols">
                <div className="s-copy-panel" style={{ display: "grid", gap: 14 }}>
                  <span className="s-label">BEFORE YOU ASK</span>
                  <h2 className="s-display" style={{ fontSize: "clamp(30px, 3vw, 48px)" }}>Engineering Notes</h2>
                  <p className="s-body">
                    Full architecture, kernel probe details, and reproducible raw evidence JSONs live directly in the repository.
                  </p>
                </div>

                <div className="faq-list-panel">
                  {FAQS.map((item, idx) => {
                    const isOpen = openFaq === idx;
                    return (
                      <div key={item.q} className="faq-item">
                        <button
                          type="button"
                          className="faq-btn"
                          aria-expanded={isOpen}
                          onClick={() => setOpenFaq(isOpen ? -1 : idx)}
                        >
                          <span className="s-label">0{idx + 1}</span>
                          <span>{item.q}</span>
                          <ChevronDown
                            size={18}
                            style={{ transform: isOpen ? "rotate(180deg)" : "none", transition: "transform 0.2s" }}
                          />
                        </button>
                        {isOpen && (
                          <p className="s-body" style={{ padding: "0 4px 16px 48px", fontSize: 14.5 }}>
                            {item.a}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <footer style={{ borderTop: "1px solid var(--s-glass-line)", paddingTop: 18, display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "flex-end", gap: 20 }}>
                <div>
                  <div className="footer-echo" aria-hidden="true">
                    <span className="e1">One machine · Lost live · Zero drop</span>
                    <span className="e2">One machine · Lost live · Zero drop</span>
                    <span className="e3">One machine · Lost live · Zero drop</span>
                  </div>
                  <div style={{ marginTop: 8, fontSize: 12.5, color: "var(--s-ink-3)" }}>
                    TwinCut · Apache-2.0 · Rust Gate + Keeper + Mixed-Restore Verification
                  </div>
                </div>

                <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                  <Link href="/experiment" className="s-btn s-btn-primary">
                    Launch Operator Console <ArrowRight size={14} />
                  </Link>
                  <button
                    type="button"
                    className="s-btn"
                    style={{ width: 42, padding: 0, justifyContent: "center" }}
                    onClick={() => jumpTo(0)}
                    aria-label="Back to top"
                  >
                    <ArrowUp size={16} />
                  </button>
                </div>
              </footer>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
