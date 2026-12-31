"use client";

import React, { useEffect, useRef, useState } from "react";

const STEPS = [
  {
    name: "Everything is written down",
    text: "Clients connect to a gate that stands in front of the machine. The gate writes down every byte that goes in and out, in one order, and only then passes it on.",
  },
  {
    name: "A point is taken now and then",
    text: "Virtax saves the machine while it runs: its memory, its disk and its open connections, all of one moment. If you do not say otherwise, that is every 30 seconds.",
  },
  {
    name: "The machine dies",
    text: "Its memory is gone. The clients are connected to the gate, though, and the gate is still there. They wait.",
  },
  {
    name: "A copy says how far it is",
    text: "A copy starts from the last point. The gate asks its kernel, over plain TCP, how much it had received and sent on each connection. Now it knows what the copy has missed.",
  },
  {
    name: "It hears the rest, and has to answer the same",
    text: "The gate feeds it the missing requests one by one, and compares each byte of its answers with the ones that clients were given. If one byte differs, it stops, and no client hears from that copy.",
  },
  {
    name: "It takes over",
    text: "The copy is where the machine was when it died. The gate joins it to the connections that the clients never lost.",
  },
];

const BLOCKS = 16;
const POINT = 9;
const blockX = (i: number) => 34 + i * 36;

function Drawing({ step }: { step: number }) {
  const wires = [107, 177, 247];
  return (
    <svg className={`drawing s${step}`} viewBox="0 0 640 500" role="img" aria-label={`Drawing: ${STEPS[step]!.name}`}>
      <text x="52" y="66" className="name">clients</text>
      <text x="263" y="46" className="name ask">gate</text>
      <text x="510" y="66" className="name of-machine">{step < 3 ? "machine" : "copy"}</text>

      {wires.map((y, i) => (
        <g key={y}>
          <path id={`far${i}`} d={`M84 ${y} C160 ${y} 180 ${140 + i * 37} 248 ${140 + i * 37}`} className="wire far" />
          <path id={`near${i}`} d={`M278 ${140 + i * 37} C340 ${140 + i * 37} 360 ${y} 426 ${y}`} className="wire near" />
          <rect x="24" y={y - 20} width="60" height="40" rx="9" className="client" />
          <circle cx="54" cy={y} r="4" className="client-dot" />
          <g className="flow">
            <rect x="-6" y="-6" width="12" height="12" rx="3" className="in">
              <animateMotion dur="2.4s" begin={`${i * 0.8}s`} repeatCount="indefinite" keyPoints="0;1" keyTimes="0;1" calcMode="linear">
                <mpath href={`#far${i}`} />
              </animateMotion>
            </rect>
            <rect x="-6" y="-6" width="12" height="12" rx="3" className="out">
              <animateMotion dur="2.4s" begin={`${i * 0.8 + 1.2}s`} repeatCount="indefinite" keyPoints="1;0" keyTimes="0;1" calcMode="linear">
                <mpath href={`#near${i}`} />
              </animateMotion>
            </rect>
          </g>
        </g>
      ))}

      <rect x="250" y="62" width="26" height="236" rx="7" className="gate" />

      <g className="machine">
        <rect x="428" y="84" width="166" height="188" rx="16" className="case" />
        {Array.from({ length: 12 }, (_, i) => (
          <rect key={i} x={456 + (i % 3) * 40} y={106 + Math.floor(i / 3) * 38} width="28" height="26" rx="5" className={`cell c${i}`} />
        ))}
      </g>

      <g className="question">
        <rect x="296" y="300" width="312" height="42" rx="10" />
        <text x="452" y="326">“I have 9 of these.”</text>
      </g>

      <path d="M263 298 V368" className="wire down" />
      <text x="34" y="462" className="legend"><tspan className="ask">■</tspan> asked   <tspan className="answer">■</tspan> answered</text>
      <text x="606" y="462" className="legend end">the log, in one order</text>
      {Array.from({ length: BLOCKS }, (_, i) => (
        <g key={i} className={`block b${i} ${i % 2 ? "out" : "in"} ${i >= POINT ? "late" : ""} ${i >= 5 && i < POINT ? "mid" : ""}`}>
          <rect x={blockX(i)} y="380" width="30" height="30" rx="6" style={{ transitionDelay: `${(i % 8) * 60}ms` }} />
          {i >= POINT && <path d={`M${blockX(i) + 9} 395 l5 5 l8 -10`} className="same" style={{ transitionDelay: `${(i - POINT) * 160}ms` }} />}
        </g>
      ))}
      <g className="flag">
        <path d={`M${blockX(POINT) - 3} 346 V420`} />
        <text x={blockX(POINT) - 10} y="360">point</text>
      </g>
      <path className="cursor" d="M0 424 l7 11 h-14 z" />
    </svg>
  );
}

/** The drawing stays, and the steps go by at the pace of the reader's own scrolling. */
export function How() {
  const [step, setStep] = useState(0);
  const items = useRef<(HTMLLIElement | null)[]>([]);

  useEffect(() => {
    // On a narrow screen the drawing covers the upper half, so a step counts from further down.
    const line = window.matchMedia("(max-width: 900px)").matches ? 78 : 50;
    const seen = new IntersectionObserver(
      (entries) => {
        for (const e of entries) if (e.isIntersecting) setStep(Number((e.target as HTMLElement).dataset.step));
      },
      { rootMargin: `-${line}% 0px -${100 - line}% 0px` },
    );
    items.current.forEach((li) => li && seen.observe(li));
    return () => seen.disconnect();
  }, []);

  return (
    <div className="how">
      <div className="how-drawing">
        <Drawing step={step} />
      </div>
      <ol className="how-steps">
        {STEPS.map((s, i) => (
          <li
            key={s.name}
            data-step={i}
            className={i === step ? "now" : ""}
            ref={(li) => {
              items.current[i] = li;
            }}
          >
            <h3>
              <span>{i + 1}</span>
              {s.name}
            </h3>
            <p>{s.text}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
