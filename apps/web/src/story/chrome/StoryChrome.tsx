"use client";

import React from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { TwinCutMark } from "../../components/fx/TwinCutMark";

export interface StoryNavTarget {
  id: string;
  label: string;
  at: number; // scroll progress [0..1]
}

export const STORY_NAV_TARGETS: StoryNavTarget[] = [
  { id: "overview", label: "Overview", at: 0.0 },
  { id: "failover", label: "Failover", at: 0.47 },
  { id: "experiment", label: "Experiment", at: 0.57 },
  { id: "live", label: "Live Replay", at: 0.67 },
  { id: "faults", label: "Fault Lab", at: 0.76 },
  { id: "demo", label: "Live Demo", at: 0.85 },
];

export function StoryChrome({
  progress,
  onJump,
}: {
  progress: number;
  onJump: (ratio: number) => void;
}) {
  const pct = Math.min(100, Math.max(0, Math.round(progress * 100)));
  const activeIdx = STORY_NAV_TARGETS.reduce(
    (best, t, idx) => (progress + 0.03 >= t.at ? idx : best),
    0,
  );

  return (
    <>
      <div className="s-header-bar" style={{ transform: `scaleX(${Math.max(0.01, progress)})` }} />
      <header className="s-header">
        <a
          href="#top"
          className="s-brand"
          onClick={(e) => {
            e.preventDefault();
            onJump(0);
          }}
        >
          <TwinCutMark size={28} spinDeg={progress * 180} />
          <span>TwinCut</span>
        </a>

        <nav className="s-nav" aria-label="Showcase sections">
          {STORY_NAV_TARGETS.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              className={idx === activeIdx ? "is-on" : ""}
              onClick={() => onJump(item.at)}
            >
              {item.label}
            </button>
          ))}
          <span className="s-nav-pct" aria-label="Scroll progress">
            {String(pct).padStart(2, "0")}%
          </span>
        </nav>

        <Link href="/experiment" className="s-btn s-btn-primary">
          Open the console
          <ArrowRight size={15} />
        </Link>
      </header>
    </>
  );
}
