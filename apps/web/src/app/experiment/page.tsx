import React from "react";
import { DashboardClient } from "../../components/DashboardClient";
import "../globals.css";

export const dynamic = "force-dynamic";
export const metadata = { title: "TwinCut: the experiment it began with" };

export default async function ExperimentPage({ searchParams }: { searchParams: Promise<{ trial?: string }> }) {
  const { trial } = await searchParams;
  const mode = process.env.TWINCUT_MODE === "live" ? "live" : "local";
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
      <p className="tc-about">
        <a href="/">TwinCut</a>
        <span>
          Before there was a gate, this asked what goes wrong when two machines are restored from points that do not match.
          {mode === "local" && " What you see here was recorded against a stand-in for Virtax, on one computer."}
        </span>
      </p>
      <DashboardClient initialCellKey={trial} initialMode={mode} />
    </div>
  );
}
