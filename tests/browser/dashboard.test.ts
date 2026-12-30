import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DashboardClient } from "../../apps/web/src/components/DashboardClient.js";
import {
  buildLiveRun,
  getRecordedRun,
  type ApiObservation,
  type ApiRun,
  type ApiTrial,
} from "../../apps/web/src/lib/evidence.js";

const RUN: ApiRun = {
  id: "run-1",
  mode: "live",
  scenario: "booking-v1",
  status: "RUNNING",
  cleanup_debt: 0,
  updated_at: "2026-12-30T10:00:00.000Z",
};

function trial(overrides: Partial<ApiTrial> = {}): ApiTrial {
  return {
    id: "tr-1",
    pair: "P2",
    policy: "guard",
    line_alias: "booking",
    expected: "PASS",
    observed: "PASS",
    matched: true,
    unsafe: false,
    cleanup_status: "CLEAN",
    timings_json: { actionMs: 2, cleanupMs: 3 },
    explanation: "Recorded explanation",
    ...overrides,
  };
}

function live(trials: ApiTrial[], observations: Record<string, ApiObservation[]> = {}, run: ApiRun | null = RUN) {
  return buildLiveRun({ run, trials, points: [], observations, lineAlias: "L-0001" });
}

function cellOf(run: ReturnType<typeof buildLiveRun>, pair: string, policy: string) {
  return run.cells.find((c) => c.pair === pair && c.policy === policy)!;
}

describe("Phase 12 operator dashboard rendering, accessibility & evidence sources", () => {
  it("renders the recorded run banner, 5-point timeline, 6x4 matrix, P2 side-by-side, and deep-linked cell", () => {
    const html = renderToStaticMarkup(React.createElement(DashboardClient, { initialCellKey: "A0:guard" }));
    const run = getRecordedRun("booking-v1");

    expect(html).toContain("TwinCut Operator Console");
    expect(html).toContain("Mode: <strong>LOCAL</strong>");
    expect(html).toContain("Recorded from local guest runs");
    expect(html).toContain(run.runId);
    expect(html).toContain(run.updatedAtUtc);
    expect(html).toContain("Five-Point Source Timeline");
    for (const pt of run.timeline) expect(html).toContain(pt.pointId);
    expect(html).toContain("Six by Four Recovery Policy Matrix");
    expect(html).toContain("Side-by-Side: P2 Stable vs P2 Guard");
    expect(html).toContain("Trial Evidence: A0 · guard");
    expect(html).toContain("MISSING · UNSAFE");
    expect(html).toContain("BLOCK · Refused");
    // Accessible labels for keyboard cells
    expect(html).toContain("Inspect P2 under stable: DUP · UNSAFE");
    expect(html).toContain("Inspect P2 under guard: PASS · Safe");
    expect(html).not.toContain("tc-badge-NOT_RUN");
  });

  it("holds 24 recorded cells for booking-v1 and every retail line with the recorded outcome counts", () => {
    const runs = [
      getRecordedRun("booking-v1"),
      ...["L-0001", "L-0002", "L-0003", "L-0004", "L-0005"].map((a) => getRecordedRun("retail-v1", a)),
    ];
    expect(new Set(runs.map((r) => r.runId)).size).toBe(6);
    for (const run of runs) {
      expect(run.mode).toBe("local");
      expect(run.cells).toHaveLength(24);
      const count = (outcome: string) => run.cells.filter((c) => c.observed === outcome).length;
      expect({
        pass: count("PASS"),
        dup: count("DUP"),
        missing: count("MISSING"),
        block: count("BLOCK"),
      }).toEqual({ pass: 16, dup: 3, missing: 2, block: 3 });
      // A matched DUP or MISSING is still unsafe
      for (const c of run.cells) {
        expect(c.unsafe).toBe(c.observed === "DUP" || c.observed === "MISSING");
      }
    }
  });

  it("shows 24 NOT_RUN cells and no outcomes in live mode when no run is loaded", () => {
    const html = renderToStaticMarkup(
      React.createElement(DashboardClient, { initialCellKey: "P2:stable", initialMode: "live" }),
    );
    expect(html).toContain("LIVE MODE");
    expect(html).toContain("No live run is loaded");
    expect(html).not.toContain("Recorded from local guest runs");
    expect(html.match(/aria-label="Inspect P?A?\d under \w+: NOT_RUN"/g)).toHaveLength(24);
    expect(html).toContain("NOT_RUN: <strong>24</strong>");
    for (const outcome of ["PASS", "DUP", "MISSING", "BLOCK"]) {
      expect(html).not.toContain(`tc-badge-${outcome}`);
      expect(html).toContain(`${outcome}: <strong>0</strong>`);
    }
    expect(html).not.toContain(getRecordedRun("booking-v1").timeline[0]!.pointId);
  });

  it("leaves live cells as NOT_RUN until their trial is classified", () => {
    const run = live([trial(), trial({ id: "tr-2", policy: "stable", expected: "DUP", observed: null })]);
    expect(cellOf(run, "P2", "guard").observed).toBe("PASS");
    expect(cellOf(run, "P2", "stable")).toMatchObject({ observed: "NOT_RUN", expected: null, matched: false });
    expect(run.cells.filter((c) => c.observed === "NOT_RUN")).toHaveLength(23);
    expect(live([], {}, null).cells.every((c) => c.observed === "NOT_RUN")).toBe(true);
  });

  it("marks a live cell unsafe unless the trial says unsafe is false", () => {
    expect(cellOf(live([trial({ unsafe: false })]), "P2", "guard").unsafe).toBe(false);
    expect(cellOf(live([trial({ unsafe: true })]), "P2", "guard").unsafe).toBe(true);
    expect(cellOf(live([trial({ unsafe: null })]), "P2", "guard").unsafe).toBe(true);
  });

  it("shows live rows and receipts only from loaded, complete observations", () => {
    expect(cellOf(live([trial()]), "P2", "guard")).toMatchObject({
      beforeRows: null,
      afterRows: null,
      markerMatches: null,
      durationMs: 5,
    });
    const rows = [{ receipt: 7, intent: "O17", payload: "B7" }];
    const obs = (
      actor: ApiObservation["actor"],
      stage: ApiObservation["stage"],
      extra: Partial<ApiObservation> = {},
    ): ApiObservation => ({
      actor,
      stage,
      rows_json: [],
      confirmation: null,
      completeness: true,
      marker_matches: true,
      ...extra,
    });
    const observed = [
      obs("sender", "before"),
      obs("sender", "after", { confirmation: 7 }),
      obs("receiver", "before", { completeness: false }),
      obs("receiver", "after", { rows_json: rows }),
    ];
    expect(cellOf(live([trial()], { "tr-1": observed }), "P2", "guard")).toMatchObject({
      beforeRows: null,
      afterRows: rows,
      ackBefore: null,
      ackAfter: 7,
      markerMatches: true,
    });
  });

  it("shows the retail line that the live run really used", () => {
    const run = buildLiveRun({
      run: { ...RUN, scenario: "retail-v1" },
      trials: [trial({ line_alias: "L-0003" })],
      points: [
        { line_alias: "L-0003", symbol: "R0", external_id: "pt-r0", readiness_ms: 4, captured_sequence: 1, simulated: false },
        { line_alias: "L-0003", symbol: "P", external_id: "pt-p", readiness_ms: 3, captured_sequence: 2, simulated: false },
      ],
      observations: {},
      lineAlias: "L-0001",
    });
    expect(run.lineAlias).toBe("L-0003");
    expect(run.timeline.map((p) => p.pointId)).toEqual(["pt-p", "pt-r0"]);
  });
});
