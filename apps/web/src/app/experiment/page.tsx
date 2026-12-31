import React from "react";
import { ConsoleNavHeader } from "../../components/consoles/ConsoleNavHeader";
import { DashboardClient } from "../../components/DashboardClient";

export const dynamic = "force-dynamic";

export default async function ExperimentPage({
  searchParams,
}: {
  searchParams: Promise<{ trial?: string }>;
}) {
  const sp = await searchParams;
  const mode = process.env.TWINCUT_MODE === "live" ? "live" : "local";
  return (
    <div style={{ minHeight: "100vh", background: "var(--bg)" }}>
      <ConsoleNavHeader />
      <DashboardClient initialCellKey={sp.trial} initialMode={mode} />
    </div>
  );
}
