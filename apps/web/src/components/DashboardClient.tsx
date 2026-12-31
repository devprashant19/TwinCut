"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { PairSymbol, PolicyName, Role, ScenarioId, TwinCutMode } from "@twincut/contracts";
import {
  buildLiveRun,
  getRecordedRun,
  PAIRS,
  POLICIES,
  type ApiObservation,
  type ApiPoint,
  type ApiRun,
  type ApiTrial,
  type ConsoleCell,
} from "../lib/evidence";

const RETAIL_ALIASES = ["L-0001", "L-0002", "L-0003", "L-0004", "L-0005"];
const OUTCOMES: ConsoleCell["observed"][] = ["PASS", "DUP", "MISSING", "BLOCK", "CONFLICT", "UNKNOWN", "NOT_RUN"];
const FINISHED_STATUSES = ["COMPLETED", "FAILED", "CANCELLED"];
const POLL_INTERVAL_MS = 3000;

interface RunDetail {
  run: ApiRun;
  trials: ApiTrial[];
  points: ApiPoint[];
}

function outcomeLabel(cell: ConsoleCell): string {
  if (cell.unsafe) return `${cell.observed} · UNSAFE`;
  if (cell.observed === "PASS") return "PASS · Safe";
  if (cell.observed === "BLOCK") return "BLOCK · Refused";
  return cell.observed;
}

function expectationLabel(cell: ConsoleCell): string {
  if (cell.observed === "NOT_RUN") return "No classified trial";
  return cell.matched ? "Matches expected" : `Expected ${cell.expected}`;
}

function rowCount(rows: ConsoleCell["afterRows"]): string {
  return rows ? String(rows.length) : "not loaded";
}

/** Marker equality is only known once both sender observations exist, so it also tells whether an ack was observed. */
function ackLabel(cell: ConsoleCell, ack: number | null): string {
  if (cell.markerMatches === null) return "not loaded";
  return ack === null ? "none" : String(ack);
}

function markerLabel(cell: ConsoleCell): string {
  if (cell.markerMatches === null) return "not loaded";
  return cell.markerMatches ? "VERIFIED EQUAL" : "MISMATCH";
}

