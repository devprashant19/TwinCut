"use client";

import React, { useState } from "react";
import type { Loss } from "./facts";

const HEIGHT = 200;
const TOP_S = 5;

export function Losses({ losses }: { losses: Loss[] }) {
  const [on, setOn] = useState<number | null>(null);
  const width = 1000 / losses.length;
  const one = on === null ? null : losses[on]!;
  return (
    <div className="losses">
      <p className="losses-say" aria-live="off">
        {one ? (
          <>
            Loss {on! + 1}: <b>{one.how}</b>, back after <b>{(one.backMs / 1000).toFixed(1)} s</b>
          </>
        ) : (
          "Each bar is one loss: how long from the kill until the clients had their machine back."
        )}
      </p>
      <div className="losses-plot">
        <div className="losses-axis" aria-hidden="true">
          {[4, 2, 0].map((s) => (
            <span key={s} style={{ bottom: `${(s / TOP_S) * 100}%` }}>{s} s</span>
          ))}
        </div>
        <svg
          viewBox={`0 0 1000 ${HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${losses.length} losses in a row, with the seconds each took`}
          onPointerMove={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            setOn(Math.max(0, Math.min(losses.length - 1, Math.floor(((e.clientX - box.left) / box.width) * losses.length))));
          }}
          onPointerLeave={() => setOn(null)}
        >
          {[2, 4].map((s) => (
            <line key={s} x1="0" x2="1000" y1={HEIGHT - (s / TOP_S) * HEIGHT} y2={HEIGHT - (s / TOP_S) * HEIGHT} />
          ))}
          {losses.map((l, i) => {
            const h = (l.backMs / 1000 / TOP_S) * HEIGHT;
            return <rect key={i} x={i * width} y={HEIGHT - h} width={width * 0.62} height={h} className={i === on ? "on" : ""} />;
          })}
        </svg>
      </div>
      <p className="losses-ends" aria-hidden="true">
        <span>first</span>
        <span>{losses.length}th</span>
      </p>
    </div>
  );
}
