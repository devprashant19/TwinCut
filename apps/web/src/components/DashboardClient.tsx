"use client";

import React, { useMemo, useState } from "react";
import type { PairSymbol, PolicyName, Role, ScenarioId } from "@twincut/contracts";
import { createFixtureRun, type DashboardCell } from "../lib/fixtures";

const PAIRS: PairSymbol[] = ["P0", "P1", "P2", "A0", "A1", "A2"];
const POLICIES: PolicyName[] = ["fresh", "stable", "guard", "witness"];
const RETAIL_ALIASES = ["L-0001", "L-0002", "L-0003", "L-0004", "L-0005"];

function outcomeLabel(cell: DashboardCell): string {
  if (cell.observed === "PASS") return "PASS · Safe";
  if (cell.observed === "DUP") return "DUP · UNSAFE";
  if (cell.observed === "MISSING") return "MISSING · UNSAFE";
  if (cell.observed === "BLOCK") return "BLOCK · Refused";
  return cell.observed;
}

export function DashboardClient({ initialCellKey }: { initialCellKey?: string }) {
  const [role, setRole] = useState<Role>("operator");
  const [scenario, setScenario] = useState<ScenarioId>("booking-v1");
  const [lineAlias, setLineAlias] = useState<string>("L-0001");
  const [connStatus, setConnStatus] = useState<"SSE_LIVE" | "POLLING_FALLBACK" | "DISCONNECTED">(
    "POLLING_FALLBACK",
  );
  const [selectedPairs, setSelectedPairs] = useState<PairSymbol[]>(PAIRS);
  const [selectedPolicies, setSelectedPolicies] = useState<PolicyName[]>(POLICIES);
  const [cancelled, setCancelled] = useState(false);
  const [cleanupState, setCleanupState] = useState<"CLEAN" | "DISPOSING">("CLEAN");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const fixture = useMemo(() => createFixtureRun(scenario, lineAlias), [scenario, lineAlias]);

  const [activeKey, setActiveKey] = useState<string>(initialCellKey ?? "P2:stable");
  const activeCell =
    fixture.cells.find((c) => `${c.pair}:${c.policy}` === activeKey) ??
    fixture.cells.find((c) => c.pair === "P2" && c.policy === "stable")!;

  const p2Stable = fixture.cells.find((c) => c.pair === "P2" && c.policy === "stable")!;
  const p2Guard = fixture.cells.find((c) => c.pair === "P2" && c.policy === "guard")!;

  const counts = useMemo(() => {
    const c = { total: 0, matched: 0, unsafe: 0, PASS: 0, DUP: 0, MISSING: 0, BLOCK: 0 };
    for (const cell of fixture.cells) {
      c.total += 1;
      if (cell.matched) c.matched += 1;
      if (cell.unsafe) c.unsafe += 1;
      if (cell.observed === "PASS") c.PASS += 1;
      if (cell.observed === "DUP") c.DUP += 1;
      if (cell.observed === "MISSING") c.MISSING += 1;
      if (cell.observed === "BLOCK") c.BLOCK += 1;
    }
    return c;
  }, [fixture]);

  const readOnly = role === "viewer";

  function handleDownloadJson() {
    const payload = JSON.stringify({ ...fixture, summaryCounts: counts }, null, 2);
    const blob = new Blob([payload], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `twincut-${fixture.runId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleLaunchRun() {
    if (readOnly) {
      setStatusMessage("Forbidden: viewer role cannot launch runs.");
      return;
    }
    setCancelled(false);
    setCleanupState("CLEAN");
    setStatusMessage(
      `Scheduled ${selectedPairs.length * selectedPolicies.length} isolated trials (${scenario}) with MAX_ACTIVE_PAIRS=1.`,
    );
  }

  function handleCancelRun() {
    if (readOnly) return;
    setCleanupState("DISPOSING");
    setCancelled(true);
    setStatusMessage("Cancellation requested; disposing sibling VMs and verifying zero residual resources.");
    setTimeout(() => setCleanupState("CLEAN"), 50);
  }

  return (
    <main className="tc-shell">
      <header className="tc-topbar" aria-label="TwinCut Operator Status Bar">
        <div>
          <h1 style={{ margin: 0, fontSize: "20px" }}>TwinCut Operator Console</h1>
          <div style={{ color: "var(--muted)", fontSize: "13px" }}>
            Point-in-time fork recovery rehearsal · Zero automatic promotion
          </div>
        </div>
        <div className="tc-pills">
          <span className="tc-pill" data-testid="mode-badge">
            Mode: <strong>{fixture.mode.toUpperCase()}</strong>
          </span>
          <span className="tc-pill">Workspace: {fixture.workspace}</span>
          <span className="tc-pill">Release: {fixture.release}</span>
          <span className="tc-pill" data-testid="conn-badge">
            Stream: {connStatus}
          </span>
          <span className="tc-pill">Updated: {fixture.lastUpdateUtc}</span>
          <label className="tc-pill">
            Role:{" "}
            <select
              aria-label="Preview Role"
              value={role}
              onChange={(e) => setRole(e.target.value as Role)}
              style={{ background: "transparent", color: "inherit", border: "none" }}
            >
              <option value="viewer">viewer</option>
              <option value="operator">operator</option>
              <option value="administrator">administrator</option>
            </select>
          </label>
        </div>
      </header>

      <div className="tc-banner" role="status">
        <strong>LOCAL DATASET REPLAY BANNER:</strong> Displaying verified local simulation evidence
        ({fixture.mode.toUpperCase()} mode). Live Nebius KVM execution requires an authorized Linux
        worker cluster.
        {connStatus !== "SSE_LIVE" && (
          <span> · Polling fallback active (preserving lastEventId; check live stream).</span>
        )}
      </div>

      {statusMessage && (
        <div className="tc-card" role="status" data-testid="action-status">
          {statusMessage} · Cleanup: <strong>{cleanupState}</strong>
          {cancelled ? " (Cancelled safely)" : ""}
        </div>
      )}

      {/* Launch & Controls */}
      <section className="tc-card" aria-label="Launch Rehearsal Controls">
        <div style={{ display: "flex", flexWrap: "wrap", gap: "16px", alignItems: "flex-end" }}>
          <div>
            <label htmlFor="scenario-select" style={{ display: "block", fontSize: "13px", color: "var(--muted)" }}>
              Approved Workload
            </label>
            <select
              id="scenario-select"
              value={scenario}
              onChange={(e) => setScenario(e.target.value as ScenarioId)}
              style={{ padding: "6px 10px", background: "var(--surface-2)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: "6px" }}
            >
              <option value="booking-v1">booking-v1 (O17 / seat B7)</option>
              <option value="retail-v1">retail-v1 (UCI Online Retail)</option>
            </select>
          </div>

          {scenario === "retail-v1" && (
            <div>
              <label htmlFor="line-select" style={{ display: "block", fontSize: "13px", color: "var(--muted)" }}>
                Pinned Line Alias
              </label>
              <select
                id="line-select"
                value={lineAlias}
                onChange={(e) => setLineAlias(e.target.value)}
                style={{ padding: "6px 10px", background: "var(--surface-2)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: "6px" }}
              >
                {RETAIL_ALIASES.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div style={{ fontSize: "13px", color: "var(--muted)" }}>
            Estimated: {selectedPairs.length * selectedPolicies.length} cells · 2 microVMs/trial ·
            Isolation: egress=false ·{" "}
            <button
              type="button"
              className="tc-btn"
              onClick={() =>
                setConnStatus((s) => (s === "SSE_LIVE" ? "POLLING_FALLBACK" : "SSE_LIVE"))
              }
            >
              Toggle Stream Mode
            </button>
          </div>

          <div style={{ marginLeft: "auto", display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {!readOnly && (
              <>
                <button
                  type="button"
                  className="tc-btn tc-btn-primary"
                  onClick={handleLaunchRun}
                >
                  Launch Isolated Run
                </button>
                <button
                  type="button"
                  className="tc-btn tc-btn-danger"
                  onClick={handleCancelRun}
                >
                  Cancel &amp; Dispose
                </button>
              </>
            )}
            <button type="button" className="tc-btn" onClick={handleDownloadJson}>
              Download Redacted JSON
            </button>
          </div>
        </div>
        <div style={{ marginTop: "10px", display: "flex", gap: "12px", flexWrap: "wrap", fontSize: "13px" }}>
          <span>Pairs:</span>
          {PAIRS.map((p) => (
            <label key={p}>
              <input
                type="checkbox"
                checked={selectedPairs.includes(p)}
                disabled={readOnly}
                onChange={(e) =>
                  setSelectedPairs((prev) =>
                    e.target.checked ? [...prev, p] : prev.filter((x) => x !== p),
                  )
                }
              />{" "}
              {p}
            </label>
          ))}
          <span style={{ marginLeft: "8px" }}>Policies:</span>
          {POLICIES.map((pol) => (
            <label key={pol}>
              <input
                type="checkbox"
                checked={selectedPolicies.includes(pol)}
                disabled={readOnly}
                onChange={(e) =>
                  setSelectedPolicies((prev) =>
                    e.target.checked ? [...prev, pol] : prev.filter((x) => x !== pol),
                  )
                }
              />{" "}
              {pol}
            </label>
          ))}
        </div>
      </section>

      {/* Source Timeline */}
      <section className="tc-card" aria-label="Five-Point Source Timeline">
        <h2 style={{ marginTop: 0, fontSize: "16px" }}>Source Capture Timeline (5 Quiescent Points)</h2>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "10px" }}>
          {fixture.timeline.map((pt) => (
            <div
              key={pt.symbol}
              style={{
                padding: "10px",
                background: "var(--surface-2)",
                border: "1px solid var(--border)",
                borderRadius: "6px",
                fontSize: "13px",
              }}
            >
              <div>
                <strong>{pt.symbol}</strong> ({pt.actor}) · <code>{pt.pointId}</code>
              </div>
              <div style={{ color: "var(--muted)", marginTop: "4px" }}>{pt.barrierEvent}</div>
              <div style={{ marginTop: "4px" }}>
                Marker equal: <strong>{pt.markerEqual ? "YES" : "NO"}</strong> · {pt.capturedAtUtc}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Summary Counts */}
      <section className="tc-card" aria-label="Matrix Summary Counts">
        <div className="tc-pills" data-testid="summary-counts">
          <span className="tc-pill">Total Cells: <strong>{counts.total}</strong></span>
          <span className="tc-pill">Matched Expectation: <strong>{counts.matched}</strong></span>
          <span className="tc-pill">Unsafe Outcomes: <strong>{counts.unsafe}</strong></span>
          <span className="tc-pill">PASS: <strong>{counts.PASS}</strong></span>
          <span className="tc-pill">DUP: <strong>{counts.DUP}</strong></span>
          <span className="tc-pill">MISSING: <strong>{counts.MISSING}</strong></span>
          <span className="tc-pill">BLOCK: <strong>{counts.BLOCK}</strong></span>
        </div>
      </section>

      {/* 6x4 Recovery Matrix */}
      <section className="tc-card" aria-label="Six by Four Recovery Policy Matrix">
        <h2 style={{ marginTop: 0, fontSize: "16px" }}>6×4 Recovery Matrix (Click any cell to inspect)</h2>
        <div className="tc-table-wrap">
          <table className="tc-matrix">
            <thead>
              <tr>
                <th scope="col">Pair</th>
                {POLICIES.map((pol) => (
                  <th scope="col" key={pol}>
                    {pol}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {PAIRS.map((pair) => (
                <tr key={pair}>
                  <th scope="row">{pair}</th>
                  {POLICIES.map((pol) => {
                    const cell = fixture.cells.find((c) => c.pair === pair && c.policy === pol)!;
                    const key = `${pair}:${pol}`;
                    return (
                      <td key={key}>
                        <button
                          type="button"
                          className="tc-cell-btn"
                          data-selected={activeKey === key}
                          aria-label={`Inspect ${pair} under ${pol}: ${outcomeLabel(cell)}`}
                          onClick={() => setActiveKey(key)}
                        >
                          <span className={`tc-badge tc-badge-${cell.observed}`}>
                            {outcomeLabel(cell)}
                          </span>
                          <div style={{ fontSize: "11px", color: "var(--muted)", marginTop: "4px" }}>
                            {cell.unsafe ? "Unsafe (matched)" : "Expected match"} · {cell.afterRows.length} row(s)
                          </div>
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Side-by-side P2 comparison + Active Trial Drawer */}
      <section className="tc-grid-2">
        <article className="tc-card" aria-label="Trial Inspection Drawer">
          <h2 style={{ marginTop: 0, fontSize: "16px" }}>
            Trial Evidence: {activeCell.pair} · {activeCell.policy}
          </h2>
          {activeCell.unsafe && (
            <div className="tc-banner" style={{ marginBottom: "10px" }}>
              <strong>UNSAFE OUTCOME ({activeCell.observed}):</strong> Even though this failure
              matched the expected fault class, promotion is strictly forbidden.
            </div>
          )}
          <p style={{ fontSize: "14px" }}>{activeCell.rationale}</p>
          <ul style={{ fontSize: "13px", paddingLeft: "18px" }}>
            <li>
              Sender phase: <code>{activeCell.senderPhaseBefore}</code> →{" "}
              <code>{activeCell.senderPhaseAfter}</code> (ack={String(activeCell.acknowledgedReceipt)})
            </li>
            <li>RAM marker equality: {activeCell.markerMatches ? "VERIFIED EQUAL" : "MISMATCH"}</li>
            <li>Witness state: {activeCell.witnessStatus}</li>
            <li>Before rows: {activeCell.beforeRows.length} · After rows: {activeCell.afterRows.length}</li>
            <li>Duration: {activeCell.durationMs} ms · Resource disposal: {activeCell.cleanupStatus}</li>
          </ul>
          <pre
            style={{
              background: "var(--bg)",
              padding: "10px",
              borderRadius: "6px",
              overflowX: "auto",
              fontSize: "12px",
            }}
          >
            {JSON.stringify(activeCell.afterRows, null, 2)}
          </pre>
        </article>

        <article className="tc-card" aria-label="P2 Stable vs P2 Guard Comparison">
          <h2 style={{ marginTop: 0, fontSize: "16px" }}>Side-by-Side: P2 Stable vs P2 Guard</h2>
          <div className="tc-grid-2">
            <div style={{ padding: "10px", background: "var(--surface-2)", borderRadius: "6px" }}>
              <span className="tc-badge tc-badge-DUP">P2 · stable = {p2Stable.observed}</span>
              <p style={{ fontSize: "13px" }}>{p2Stable.rationale}</p>
              <div style={{ fontSize: "12px", color: "var(--muted)" }}>
                Rows after: {p2Stable.afterRows.length} · Ack: {String(p2Stable.acknowledgedReceipt)}
              </div>
            </div>
            <div style={{ padding: "10px", background: "var(--surface-2)", borderRadius: "6px" }}>
              <span className="tc-badge tc-badge-PASS">P2 · guard = {p2Guard.observed}</span>
              <p style={{ fontSize: "13px" }}>{p2Guard.rationale}</p>
              <div style={{ fontSize: "12px", color: "var(--muted)" }}>
                Rows after: {p2Guard.afterRows.length} · Ack: {String(p2Guard.acknowledgedReceipt)}
              </div>
            </div>
          </div>
        </article>
      </section>
    </main>
  );
}