function saveFile(name: string, type: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

async function callApi(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`/api/v1${path}`, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { safeMessage?: string };
    throw new Error(`HTTP ${res.status}${body.safeMessage ? `: ${body.safeMessage}` : ""}`);
  }
  return res;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function DashboardClient({
  initialCellKey,
  initialMode = "local",
}: {
  initialCellKey?: string;
  initialMode?: TwinCutMode;
}) {
  const isLive = initialMode === "live";
  const [role, setRole] = useState<Role>("operator");
  const [scenario, setScenario] = useState<ScenarioId>("booking-v1");
  const [lineAlias, setLineAlias] = useState<string>("L-0001");
  const [connStatus, setConnStatus] = useState<
    "DISCONNECTED" | "SSE_LIVE" | "POLLING_FALLBACK" | "RUN_FINISHED"
  >("DISCONNECTED");
  const [selectedPairs, setSelectedPairs] = useState<readonly PairSymbol[]>(PAIRS);
  const [selectedPolicies, setSelectedPolicies] = useState<readonly PolicyName[]>(POLICIES);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [authToken, setAuthToken] = useState<string>("");
  /** Set once the API accepted the token; a new object reloads the selected run. */
  const [session, setSession] = useState<{ token: string } | null>(null);
  const [release, setRelease] = useState<string | null>(null);
  const [liveRuns, setLiveRuns] = useState<ApiRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>("");
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [streamedEvents, setStreamedEvents] = useState<number>(0);
  const [observations, setObservations] = useState<Record<string, ApiObservation[]>>({});
  const requestedTrials = useRef(new Set<string>());
  const [activeKey, setActiveKey] = useState<string>(initialCellKey ?? "P2:stable");

  const loaded = detail?.run.id === selectedRunId ? detail : null;
  const run = useMemo(
    () =>
      isLive
        ? buildLiveRun({
            run: loaded?.run ?? null,
            trials: loaded?.trials ?? [],
            points: loaded?.points ?? [],
            observations,
            lineAlias,
          })
        : getRecordedRun(scenario, lineAlias),
    [isLive, loaded, observations, lineAlias, scenario],
  );

  const findCell = (key: string) => run.cells.find((c) => `${c.pair}:${c.policy}` === key);
  const p2Stable = findCell("P2:stable")!;
  const p2Guard = findCell("P2:guard")!;
  const activeCell = findCell(activeKey) ?? p2Stable;

  const counts = useMemo(() => {
    const byOutcome = Object.fromEntries(
      OUTCOMES.map((o) => [o, run.cells.filter((c) => c.observed === o).length]),
    ) as Record<ConsoleCell["observed"], number>;
    return {
      total: run.cells.length,
      matched: run.cells.filter((c) => c.matched).length,
      unsafe: run.cells.filter((c) => c.unsafe).length,
      ...byOutcome,
    };
  }, [run]);

  const readOnly = role === "viewer";
  const canLaunch = session !== null && selectedPairs.length > 0 && selectedPolicies.length > 0;

  async function connect(token: string, preferredRunId = selectedRunId) {
    try {
      const res = await callApi(token, "/runs?limit=50");
      const data = (await res.json()) as { release: string; runs: ApiRun[] };
      setRelease(data.release);
      setLiveRuns(data.runs);
      setSelectedRunId(preferredRunId || (data.runs[0]?.id ?? ""));
      setSession({ token });
    } catch (err) {
      setStatusMessage(`Could not load live runs: ${errorText(err)}`);
    }
  }

  // Loads the selected run, follows its event stream, and polls if the stream fails or ends early.
  useEffect(() => {
    if (!session || !selectedRunId) return;
    const { token } = session;
    const ctrl = new AbortController();
    const { signal } = ctrl;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setConnStatus("DISCONNECTED");
    setStreamedEvents(0);

    const load = async (): Promise<boolean> => {
      const res = await callApi(token, `/runs/${selectedRunId}`, { signal });
      const next = (await res.json()) as RunDetail;
      if (signal.aborted) return true;
      setDetail(next);
      return FINISHED_STATUSES.includes(next.run.status);
    };

    const poll = async () => {
      try {
        if (await load()) {
          if (!signal.aborted) setConnStatus("RUN_FINISHED");
          return;
        }
      } catch (err) {
        if (signal.aborted) return;
        setStatusMessage(`Could not load run ${selectedRunId}: ${errorText(err)}`);
      }
      if (signal.aborted) return;
      setConnStatus("POLLING_FALLBACK");
      timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
    };

    const follow = async () => {
      await load();
      const res = await callApi(token, `/runs/${selectedRunId}/events?follow=1`, {
        headers: { Accept: "text/event-stream" },
        signal,
      });
      if (!res.body) return;
      setConnStatus("SSE_LIVE");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        buf += decoder.decode(value, { stream: true });
        const frames = buf.split("\n\n");
        buf = frames.pop() ?? "";
        const received = frames.filter((f) => f.split("\n").some((line) => line.startsWith("data:"))).length;
        if (received > 0) {
          setStreamedEvents((n) => n + received);
          await load();
        }
      }
    };

    void follow()
      .catch(() => undefined)
      .then(() => (signal.aborted ? undefined : poll()));

    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [session, selectedRunId]);

  // Observations are final once a trial is classified, so each one is fetched at most once.
  useEffect(() => {
    if (!session || !loaded) return;
    for (const key of new Set([activeKey, "P2:stable", "P2:guard"])) {
      const trial = loaded.trials.find(
        (t) => `${t.pair}:${t.policy}` === key && t.line_alias === run.lineAlias && t.observed,
      );
      if (!trial || requestedTrials.current.has(trial.id)) continue;
      requestedTrials.current.add(trial.id);
      callApi(session.token, `/runs/${loaded.run.id}/trials/${trial.id}`)
        .then(async (res) => {
          const data = (await res.json()) as { observations: ApiObservation[] };
          setObservations((prev) => ({ ...prev, [trial.id]: data.observations }));
        })
        .catch((err: unknown) => {
          requestedTrials.current.delete(trial.id);
          setStatusMessage(`Could not load observations for ${key}: ${errorText(err)}`);
        });
    }
  }, [session, loaded, activeKey, run.lineAlias]);

  async function handleDownloadJson() {
    if (!isLive) {
      saveFile(
        `twincut-${run.runId}.json`,
        "application/json",
        JSON.stringify({ ...run, summaryCounts: counts }, null, 2),
      );
      return;
    }
    await downloadReport("json");
  }

  async function downloadReport(format: "json" | "csv") {
    if (!session || !loaded) return;
    try {
      const res = await callApi(session.token, `/runs/${loaded.run.id}/report?format=${format}`);
      const type = format === "csv" ? "text/csv" : "application/json";
      saveFile(`twincut-${loaded.run.id}.${format}`, type, await res.text());
    } catch (err) {
      setStatusMessage(`Report download failed: ${errorText(err)}`);
    }
  }

  async function handleLaunchRun() {
    if (!session) return;
    try {
      const res = await callApi(session.token, "/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          scenario,
          pairs: selectedPairs,
          policies: selectedPolicies,
          ...(scenario === "retail-v1" ? { lineAliases: [lineAlias] } : {}),
        }),
      });
      const { runId } = (await res.json()) as { runId: string };
      setStatusMessage(`Queued run ${runId} (${scenario}).`);
      await connect(session.token, runId);
    } catch (err) {
      setStatusMessage(`Launch failed: ${errorText(err)}`);
    }
  }

  async function handleCancelRun() {
    if (!session || !loaded) return;
    try {
      await callApi(session.token, `/runs/${loaded.run.id}/cancel`, { method: "POST" });
      setStatusMessage(`Cancellation requested for run ${loaded.run.id}.`);
    } catch (err) {
      setStatusMessage(`Cancel failed: ${errorText(err)}`);
    }
  }

  return (
    <main className="tc-shell">
      <header className="tc-topbar" aria-label="TwinCut Operator Status Bar">
        <div>
          <h1 style={{ margin: 0, fontSize: "20px" }}>TwinCut Operator Console</h1>
          <div style={{ color: "var(--muted)", fontSize: "13px" }}>
            The earlier restore experiment: two machines that talk to each other, restored from points of different moments. The gate and the keeper are not part of it.
          </div>
        </div>
        <div className="tc-pills">
          <span className="tc-pill" data-testid="mode-badge">
            Mode: <strong>{run.mode.toUpperCase()}</strong>
          </span>
          {release && <span className="tc-pill">Release: {release}</span>}
          {isLive && (
            <span className="tc-pill" data-testid="conn-badge">
              Stream: {connStatus} ({streamedEvents})
            </span>
          )}
          {run.updatedAtUtc && (
            <span className="tc-pill">
              {isLive ? "Updated" : "Recorded"}: {run.updatedAtUtc}
            </span>
          )}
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
        {!isLive && (
          <>
            <strong>Recorded from local guest runs.</strong> Run <code>{run.runId}</code> ({run.scenario} ·{" "}
            {run.lineAlias}), recorded {run.updatedAtUtc}. No microVMs were used.
          </>
        )}
        {isLive && !loaded && (
          <>
            <strong>LIVE MODE:</strong> No live run is loaded.
          </>
        )}
        {isLive && loaded && (
          <>
            <strong>{run.mode === "live" ? "LIVE RUN" : "LOCAL-MODE RUN FROM THE CONTROL API"}:</strong>{" "}
            <code>{run.runId}</code> ({run.scenario} · {run.lineAlias}) · Status: <strong>{run.status}</strong> ·
            Cleanup debt: {loaded.run.cleanup_debt}
          </>
        )}
        {connStatus === "POLLING_FALLBACK" && <span> · Event stream unavailable; polling every 3 seconds.</span>}
      </div>

      {isLive && (
        <section className="tc-card" aria-label="Live API Connection">
          <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center" }}>
            <label style={{ fontSize: "13px" }}>
              Bearer JWT:{" "}
              <input
                type="password"
                aria-label="API Bearer Token"
                value={authToken}
                onChange={(e) => setAuthToken(e.target.value)}
                placeholder="Paste scoped JWT token"
                style={{ padding: "5px 8px", width: "260px", background: "var(--surface-2)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: "6px" }}
              />
            </label>
            <button
              type="button"
              className="tc-btn tc-btn-primary"
              disabled={!authToken.trim()}
              onClick={() => void connect(authToken.trim())}
            >
              Connect &amp; Load Live Runs
            </button>
            {liveRuns.length > 0 && (
              <label style={{ fontSize: "13px" }}>
                Live Run:{" "}
                <select
                  aria-label="Select Live Run"
                  value={selectedRunId}
                  onChange={(e) => setSelectedRunId(e.target.value)}
                  style={{ padding: "5px 8px", background: "var(--surface-2)", color: "var(--text)", border: "1px solid var(--border)", borderRadius: "6px" }}
                >
                  {liveRuns.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.id.slice(0, 8)} · {r.scenario} · {r.id === loaded?.run.id ? loaded.run.status : r.status}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </section>
      )}

      {statusMessage && (
        <div className="tc-card" role="status" data-testid="action-status">
          {statusMessage}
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

          {(scenario === "retail-v1" || run.scenario === "retail-v1") && (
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
            {isLive
              ? `Estimated: ${selectedPairs.length * selectedPolicies.length} cells · 2 microVMs/trial · Isolation: egress=false`
              : "Launching runs needs live mode and a connected control API."}
          </div>

          <div style={{ marginLeft: "auto", display: "flex", gap: "8px", flexWrap: "wrap" }}>
            {!readOnly && (
              <>
                <button
                  type="button"
                  className="tc-btn tc-btn-primary"
                  disabled={!canLaunch}
                  onClick={() => void handleLaunchRun()}
                >
                  Launch Isolated Run
                </button>
                <button
                  type="button"
                  className="tc-btn tc-btn-danger"
                  disabled={!loaded || FINISHED_STATUSES.includes(loaded.run.status)}
                  onClick={() => void handleCancelRun()}
                >
                  Cancel &amp; Dispose
                </button>
              </>
            )}
            <button
              type="button"
              className="tc-btn"
              disabled={isLive && !loaded}
              onClick={() => void handleDownloadJson()}
            >
              Download Redacted JSON
            </button>
            {isLive && (
              <button
                type="button"
                className="tc-btn"
                disabled={!loaded}
                onClick={() => void downloadReport("csv")}
              >
                Download CSV
              </button>
            )}
          </div>
        </div>
        <div style={{ marginTop: "10px", display: "flex", gap: "12px", flexWrap: "wrap", fontSize: "13px" }}>
          <span>Pairs:</span>
          {PAIRS.map((p) => (
            <label key={p}>
              <input
                type="checkbox"
                checked={selectedPairs.includes(p)}
                disabled={readOnly || !isLive}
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
                disabled={readOnly || !isLive}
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
          {run.timeline.map((pt) => (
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
                <strong>{pt.symbol}</strong> ({pt.symbol.startsWith("R") ? "receiver" : "sender"}) ·{" "}
                <code>{pt.pointId}</code>
              </div>
              <div style={{ color: "var(--muted)", marginTop: "4px" }}>
                {pt.simulated ? "Simulated point (local provider)" : "microVM point"}
              </div>
              <div style={{ marginTop: "4px" }}>
                Ready in <strong>{pt.readinessMs} ms</strong> · Sequence {pt.capturedSequence}
              </div>
            </div>
          ))}
          {run.timeline.length === 0 && (
            <div style={{ color: "var(--muted)", fontSize: "13px" }}>No captured points to show.</div>
          )}
        </div>
      </section>

      {/* Summary Counts */}
      <section className="tc-card" aria-label="Matrix Summary Counts">
        <div className="tc-pills" data-testid="summary-counts">
          <span className="tc-pill">Total Cells: <strong>{counts.total}</strong></span>
          <span className="tc-pill">Matched Expectation: <strong>{counts.matched}</strong></span>
          <span className="tc-pill">Unsafe Outcomes: <strong>{counts.unsafe}</strong></span>
          {OUTCOMES.map((o) => (
            <span className="tc-pill" key={o}>{o}: <strong>{counts[o]}</strong></span>
          ))}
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
                    const key = `${pair}:${pol}`;
                    const cell = findCell(key)!;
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
                            {expectationLabel(cell)}
                            {cell.afterRows && ` · ${cell.afterRows.length} row(s)`}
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
              <strong>UNSAFE OUTCOME ({activeCell.observed}):</strong>{" "}
              {activeCell.matched
                ? "This failure matched the expected fault class, but promotion is still forbidden."
                : "Promotion is forbidden."}
            </div>
          )}
          <p style={{ fontSize: "14px" }}>{activeCell.rationale}</p>
          {activeCell.observed !== "NOT_RUN" && (
            <ul style={{ fontSize: "13px", paddingLeft: "18px" }}>
              <li>
                Sender receipt: <code>{ackLabel(activeCell, activeCell.ackBefore)}</code> →{" "}
                <code>{ackLabel(activeCell, activeCell.ackAfter)}</code>
              </li>
              <li>Sender RAM marker equality: {markerLabel(activeCell)}</li>
              <li>Witness state: {activeCell.witnessStatus}</li>
              <li>
                Before rows: {rowCount(activeCell.beforeRows)} · After rows: {rowCount(activeCell.afterRows)}
              </li>
              <li>Duration: {activeCell.durationMs} ms · Resource disposal: {activeCell.cleanupStatus}</li>
            </ul>
          )}
          {activeCell.afterRows && (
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
          )}
        </article>

        <article className="tc-card" aria-label="P2 Stable vs P2 Guard Comparison">
          <h2 style={{ marginTop: 0, fontSize: "16px" }}>Side-by-Side: P2 Stable vs P2 Guard</h2>
          <div className="tc-grid-2">
            {[p2Stable, p2Guard].map((cell) => (
              <div
                key={cell.policy}
                style={{ padding: "10px", background: "var(--surface-2)", borderRadius: "6px" }}
              >
                <span className={`tc-badge tc-badge-${cell.observed}`}>
                  P2 · {cell.policy} = {cell.observed}
                </span>
                <p style={{ fontSize: "13px" }}>{cell.rationale}</p>
                {cell.observed !== "NOT_RUN" && (
                  <div style={{ fontSize: "12px", color: "var(--muted)" }}>
                    Rows after: {rowCount(cell.afterRows)} · Receipt: {ackLabel(cell, cell.ackAfter)}
                  </div>
                )}
              </div>
            ))}
          </div>
        </article>
      </section>
    </main>
  );
}
