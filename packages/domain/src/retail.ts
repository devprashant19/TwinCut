import crypto from "node:crypto";

export const UCI_RETAIL_SOURCE = {
  citation: "Chen, D. (2015), Online Retail, UCI Machine Learning Repository",
  doi: "10.24432/C5BW33",
  license: "CC BY 4.0",
  licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
  datasetUrl: "https://archive.ics.uci.edu/dataset/352/online+retail",
  archiveUrl: "https://archive.ics.uci.edu/static/public/352/online+retail.zip",
} as const;

export interface RawRetailRow {
  rowOrdinal: number;
  invoiceNo: string | null | undefined;
  stockCode: string | null | undefined;
  quantity: unknown;
  unitPrice: unknown;
}

export interface AcceptedRetailLine {
  lineId: string;
  selectionHash: string;
  invoiceGroup: string;
  stockCode: string;
  quantity: number;
  unitPriceGbp: string;
  canonicalPayload: string;
  rowOrdinal: number;
}

export interface RetailExclusionCounts {
  missing: number;
  malformed: number;
  cancelled: number;
  nonpositive: number;
  nonfinite: number;
}

export interface RetailImportSummary {
  datasetDigest: string;
  sheetName: string;
  totalInputRows: number;
  acceptedCount: number;
  excludedCounts: RetailExclusionCounts;
  selectedLines: Array<AcceptedRetailLine & { lineAlias: string }>;
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function parseExactDecimalPrice(raw: unknown): string | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw.toFixed(2);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    // Preserve exact decimal text normalized to >= 2 decimal digits
    const parts = trimmed.replace(/^\+/, "").split(".");
    if (parts.length === 1) return `${parts[0]}.00`;
    const frac = parts[1]!;
    return frac.length < 2 ? `${parts[0]}.${frac.padEnd(2, "0")}` : `${parts[0]}.${frac}`;
  }
  return null;
}

function parsePositiveInteger(raw: unknown): { ok: true; value: number } | { ok: false; reason: "malformed" | "nonpositive" | "nonfinite" } {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { ok: false, reason: "nonfinite" };
    if (!Number.isInteger(raw)) return { ok: false, reason: "malformed" };
    if (raw <= 0) return { ok: false, reason: "nonpositive" };
    return { ok: true, value: raw };
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!/^[+-]?\d+(?:\.0+)?$/.test(s)) {
      if (s.toLowerCase() === "nan" || s.toLowerCase().includes("inf")) {
        return { ok: false, reason: "nonfinite" };
      }
      return { ok: false, reason: "malformed" };
    }
    const n = Number(s);
    if (!Number.isFinite(n)) return { ok: false, reason: "nonfinite" };
    if (n <= 0) return { ok: false, reason: "nonpositive" };
    return { ok: true, value: n };
  }
  return { ok: false, reason: "malformed" };
}

/**
 * Pure deterministic UCI Online Retail importer & 5-line selector.
 * Exclusion priority order (counted once per row): missing -> malformed -> cancelled -> nonpositive -> nonfinite.
 */
export function selectDeterministicRetailLines(
  rows: readonly RawRetailRow[],
  datasetDigest: string,
  sheetName = "Online Retail",
): RetailImportSummary {
  const excludedCounts: RetailExclusionCounts = {
    missing: 0,
    malformed: 0,
    cancelled: 0,
    nonpositive: 0,
    nonfinite: 0,
  };
  const accepted: AcceptedRetailLine[] = [];

  for (const row of rows) {
    const inv = typeof row.invoiceNo === "string" ? row.invoiceNo.trim() : row.invoiceNo != null ? String(row.invoiceNo).trim() : "";
    const sku = typeof row.stockCode === "string" ? row.stockCode.trim() : row.stockCode != null ? String(row.stockCode).trim() : "";

    // 1. missing
    if (!inv || !sku || row.quantity === null || row.quantity === undefined || row.quantity === "" || row.unitPrice === null || row.unitPrice === undefined || row.unitPrice === "") {
      excludedCounts.missing += 1;
      continue;
    }

    // 2. cancelled (UCI convention: InvoiceNo starts with 'C' or 'c')
    if (/^[cC]/.test(inv)) {
      excludedCounts.cancelled += 1;
      continue;
    }

    // 3. quantity checks (nonfinite / malformed / nonpositive)
    const qtyParsed = parsePositiveInteger(row.quantity);
    if (!qtyParsed.ok) {
      excludedCounts[qtyParsed.reason] += 1;
      continue;
    }

    // 4. unitPrice checks (nonfinite / malformed / nonpositive)
    if (typeof row.unitPrice === "number" && !Number.isFinite(row.unitPrice)) {
      excludedCounts.nonfinite += 1;
      continue;
    }
    if (typeof row.unitPrice === "string" && (row.unitPrice.trim().toLowerCase() === "nan" || row.unitPrice.trim().toLowerCase().includes("inf"))) {
      excludedCounts.nonfinite += 1;
      continue;
    }
    const rawNumPrice = Number(row.unitPrice);
    if (typeof row.unitPrice === "string" && !/^[+-]?\d+(?:\.\d+)?$/.test(row.unitPrice.trim())) {
      excludedCounts.malformed += 1;
      continue;
    }
    if (!Number.isFinite(rawNumPrice)) {
      excludedCounts.nonfinite += 1;
      continue;
    }
    if (rawNumPrice <= 0) {
      excludedCounts.nonpositive += 1;
      continue;
    }
    const unitPriceGbp = parseExactDecimalPrice(row.unitPrice);
    if (!unitPriceGbp) {
      excludedCounts.malformed += 1;
      continue;
    }

    const lineId = `ret_${sha256Hex(`${datasetDigest}:${sheetName}:${row.rowOrdinal}`).slice(0, 20)}`;
    const selectionHash = sha256Hex(lineId);
    const invoiceGroup = sha256Hex(`${datasetDigest}:inv:${inv}`).slice(0, 12);
    const canonicalPayload = JSON.stringify({
      stockCode: sku,
      quantity: qtyParsed.value,
      unitPriceGbp,
    });

    accepted.push({
      lineId,
      selectionHash,
      invoiceGroup,
      stockCode: sku,
      quantity: qtyParsed.value,
      unitPriceGbp,
      canonicalPayload,
      rowOrdinal: row.rowOrdinal,
    });
  }

  const sorted = [...accepted].sort((a, b) => a.selectionHash.localeCompare(b.selectionHash));
  const selectedLines: Array<AcceptedRetailLine & { lineAlias: string }> = [];
  const seenGroups = new Set<string>();
  for (const item of sorted) {
    if (seenGroups.has(item.invoiceGroup)) continue;
    seenGroups.add(item.invoiceGroup);
    selectedLines.push({
      ...item,
      lineAlias: `L-${String(selectedLines.length + 1).padStart(4, "0")}`,
    });
    if (selectedLines.length === 5) break;
  }

  if (selectedLines.length < 5) {
    throw new Error(
      `Retail dataset gate blocked: expected at least 5 distinct invoice groups, found ${selectedLines.length}`,
    );
  }

  return {
    datasetDigest,
    sheetName,
    totalInputRows: rows.length,
    acceptedCount: accepted.length,
    excludedCounts,
    selectedLines,
  };
}
