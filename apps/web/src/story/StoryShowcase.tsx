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
import { LIVE_EVIDENCE, type SpeedRow } from "../data/live-evidence";
import { getRecordedRun } from "../lib/evidence";
import { count, runNumber, seconds } from "../lib/format";
import { at, WAY } from "./scroll";
import { PastScene } from "./scenes/PastScene";
import { SERVERS, ServersScene } from "./scenes/ServersScene";
import { StepInScene } from "./scenes/StepInScene";
import { TurnsScene } from "./scenes/TurnsScene";

const FILM = "https://youtu.be/btfH-LEOsMs";

gsap.registerPlugin(ScrollTrigger);

/** Where a scene is there in full. Between two of these, one fades into the next. */
const RESTS: ReadonlyArray<readonly [number, number]> = (
  [
    [0, 3], [7.1, 7.8], [10.3, 11.4], [13.9, 15.2], [20, 24.3], [27.3, 28.2], [30.5, 31.4], [33.7, 34.2], [38.8, 42.6],
    [45.8, 50.6], [53.8, 58.6], [61.8, 66.6], [69.8, 74.6],
    [78.6, 83], [85.6, 91.5], [94.8, 101.5], [104.8, 110.5], [113.8, 119.5], [122.8, 128], [131.2, 134.2], [137.4, 140],
  ] as const
).map(([from, to]) => [at(from), at(to)] as const);

/** How long the page has to be still before it goes on to a scene that is only half there. */
const STILL_MS = 160;

/** The scenes in their order, and where each but the last one ends. */
const SCENES = [
  "s01-hero",
  "s02-words",
  "s03-lies",
  "s04-steps",
  "s04-second",
  "s04-step-in",
  "s04-servers",
  "s04-past",
  "s04-turns",
  "s05-arch",
  "s06-failover",
  "s07-matrix",
  "s08-live",
  "s09-faults",
  "s10-demo",
  "s11-start",
  "s12-faq",
];
const SCENE_ENDS = [4.5, 17, 26, 35.9, 43.8, 51.8, 59.8, 67.8, 75.8, 83.8, 93, 103, 112, 121, 129.5, 135.6].map(at);

/** Requests a second that Redis answered, one at a time on each connection. */
function requests(from: { rows: SpeedRow[] }, way: string, connections: number): string {
  return count(Math.round(from.rows.find((r) => r.way === way && r.connections === connections && r.pipeline === 1)!.requests_per_second));
}

const { speed: amd, speedElsewhere: intel, pgStrict, roundsStandby: beside, roundsStrict: alone } = LIVE_EVIDENCE;

/** What `--standby` does, step by step. */
const SECOND_STEPS = [
  { title: "It starts from a point", text: "On another worker, if there is one. The first machine goes on meanwhile." },
  { title: "It gets each request later", text: "Only once the first machine has answered it. A request that kills the first one is not yet in the second." },
  { title: "Its answers are compared", text: "Byte for byte with those of the first, and none reaches a client. If one differs, it is given up and another is made." },
  { title: "It takes the place", text: "When the first machine is lost, the gate joins the second to the connections that the clients still hold." },
];

/** The run with a second machine, next to the same figures of the run without one. */
const SECOND_FIGURES = [
  ["Back after the kill", ...[beside, alone].map((r) => `${count(r.min_back_ms)} to ${count(r.max_back_ms)} ms`)],
  ["Longest wait for an answer", ...[beside, alone].map((r) => seconds(r.verdict.longest_wait_s * 1000, 3))],
  ["Writes told, lost, doubled", ...[beside, alone].map((r) => `${count(r.verdict.acknowledged_writes)}, ${r.verdict.lost}, ${r.verdict.doubled}`)],
  ["Connections broken", ...[beside, alone].map((r) => `${r.verdict.breaks} of ${r.verdict.connections}`)],
] as const;

