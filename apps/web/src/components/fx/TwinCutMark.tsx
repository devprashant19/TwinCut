"use client";

import React from "react";

interface MarkProps {
  size?: number;
  spinDeg?: number;
  pulse?: boolean;
  className?: string;
}

/**
 * Geometric TwinCut emblem: two interlocking blue-green orbital U-arcs bisected by a photonic
 * cut seam and diamond splice vertex representing TCP_REPAIR across Virtax VM cuts.
 */
export function TwinCutMark({ size = 28, spinDeg = 0, pulse = false, className = "" }: MarkProps) {
  const id = React.useId().replace(/:/g, "");
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      className={`tc-mark ${pulse ? "is-pulsing" : ""} ${className}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`tca-${id}`} x1="8" y1="12" x2="56" y2="52" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1CE8FF" />
          <stop offset="55%" stopColor="#00F5B8" />
          <stop offset="100%" stopColor="#39FF88" />
        </linearGradient>
        <linearGradient id={`tcb-${id}`} x1="56" y1="12" x2="8" y2="52" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#39FF88" />
          <stop offset="50%" stopColor="#00F5B8" />
          <stop offset="100%" stopColor="#00B8FF" />
        </linearGradient>
        <linearGradient id={`tcs-${id}`} x1="32" y1="3" x2="32" y2="61" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1CE8FF" stopOpacity="0" />
          <stop offset="28%" stopColor="#A8FFD0" stopOpacity="0.96" />
          <stop offset="50%" stopColor="#FFFFFF" stopOpacity="1" />
          <stop offset="72%" stopColor="#39FF88" stopOpacity="0.96" />
          <stop offset="100%" stopColor="#39FF88" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g style={{ transform: `rotate(${spinDeg}deg)`, transformOrigin: "32px 32px" }}>
        <ellipse
          cx="32"
          cy="32"
          rx="22"
          ry="11"
          transform="rotate(-40 32 32)"
          stroke={`url(#tca-${id})`}
          strokeWidth="4.2"
          strokeLinecap="round"
        />
        <ellipse
          cx="32"
          cy="32"
          rx="22"
          ry="11"
          transform="rotate(40 32 32)"
          stroke={`url(#tcb-${id})`}
          strokeWidth="4.2"
          strokeLinecap="round"
        />
      </g>
      <line x1="32" y1="4" x2="32" y2="60" stroke={`url(#tcs-${id})`} strokeWidth="2.1" strokeLinecap="round" />
      <path
        d="M32 23.5 L34.4 29.6 L40.5 32 L34.4 34.4 L32 40.5 L29.6 34.4 L23.5 32 L29.6 29.6 Z"
        fill="#D6FFF2"
      />
    </svg>
  );
}
