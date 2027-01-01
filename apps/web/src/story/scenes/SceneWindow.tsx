import React, { type ReactNode } from "react";

/** What a scene says on the left, and its window on the right. */
export function SceneWindow({ label, title, text, url, children }: { label: string; title: string; text: ReactNode; url: string; children: ReactNode }) {
  return (
    <div className="pg">
      <div className="pg-copy">
        <span className="s-label">{label}</span>
        <h2 className="s-display" style={{ fontSize: "clamp(28px, 2.9vw, 46px)" }}>{title}</h2>
        {text}
      </div>
      <div className="pg-window">
        <div className="pg-bar">
          <i className="pg-dot" style={{ background: "#ff5f57" }} />
          <i className="pg-dot" style={{ background: "#febc2e" }} />
          <i className="pg-dot" style={{ background: "#39ff88" }} />
          <span className="pg-url">{url}</span>
        </div>
        <div className="pg-inner sc-inner">{children}</div>
      </div>
    </div>
  );
}
