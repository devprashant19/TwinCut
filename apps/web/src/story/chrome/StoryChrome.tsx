"use client";

import React, { useImperativeHandle, useRef, useState, type Ref } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { TwinCutMark } from "../../components/fx/TwinCutMark";
import { at } from "../scroll";

export interface StoryNavTarget {
  id: string;
  label: string;
  at: number; // scroll progress [0..1]
  /** What it is called on the page. */
  scene: string;
}

export const STORY_NAV_TARGETS: StoryNavTarget[] = [
  { id: "overview", label: "Overview", at: 0, scene: "s01-hero" },
  { id: "failover", label: "Failover", at: at(87), scene: "s06-failover" },
  { id: "experiment", label: "Experiment", at: at(97), scene: "s07-matrix" },
  { id: "live", label: "Recorded Run", at: at(107), scene: "s08-live" },
  { id: "faults", label: "Fault Lab", at: at(116), scene: "s09-faults" },
  { id: "demo", label: "Simulation", at: at(125), scene: "s10-demo" },
];

export interface StoryChromeHandle {
  /** Shows how far down the page is, without drawing anything else anew. */
  show(progress: number): void;
}

export function StoryChrome({ ref, onJump }: { ref?: Ref<StoryChromeHandle>; onJump: (ratio: number, scene?: string) => void }) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const pctRef = useRef<HTMLSpanElement | null>(null);
  const brandRef = useRef<HTMLAnchorElement | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);

  useImperativeHandle(ref, () => ({
    show(progress) {
      if (barRef.current) barRef.current.style.transform = `scaleX(${Math.max(0.01, progress)})`;
      const pct = `${String(Math.min(100, Math.max(0, Math.round(progress * 100)))).padStart(2, "0")}%`;
      if (pctRef.current && pctRef.current.textContent !== pct) pctRef.current.textContent = pct;
      const mark = brandRef.current?.querySelector("g");
      if (mark) mark.style.transform = `rotate(${progress * 180}deg)`;
      setActiveIdx(STORY_NAV_TARGETS.reduce((best, t, idx) => (progress + 0.03 >= t.at ? idx : best), 0));
    },
  }), []);

  return (
    <>
      <div ref={barRef} className="s-header-bar" style={{ transform: "scaleX(0.01)" }} />
      <header className="s-header">
        <a
          ref={brandRef}
          href="#top"
          className="s-brand"
          onClick={(e) => {
            e.preventDefault();
            onJump(0);
          }}
        >
          <TwinCutMark size={28} />
          <span>TwinCut</span>
        </a>

        <nav className="s-nav" aria-label="Showcase sections">
          {STORY_NAV_TARGETS.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={idx === activeIdx ? "is-on" : ""}
              onClick={() => onJump(item.at, item.scene)}
            >
              {item.label}
            </button>
          ))}
          <span ref={pctRef} className="s-nav-pct" aria-label="Scroll progress">
            00%
          </span>
        </nav>

        <Link href="/failover" className="s-btn s-btn-primary">
          See the runs
          <ArrowRight size={15} />
        </Link>
      </header>
    </>
  );
}