const FAQS = [
  {
    q: "Does TwinCut change Redis, Postgres or my application?",
    a: "No, and nothing is installed in your machine. The calls that it makes to other services have to go through the gate.",
  },
  {
    q: "How does it come back while clients stay connected?",
    a: "Clients are connected to the gate, not to the machine. When the machine is lost, the keeper starts a copy from an older point. The gate asks the copy's kernel how far each connection was, feeds it the rest of the log, and then joins it to the clients. They wait for that long.",
  },
  {
    q: "What if the copy says something else than before?",
    a: "The gate compares every byte that the copy repeats with the log. At the first one that differs it refuses the copy and tries an older point. If every point is refused, clients go on waiting until you choose: try all points again, go back to before a request, or make an ordinary restore with twincut start-over.",
  },
  {
    q: "When do connections break, or answers get lost?",
    a: "Connections break after twincut rewind or start-over, when a request kills the machine and its copy each time, and when the gate's worker is lost and there is no --mirror. If the gate, its mirror and the machine are all gone for good, all since the newest point is gone. If a client was told the time or a random number since the point, the copy is refused, unless the gate runs with --cover.",
  },
  {
    q: "What if TwinCut itself is lost?",
    a: `With --mirror and --in-cluster everything it is made of is on two workers, and either can be lost. In ${SERVERS.losses} losses of a worker, most of them containers on one computer, clients had been told of ${count(SERVERS.told)} writes: ${SERVERS.gone} were gone, ${SERVERS.doubled} were doubled, and ${SERVERS.broken} connections broke. The longest took ${seconds(SERVERS.longest_ms)}, and most of that was Virtax making sure that the worker was dead.`,
  },
  {
    q: "What does it cost in throughput?",
    a: `With the usual settings the gate lets in one request at a time. With 8 connections Redis answered ${requests(amd, "strict", 8)} requests a second instead of ${requests(amd, "direct", 8)} on an AMD server, and ${requests(amd, "queued", 8)} with --turns queued. The worst case with the usual settings was 50 connections on an Intel server: ${requests(intel, "strict", 50)} instead of ${requests(intel, "direct", 50)}. Postgres 17 made ${count(Math.round(pgStrict.transactions_per_second.gated))} transactions a second instead of ${count(Math.round(pgStrict.transactions_per_second.direct))}.`,
  },
  {
    q: "What does --standby add?",
    a: `A second machine that is in step all the time and takes over. In one run of ${beside.asked_for} losses it was there ${count(beside.min_back_ms)} to ${count(beside.max_back_ms)} ms after the kill. It takes as much memory and work as the first one. The keeper runs a small program in it once, so that it can go on at the first one's address.`,
  },
  {
    q: "Is the P0..A2 experiment part of the product?",
    a: "No. It is an earlier, separate part of the project. It shows what goes wrong when two machines that talk to each other are restored from points of different moments. The results here are from a local run without Virtax, and nothing in it tests the gate.",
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
  /** The scenes follow each other at their own heights, and none fades into the next. */
  const [stacked, setStacked] = useState(false);
  const [openFaq, setOpenFaq] = useState<number>(0);

  /** Where the scenes follow each other at their own heights, it goes to the scene by its name. */
  const jumpTo = useCallback((ratio: number, scene?: string) => {
    const track = trackRef.current;
    if (!track) return;
    const maxY = Math.max(1, track.scrollHeight - window.innerHeight);
    const y = ratio * maxY;
    const target = scene ? rootRef.current?.querySelector(`[data-scene="${scene}"]`) : null;
    if (lenisRef.current) lenisRef.current.scrollTo(y, { duration: 1.0 });
    else if (target) target.scrollIntoView({ behavior: "smooth" });
    else window.scrollTo({ top: y, behavior: "smooth" });
  }, []);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const mobile = window.innerWidth < 920;

    let gl: TwinCutStageGL | null = null;
    if (canvasRef.current) {
      try {
        gl = new TwinCutStageGL(canvasRef.current, reduced);
      } catch {
        // Not every browser can draw it. The page says the same without what is behind it.
      }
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
      setStacked(true);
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
      // A whole pixel inside the scene, or it would be short of it and go there again without end.
      const to = lenis.direction < 0 ? Math.floor(RESTS[next - 1]![1] * lenis.limit) : Math.ceil(rest[0] * lenis.limit);
      lenis.scrollTo(to, { duration: 0.9, easing: (t) => 0.5 - Math.cos(Math.PI * t) / 2 });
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

      const sceneEls = SCENES.map(sceneSel);
      let active = -1;
      const setActive = (idx: number) => {
        if (idx === active) return;
        active = idx;
        sceneEls.forEach((el, i) => el?.classList.toggle("is-active", i === idx));
        setScene(idx);
      };
      setActive(0);

      const tl = gsap.timeline({ defaults: { ease: "none" } });

      // The whole way is WAY units long, and ScrollTrigger maps it to [0..1]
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

      // 36 -> 43.8: The Second Machine, whose steps come in one after the other
      tl.fromTo("[data-scene='s04-second']", { autoAlpha: 0, y: 26 }, { autoAlpha: 1, y: 0, duration: 1.3 }, 36)
        .fromTo(".second-step", { opacity: 0, y: 14 }, { opacity: 1, y: 0, stagger: 0.4, duration: 1 }, 36.6)
        .to("[data-scene='s04-second']", { autoAlpha: 0, y: -22, duration: 1.2 }, 42.6);

      // 44 -> 75.8: A Gate That Steps In, a Server Taken Away, the Past, and Many Requests at Once
      (
        [
          ["s04-step-in", 44, 50.6],
          ["s04-servers", 52, 58.6],
          ["s04-past", 60, 66.6],
          ["s04-turns", 68, 74.6],
        ] as const
      ).forEach(([name, enter, leave]) => {
        tl.fromTo(`[data-scene='${name}']`, { autoAlpha: 0, y: 26 }, { autoAlpha: 1, y: 0, duration: 1.5 }, enter).to(
          `[data-scene='${name}']`,
          { autoAlpha: 0, y: -22, duration: 1.2 },
          leave,
        );
      });

      // 75 -> 83: Architecture 4-Chapter Spine
      if (gl) {
        tl.to(gl.state, { scatter: 0.85, tunnel: 0.15, camZ: 8.2, duration: 4 }, 75.5);
      }
      tl.fromTo("[data-scene='s05-arch']", { autoAlpha: 0 }, { autoAlpha: 1, duration: 2.5 }, 76)
        .fromTo(".arch-spine-fill", { scaleY: 0.15 }, { scaleY: 1, duration: 6 }, 77)
        .to("[data-scene='s05-arch']", { autoAlpha: 0, duration: 2 }, 83);

      // 84 -> 121: Strictly non-overlapping Embedded Interactive Glass Windows
      if (gl) {
        tl.to(gl.state, { tunnel: 0.12, uSplines: 0.25, beamIn: 0.12, beamOut: 0.12, embers: 0.2, scatter: 0.55, duration: 2.5 }, 83.8);
      }
      const pgSpecs: Array<[string, number, number]> = [
        ["s06-failover", 84, 91.5],
        ["s07-matrix", 93.2, 101.5],
        ["s08-live", 103.2, 110.5],
        ["s09-faults", 112.2, 119.5],
      ];
      pgSpecs.forEach(([name, enter, leave]) => {
        tl.fromTo(
          `[data-scene='${name}']`,
          { autoAlpha: 0, y: 26, scale: 0.97 },
          { autoAlpha: 1, y: 0, scale: 1, duration: 1.5 },
          enter,
        ).to(`[data-scene='${name}']`, { autoAlpha: 0, y: -22, duration: 1.3 }, leave);
      });

      // 121.2 -> 129.3: Interactive Oscilloscope Demo + Horizon U-Dome Rise
      if (gl) {
        tl.to(gl.state, { horizon: 0.95, tunnel: 0.14, scatter: 0.18, uSplines: 0.42, camZ: 6.6, embers: 0.35, beamIn: 0.18, beamOut: 0.18, duration: 2 }, 121.2);
      }
      tl.fromTo("[data-scene='s10-demo']", { autoAlpha: 0, scale: 0.97 }, { autoAlpha: 1, scale: 1, duration: 1.5 }, 121.2)
        .to("[data-scene='s10-demo']", { autoAlpha: 0, y: -22, duration: 1.3 }, 128);

      // 129.7 -> 135.4: Quickstart CLI
      if (gl) {
        tl.to(gl.state, { warp: 0.14, horizon: 0.9, tunnel: 0.12, uSplines: 0.28, embers: 0.2, duration: 2 }, 129.7);
      }
      tl.fromTo("[data-scene='s11-start']", { autoAlpha: 0, y: 24 }, { autoAlpha: 1, y: 0, duration: 1.4 }, 129.7)
        .to("[data-scene='s11-start']", { autoAlpha: 0, duration: 1.2 }, 134.2);

      // 135.8 -> 140: FAQ & Triple-Echo Kinetic Footer
      if (gl) {
        tl.to(gl.state, { warp: 0.06, tunnel: 0.12, horizon: 0.95, embers: 0.2, scatter: 0.16, uSplines: 0.3, duration: 2 }, 135.8);
      }
      tl.set("[data-scene='s12-faq']", { autoAlpha: 0 }, 0)
        .fromTo("[data-scene='s12-faq']", { autoAlpha: 0, y: 24 }, { autoAlpha: 1, y: 0, duration: 1.5 }, 135.8);

      // Pad timeline to the full way
      tl.to({}, { duration: 0.01 }, WAY);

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
          setStepNum(p < at(29) ? "01" : p < at(32) ? "02" : "03");
          setChapter(p < at(78) ? "01" : p < at(80) ? "02" : p < at(82) ? "03" : "04");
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
                <span className="l2">Lost live.</span>
                <span className="l3">Clients wait.</span>
              </h1>

              <div className="hero-sub">
                <p className="s-body">
                  You run Redis, Postgres 17 or Node in a Virtax machine, and it is lost with its memory and its disk. TwinCut
                  starts a copy from an older point, brings it up to the last byte, and joins it to the connections that the
                  clients still hold at the <code>gate</code>.
                </p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                  <button type="button" className="s-btn s-btn-primary" onClick={() => jumpTo(at(124), "s10-demo")}>
                    <Play size={14} />
                    Watch the Simulation
                  </button>
                  <Link href="/failover" className="s-btn">
                    See the Runs
                    <ArrowRight size={14} />
                  </Link>
                  <a href={FILM} target="_blank" rel="noreferrer" className="s-btn">
                    <Play size={14} />
                    The Film
                  </a>
                </div>
              </div>
            </div>

            <div className="hero-bottom">
              <div className="hero-badge">
                <span className="s-label">Built on Virtax points + Linux TCP_REPAIR</span>
                <p className="hero-badge-statement">
                  {LIVE_EVIDENCE.longStrict.recovered} losses in a row at a light load: {LIVE_EVIDENCE.longStrict.verdict.breaks} connections
                  broken, {LIVE_EVIDENCE.longStrict.verdict.lost} told writes gone. It holds for software whose answers can be
                  repeated. With <code>--mirror</code> the server of the gate can be lost as well.
                </p>
              </div>

              <div className="hero-cards">
                <Link href="/failover" className="s-glass hero-card">
                  <span className="hero-card-kicker">
                    <span>GATE + KEEPER</span>
                    <span>{LIVE_EVIDENCE.fullStrict.rounds.length} LOSSES</span>
                  </span>
                  <strong className="hero-card-val" style={{ color: "#39FF88" }}>
                    {count(LIVE_EVIDENCE.fullStrict.verdict.acknowledged_writes)} Writes
                  </strong>
                  <span className="hero-card-sub">Full load: 0 lost, 0 doubled, 0 of 8 connections broken</span>
                </Link>

                <Link href="/experiment" className="s-glass hero-card">
                  <span className="hero-card-kicker">
                    <span>EARLIER EXPERIMENT</span>
                    <span>{recordedMatrix.cells.length} CELLS</span>
                  </span>
                  <strong className="hero-card-val" style={{ color: "#1CE8FF" }}>
                    {matrixCounts.pass} PASS · {matrixCounts.block} BLOCK
                  </strong>
                  <span className="hero-card-sub">
                    {matrixCounts.dup} DUP &amp; {matrixCounts.missing} MISSING in a local run. The gate is not part of it
                  </span>
                </Link>
              </div>
            </div>
          </section>

          {/* SCENE 02: THESIS ROLL WORDS + ORBITING KPI PILLS */}
          <section data-scene="s02-words" className="scene" aria-label="Failover Thesis">
            <div className="words">
              <div className="s-label words-kicker">WHEN THE MACHINE BEHIND THE GATE IS LOST</div>
              <div className="words-stage">
                <div className="s-display w w1">ONE MACHINE</div>
                <div className="s-display w w2">IT IS LOST</div>
                <div className="s-display w w3">ITS CLIENTS WAIT</div>
              </div>
              <ul className="words-orbit" aria-label="Measured highlights">
                <li className="orb orb-1">
                  <b>{LIVE_EVIDENCE.longStrict.recovered}/{LIVE_EVIDENCE.longStrict.asked_for}</b>
                  <span>Losses in a row, light load</span>
                </li>
                <li className="orb orb-2">
                  <b style={{ color: "#1CE8FF" }}>{LIVE_EVIDENCE.longStrict.verdict.breaks} / {LIVE_EVIDENCE.longStrict.verdict.connections}</b>
                  <span>Connections broken in that run</span>
                </li>
                <li className="orb orb-3">
                  <b>{seconds(LIVE_EVIDENCE.longStrict.median_back_ms)}</b>
                  <span>Median time until back</span>
                </li>
                <li className="orb orb-4">
                  <b style={{ color: "#00F5B8" }}>{fullCatchupX}x</b>
                  <span>Replay speed in the full-load run</span>
                </li>
              </ul>
            </div>
          </section>

          {/* SCENE 03: FOUR WAYS FAILOVER & RESTORES BREAK */}
          <section data-scene="s03-lies" className="scene" aria-label="Four failure modes">
            <div className="lies">
              <div className="lies-text">
                <span className="s-label">WHY A RESTORE ALONE IS NOT ENOUGH</span>
                <h2 className="s-display lies-title">Four ways a restore goes wrong</h2>
                <p className="s-body">
                  A restored machine can pass its health check and still have forgotten what it told its clients.
                </p>
                <ul className="lies-legend">
                  <li><i className="lg-cyan" /><span><strong>Client</strong> Stays connected to the gate</span></li>
                  <li><i className="lg-neon" /><span><strong>In step</strong> The copy knows all that was told</span></li>
                  <li><i className="lg-crit" /><span><strong>Out of step</strong> Lost, doubled or broken off</span></li>
                </ul>
              </div>

              <div className="lies-track">
                <div className="lies-row">
                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">01 · ORDINARY RESTORE</span>
                      <span className="lies-tag">
                        {count(LIVE_EVIDENCE.plain.verdict.forgotten ?? 0)} LOST · {LIVE_EVIDENCE.plain.verdict.breaks} BREAKS
                      </span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>TOLD, THEN GONE</h3>
                    <pre className="lies-code">{`plain.json (${LIVE_EVIDENCE.plain.roundsCount} losses):
gone afterwards:  ${count(LIVE_EVIDENCE.plain.verdict.forgotten ?? 0)} values
given out twice:  ${count(LIVE_EVIDENCE.plain.verdict.doubled)} values
connections broken: ${LIVE_EVIDENCE.plain.verdict.breaks} times`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      Redis without the gate. Values of a counter that clients had been told were gone after the restore, and were given out again.
                    </p>
                  </article>

                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">02 · EARLIER EXPERIMENT</span>
                      <span className="lies-tag">DUP</span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>DONE TWICE</h3>
                    <pre className="lies-code">{`sender:   from before the request
receiver: from after it
policy stable, pair P2: DUP`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      The restored sender asks again. The receiver has done it once already and does it a second time (<code>receipt=2</code>).
                    </p>
                  </article>

                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">03 · EARLIER EXPERIMENT</span>
                      <span className="lies-tag">MISSING</span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>CONFIRMED BUT GONE</h3>
                    <pre className="lies-code">{`sender:   holds receipt 1
receiver: from before, 0 rows
policy stable, pair A0: MISSING`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      The sender holds a receipt, and the receiver was restored from before the order. With the policy <code>guard</code> it is refused instead.
                    </p>
                  </article>

                  <article className="s-glass lies-card">
                    <div className="lies-head">
                      <span className="s-label">04 · --TURNS FREE</span>
                      <span className="lies-tag">REFUSED</span>
                    </div>
                    <h3 className="s-display" style={{ fontSize: 22 }}>A RACE THAT ENDS ANOTHER WAY</h3>
                    <pre className="lies-code">{`long-free.json:
back from ${LIVE_EVIDENCE.longFree.recovered} of ${LIVE_EVIDENCE.longFree.asked_for} planned losses,
then every point was refused`}</pre>
                    <p className="s-body" style={{ fontSize: 13.5 }}>
                      When requests may race, a copy can do them in another order. The gate refuses such a copy, and clients go on waiting. The default is one request at a time.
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
                  What the <code>gate</code> and the <code>keeper</code> do so that clients keep their connections. All that they notice is a pause.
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
                  <div className="s-label">STEP 01 · WRITE IT DOWN</div>
                  <div>
                    <h3 className="s-display" style={{ fontSize: 26, marginBottom: 10 }}>The Gate Keeps One Log</h3>
                    <p className="s-body">
                      Every connection, every byte in and out and every end is written down in one order (<code>core.rs</code>) before
                      it is passed on. The keeper takes a Virtax point every so often: memory, disks and open connections of one moment.
                    </p>
                  </div>
                  <div className="steps-chips">
                    <span className="steps-chip">gate/src/core.rs</span>
                    <span className="steps-chip">--every 30 (seconds)</span>
                    <span className="steps-chip">mark-begin / mark-end</span>
                  </div>
                </article>

                <article className="s-glass steps-card steps-card-1">
                  <div className="s-label">STEP 02 · NOTICE THE LOSS AND ASK</div>
                  <div>
                    <h3 className="s-display" style={{ fontSize: 26, marginBottom: 10 }}>Ask the Copy How Far It Was</h3>
                    <p className="s-body">
                      The machine counts as lost when it has not answered for half a second, when Virtax says so, or when another kernel
                      answers in its place. The keeper starts a copy from the newest point. The gate sends a byte outside the window on
                      each connection, and the copy&apos;s kernel answers how much it has received and sent.
                    </p>
                  </div>
                  <div className="steps-chips">
                    <span className="steps-chip">gate/src/pulse.rs</span>
                    <span className="steps-chip">RFC 9293 §3.10.7.4</span>
                    <span className="steps-chip">nothing installed in it</span>
                  </div>
                </article>

                <article className="s-glass steps-card steps-card-2">
                  <div className="s-label">STEP 03 · REPLAY AND JOIN</div>
                  <div>
                    <h3 className="s-display" style={{ fontSize: 26, marginBottom: 10 }}>Feed It the Rest, Then Join</h3>
                    <p className="s-body">
                      The gate builds its ends of the connections again with <code>TCP_REPAIR</code> and feeds the copy only what it has
                      not seen. Every byte the copy repeats is compared with the log, and none is passed on. At the end of the log the
                      gate joins it to the clients. If a byte differs, the copy is refused and an older point is tried.
                    </p>
                  </div>
                  <div className="steps-chips">
                    <span className="steps-chip">TCP_REPAIR</span>
                    <span className="steps-chip">every byte compared</span>
                    <span className="steps-chip">an older point if it differs</span>
                  </div>
                </article>
              </div>
            </div>
          </section>

          {/* THE SECOND MACHINE */}
          <section data-scene="s04-second" className="scene" aria-label="A second machine that is already there">
            <div className="pg">
              <div className="pg-copy">
                <span className="s-label">WITH --STANDBY</span>
                <h2 className="s-display" style={{ fontSize: "clamp(28px, 2.9vw, 46px)" }}>A second machine that is already there</h2>
                <p className="s-body">
                  Without it, a copy is started after the loss and has to catch up. With it, a second machine does everything again
                  beside the first one, all the time.
                </p>
                <p className="s-body">
                  It takes as much memory and work as the first one. If it is lost or given up, the points are still there.
                </p>
              </div>
              <div className="pg-window">
                <div className="pg-bar">
                  <i className="pg-dot" style={{ background: "#ff5f57" }} />
                  <i className="pg-dot" style={{ background: "#febc2e" }} />
                  <i className="pg-dot" style={{ background: "#39ff88" }} />
                  <span className="pg-url">twincut keep redis --port 6379 --standby</span>
                </div>
                <div className="pg-inner" style={{ display: "grid", gap: 12, alignContent: "start" }}>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", gap: 10 }}>
                    {SECOND_STEPS.map((step, i) => (
                      <div key={step.title} className="tc-card second-step" style={{ padding: 14 }}>
                        <div className="s-label">0{i + 1} · {step.title}</div>
                        <p className="s-body" style={{ fontSize: 13.5, marginTop: 6 }}>{step.text}</p>
                      </div>
                    ))}
                  </div>
                  <div className="tc-card" style={{ padding: 14 }}>
                    <table className="tc-matrix tc-fits" style={{ minWidth: 0, fontSize: 13.5 }}>
                      <thead>
                        <tr>
                          <th>Measured on Virtax</th>
                          <th>With <span style={{ whiteSpace: "nowrap" }}>--standby</span></th>
                          <th>Without</th>
                        </tr>
                      </thead>
                      <tbody>
                        {SECOND_FIGURES.map(([what, second, copy]) => (
                          <tr key={what}>
                            <td>{what}</td>
                            <td className="mono" style={{ color: "var(--tc-neon)" }}>{second}</td>
                            <td className="mono">{copy}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--text-3)" }}>
                    Two runs with Redis and eight clients at up to {beside.rate} rounds of requests a second each: {beside.asked_for} losses
                    with a second machine (run {runNumber(beside.run)}), {alone.asked_for} without (run {runNumber(alone.run)}). Each run was on
                    one server with one worker, so neither shows the loss of a worker.
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* A MACHINE IN USE, WHAT ELSE CAN BE LOST, WHAT THE LOG KNOWS, AND MANY REQUESTS AT ONCE */}
          <section data-scene="s04-step-in" className="scene" aria-label="A gate steps in front of a busy machine">
            <StepInScene />
          </section>
          <section data-scene="s04-servers" className="scene" aria-label="A server can be lost">
            <ServersScene />
          </section>
          <section data-scene="s04-past" className="scene" aria-label="Any moment of the past">
            <PastScene seen={SCENES[scene] === "s04-past"} still={stacked} />
          </section>
          <section data-scene="s04-turns" className="scene" aria-label="Many requests at once">
            <TurnsScene />
          </section>

          {/* SCENE 05: ARCHITECTURE DEEP DIVE */}
          <section data-scene="s05-arch" className="scene" aria-label="Architecture Spine">
            <div className="arch">
              <div className="arch-top">
                <div>
                  <span className="s-label">WHAT RUNS WHERE</span>
                  <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.3vw, 56px)", marginTop: 6 }}>
                    The Machines and the Log
                  </h2>
                </div>
                <div className="arch-num">({archChapter}) / 04</div>
              </div>

              <div className="arch-grid">
                <div className="arch-spine"><div className="arch-spine-fill" /></div>
                <div style={{ display: "grid", gap: 14 }}>
                  <div className="tc-card">
                    <div className="s-label">01 · Gate Machine, with the Log</div>
                    <p className="s-body" style={{ marginTop: 6, fontSize: 14 }}>
                      A small Virtax machine, on another worker than yours if there is one. Clients connect to it, and every byte in and out is in its log.
                    </p>
                  </div>
                  <div className="tc-card">
                    <div className="s-label">02 · Your Machine</div>
                    <p className="s-body" style={{ marginTop: 6, fontSize: 14 }}>
                      Redis, Postgres or something of your own, not changed. It gets one client request at a time from the gate.
                    </p>
                  </div>
                </div>

                <div className="tc-card" style={{ display: "grid", gap: 12 }}>
                  <div className="s-label">Around Them</div>
                  <div className="tc-split-2" style={{ fontFamily: "var(--font-mono)", fontSize: 13 }}>
                    <div>
                      03 · Points:<br />
                      <strong style={{ color: "var(--tc-neon)" }}>in the pool all workers share</strong>
                    </div>
                    <div>
                      04 · Keeper:<br />
                      <strong style={{ color: "var(--tc-cyan)" }}>takes points, starts copies</strong>
                    </div>
                    <div>
                      Second machine (--standby):<br />
                      <strong style={{ color: "var(--tc-teal)" }}>on another worker, in step</strong>
                    </div>
                    <div>
                      Services it calls:<br />
                      <strong style={{ color: "var(--tc-neon)" }}>behind the gate (--service)</strong>
                    </div>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--text-3)" }}>
                    When the gate&apos;s process ends, the next one has the same connections. With <code>--mirror</code> that holds for its whole server, and with <code>--in-cluster</code> the keeper is there twice as well.
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* SCENES 06..09: EMBEDDED CONSOLES INSIDE GLASS WINDOWS */}
          <section data-scene="s06-failover" className="scene" aria-label="Failover Showcase">
            <div className="pg">
              <div className="pg-copy">
                <div className="s-label"><span className="pg-n">01</span> RECORDED RUNS</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>Redis, Postgres &amp; Node</h2>
                <ul className="pg-points">
                  <li>{LIVE_EVIDENCE.longStrict.recovered} losses in a row at a light load ({LIVE_EVIDENCE.longStrict.verdict.answers_per_second} answers a second), {LIVE_EVIDENCE.longStrict.verdict.breaks} connections broken</li>
                  <li>Postgres 17 under pgbench: {LIVE_EVIDENCE.pgStrict.rounds.length} losses, and an open transaction with a temporary table went on</li>
                  <li>Full load: {count(LIVE_EVIDENCE.fullStrict.verdict.acknowledged_writes)} writes told, {LIVE_EVIDENCE.fullStrict.verdict.doubled} doubled, longest wait {LIVE_EVIDENCE.fullStrict.verdict.longest_wait_s.toFixed(1)} s</li>
                </ul>
                <Link href="/failover" className="s-btn s-btn-primary">Open the Recorded Runs <ArrowRight size={14} /></Link>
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
                <div className="s-label"><span className="pg-n">02</span> EARLIER EXPERIMENT</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>Points of Different Moments</h2>
                <ul className="pg-points">
                  <li>An earlier, separate part. The gate and the keeper are not in it</li>
                  <li>Two machines that talk to each other, restored from different points (P0..A2) under <code>fresh</code>, <code>stable</code>, <code>guard</code> and <code>witness</code></li>
                  <li>These results are from a local run with simulated points, without Virtax</li>
                </ul>
                <Link href="/experiment" className="s-btn s-btn-primary">Open the Experiment <ArrowRight size={14} /></Link>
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
                    <div className="s-label">Recorded Local Run · {recordedMatrix.scenario} · {recordedMatrix.cells.length} Cells</div>
                    <div className="tc-kpis-4">
                      <div className="tc-card"><strong>PASS</strong><div className="mono" style={{ fontSize: 22, color: "var(--tc-neon)" }}>{matrixCounts.pass}</div></div>
                      <div className="tc-card"><strong>BLOCK</strong><div className="mono" style={{ fontSize: 22, color: "var(--tc-cyan)" }}>{matrixCounts.block}</div></div>
                      <div className="tc-card"><strong>DUP</strong><div className="mono" style={{ fontSize: 22, color: "var(--crit)" }}>{matrixCounts.dup}</div></div>
                      <div className="tc-card"><strong>MISSING</strong><div className="mono" style={{ fontSize: 22, color: "var(--warn)" }}>{matrixCounts.missing}</div></div>
                    </div>
                    <div className="tc-card tc-split-2">
                      <div>
                        <span className="tc-badge tc-badge-DUP">P2 · stable → DUP</span>
                        <p className="s-body" style={{ fontSize: 13, marginTop: 6 }}>The sender asks again, and the receiver books a second time: 2 rows (<code>receipt=1, 2</code>).</p>
                      </div>
                      <div>
                        <span className="tc-badge tc-badge-PASS">P2 · guard → PASS</span>
                        <p className="s-body" style={{ fontSize: 13, marginTop: 6 }}>The receiver looks first whether it has done this already: 1 row (<code>receipt=1</code>).</p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section data-scene="s08-live" className="scene" aria-label="Recorded Run Showcase">
            <div className="pg">
              <div className="pg-copy">
                <div className="s-label"><span className="pg-n">03</span> RECORDED RUN, REPLAYED</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>Read a Run on Virtax</h2>
                <ul className="pg-points">
                  <li>What client, operator and keeper printed, from <code>evidence/live/tour.json</code></li>
                  <li>A counter in Redis, a request that kills Redis, an open Postgres transaction, and a rewind</li>
                  <li>Some client lines are left out, and the lines come at an even pace. The times beside them are the recorded ones</li>
                </ul>
                <Link href="/live" className="s-btn s-btn-primary">Open the Recorded Run <ArrowRight size={14} /></Link>
              </div>
              <div className="pg-window">
                <div className="pg-bar">
                  <i className="pg-dot" style={{ background: "#ff5f57" }} />
                  <i className="pg-dot" style={{ background: "#febc2e" }} />
                  <i className="pg-dot" style={{ background: "#39ff88" }} />
                  <span className="pg-url">twincut.local/live</span>
                </div>
                <div className="pg-inner"><LiveReplayView compact seen={SCENES[scene] === "s08-live"} /></div>
              </div>
            </div>
          </section>

          <section data-scene="s09-faults" className="scene" aria-label="Fault Lab Showcase">
            <div className="pg">
              <div className="pg-copy">
                <div className="s-label"><span className="pg-n">04</span> FAULTS, REWIND &amp; WORKERS</div>
                <h2 className="s-display" style={{ fontSize: "clamp(30px, 3.2vw, 52px)" }}>When TwinCut Itself Fails</h2>
                <ul className="pg-points">
                  <li>{LIVE_EVIDENCE.faults.results.length} tests that kill the copy, the keeper or the gate. In {LIVE_EVIDENCE.faults.results.filter((r) => r.clients === "connect again").length} of them clients have to connect again</li>
                  <li><code>twincut rewind</code> brought {count(LIVE_EVIDENCE.rewind.verdict.keys_after_rewind)} flushed keys back in {LIVE_EVIDENCE.rewind.verdict.took_ms} ms. It breaks the connections</li>
                  <li>A worker killed or cut off {LIVE_EVIDENCE.workers.asked_for} times: the machine came back on another one. The {LIVE_EVIDENCE.workers.workers} workers were containers on one server</li>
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
          <section data-scene="s10-demo" className="scene" aria-label="Simulation">
            <div className="demo-wrap">
              <div className="s-copy-panel" style={{ display: "grid", gap: 16 }}>
                <span className="s-label">SIMULATION</span>
                <h2 className="s-display" style={{ fontSize: "clamp(32px, 3.3vw, 54px)" }}>See It Come Back</h2>
                <p className="s-body">
                  An animation with figures from recorded runs. Nothing is killed here. Pick a loss: the clients&apos; connections
                  (cyan) stay open and wait while the copy catches up, and then the gate joins the two.
                </p>
                <Link href="/demo" className="s-btn s-btn-primary">
                  Open the Simulation <ArrowRight size={14} />
                </Link>
              </div>
              <TwinCutOscilloscope compact seen={SCENES[scene] === "s10-demo"} />
            </div>
          </section>

          {/* SCENE 11: QUICKSTART */}
          <section data-scene="s11-start" className="scene" aria-label="Quickstart CLI">
            <div className="start-grid">
              <div className="s-copy-panel" style={{ display: "grid", gap: 18 }}>
                <span className="s-label">TRY IT ON A VIRTAX CLUSTER</span>
                <h2 className="s-display" style={{ fontSize: "clamp(32px, 3.4vw, 58px)" }}>Run It Yourself</h2>
                <p className="s-body">
                  <code>VIRTAX_API</code> and <code>VIRTAX_API_KEY</code> say which cluster. The first command prints an address, and clients
                  connect there. <code>--every</code> is the time between two points in seconds, 30 if you do not say.
                </p>
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  <Link href="/failover" className="s-btn s-btn-primary">See the Recorded Runs <ArrowRight size={14} /></Link>
                  <Link href="/experiment" className="s-btn">Earlier Experiment</Link>
                </div>
              </div>

              <div style={{ display: "grid", gap: 16 }}>
                <div className="s-glass" style={{ padding: 22, display: "grid", gap: 12 }}>
                  <div className="s-label" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Terminal size={14} /> 01 · KEEP A MACHINE
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", background: "rgba(2,8,10,0.65)", padding: "10px 14px", borderRadius: 10, border: "1px solid var(--s-glass-line)" }}>
                    <code style={{ border: 0, background: "transparent", padding: 0 }}>
                      pnpm twincut keep redis --port 6379 --every 4
                    </code>
                    <CopyButton text="pnpm twincut keep redis --port 6379 --every 4" />
                  </div>
                </div>

                <div className="s-glass" style={{ padding: 22, display: "grid", gap: 12 }}>
                  <div className="s-label" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Terminal size={14} /> 02 · WITH A SECOND MACHINE BESIDE IT
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", background: "rgba(2,8,10,0.65)", padding: "10px 14px", borderRadius: 10, border: "1px solid var(--s-glass-line)" }}>
                    <code style={{ border: 0, background: "transparent", padding: 0 }}>
                      pnpm twincut keep redis --port 6379 --standby
                    </code>
                    <CopyButton text="pnpm twincut keep redis --port 6379 --standby" />
                  </div>
                </div>

                <div className="s-glass" style={{ padding: 22, display: "grid", gap: 12 }}>
                  <div className="s-label" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <Terminal size={14} /> 03 · GO BACK TO RIGHT BEFORE A REQUEST (BREAKS CONNECTIONS)
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center", background: "rgba(2,8,10,0.65)", padding: "10px 14px", borderRadius: 10, border: "1px solid var(--s-glass-line)" }}>
                    <code style={{ border: 0, background: "transparent", padding: 0 }}>
                      pnpm twincut rewind redis --before FLUSHALL
                    </code>
                    <CopyButton text="pnpm twincut rewind redis --before FLUSHALL" />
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
                    docs/how-it-works.md in the repository explains each step. The figures on this page come from the files in evidence/live.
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
                    <span className="e1">One machine · Lost · Clients wait</span>
                    <span className="e2">One machine · Lost · Clients wait</span>
                    <span className="e3">One machine · Lost · Clients wait</span>
                  </div>
                  <div style={{ marginTop: 8, fontSize: 12.5, color: "var(--s-ink-3)" }}>
                    TwinCut · Apache-2.0 · Gate in Rust, keeper in TypeScript
                  </div>
                </div>

                <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                  <Link href="/failover" className="s-btn s-btn-primary">
                    See the Recorded Runs <ArrowRight size={14} />
                  </Link>
                  <a href={FILM} target="_blank" rel="noreferrer" className="s-btn">The Film</a>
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
