import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DashboardClient } from "../../apps/web/src/components/DashboardClient.js";
import { createFixtureRun } from "../../apps/web/src/lib/fixtures.js";

describe("Phase 12 operator dashboard rendering, accessibility & fixture parity", () => {
  it("renders status bar, replay banner, 5-point timeline, 6x4 matrix, P2 side-by-side, and deep-linked cell", () => {
    const html = renderToStaticMarkup(React.createElement(DashboardClient, { initialCellKey: "A0:guard" }));

    expect(html).toContain("TwinCut Operator Console");
    expect(html).toContain("LOCAL");
    expect(html).toContain("LOCAL DATASET REPLAY BANNER");
    expect(html).toContain("Five-Point Source Timeline");
    expect(html).toContain("Six by Four Recovery Policy Matrix");
    expect(html).toContain("Side-by-Side: P2 Stable vs P2 Guard");
    expect(html).toContain("Trial Evidence: A0 · guard");
    expect(html).toContain("DUP · UNSAFE");
    expect(html).toContain("MISSING · UNSAFE");
    expect(html).toContain("BLOCK · Refused");
    expect(html).toContain("PASS · Safe");
    // Accessible labels for keyboard cells
    expect(html).toContain("Inspect P2 under stable: DUP · UNSAFE");
    expect(html).toContain("Inspect P2 under guard: PASS · Safe");
  });

  it("reconciles visible matrix counts with downloadable fixture summary for booking-v1 and retail-v1", () => {
    for (const scenario of ["booking-v1", "retail-v1"] as const) {
      const run = createFixtureRun(scenario);
      expect(run.cells).toHaveLength(24);
      const pass = run.cells.filter((c) => c.observed === "PASS").length;
      const dup = run.cells.filter((c) => c.observed === "DUP").length;
      const missing = run.cells.filter((c) => c.observed === "MISSING").length;
      const block = run.cells.filter((c) => c.observed === "BLOCK").length;
      expect({ pass, dup, missing, block }).toEqual({ pass: 16, dup: 3, missing: 2, block: 3 });
      // Matched DUP is still unsafe!
      for (const c of run.cells.filter((x) => x.observed === "DUP" || x.observed === "MISSING")) {
        expect(c.unsafe).toBe(true);
      }
    }
  });

  it("renders live infrastructure mode banner when initialMode='live'", () => {
    const html = renderToStaticMarkup(
      React.createElement(DashboardClient, { initialCellKey: "P2:stable", initialMode: "live" }),
    );
    expect(html).toContain("LIVE INFRASTRUCTURE MODE");
    expect(html).toContain("LIVE");
  });
});
