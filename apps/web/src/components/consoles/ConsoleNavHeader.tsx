"use client";

import React, { useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { TwinCutMark } from "../fx/TwinCutMark";

const LINKS = [
  { href: "/failover", label: "Failover" },
  { href: "/experiment", label: "Earlier Experiment" },
  { href: "/live", label: "Recorded Run" },
  { href: "/faults", label: "Fault Lab" },
  { href: "/demo", label: "Simulation" },
];

export function ConsoleNavHeader() {
  const pathname = usePathname();
  const nav = useRef<HTMLElement | null>(null);

  // Where not all of them fit, the one that is open is in view.
  useEffect(() => {
    const row = nav.current;
    const open = row?.querySelector<HTMLElement>('[aria-current="page"]');
    if (row && open) row.scrollLeft = open.offsetLeft - row.offsetLeft - (row.clientWidth - open.offsetWidth) / 2;
  }, [pathname]);

  return (
    <header
      style={{
        position: "sticky",
        top: 0,
        zIndex: 30,
        backdropFilter: "blur(16px)",
        background: "rgba(2, 8, 10, 0.82)",
        borderBottom: "1px solid rgba(88, 255, 214, 0.14)",
      }}
    >
      <div
        className="tc-nav"
        style={{
          maxWidth: 1320,
          margin: "0 auto",
          padding: "12px 20px",
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <Link
          href="/"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 10,
            color: "var(--text)",
            textDecoration: "none",
            fontFamily: "var(--font-display)",
            fontSize: 18,
          }}
        >
          <TwinCutMark size={26} />
          <span>TwinCut</span>
        </Link>

        <nav ref={nav} className="segmented" aria-label="Console Views">
          {LINKS.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              aria-current={pathname === l.href ? "page" : undefined}
              style={{
                display: "inline-flex",
                alignItems: "center",
                flexShrink: 0,
                whiteSpace: "nowrap",
                height: 34,
                padding: "0 14px",
                borderRadius: 999,
                textDecoration: "none",
                fontSize: 13.5,
                fontWeight: pathname === l.href ? 600 : 500,
                color: pathname === l.href ? "var(--accent-ink)" : "var(--text-2)",
                background: pathname === l.href ? "var(--accent-grad)" : "transparent",
              }}
            >
              {l.label}
            </Link>
          ))}
        </nav>

        <Link href="/" className="btn btn-sm">
          <ArrowLeft size={14} />
          Story Overview
        </Link>
      </div>
    </header>
  );
}
