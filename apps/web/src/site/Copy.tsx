"use client";

import React, { useState } from "react";

export function Commands({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="commands">
      <pre>
        <code>{children}</code>
      </pre>
      <button
        type="button"
        onClick={async () => {
          await navigator.clipboard.writeText(children);
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
