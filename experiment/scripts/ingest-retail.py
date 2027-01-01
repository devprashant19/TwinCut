"""Reproducible UCI Online Retail (Chen, 2015, DOI 10.24432/C5BW33, CC BY 4.0) importer.

Reads ONLY InvoiceNo, StockCode, Quantity, UnitPrice. Ignores CustomerID, Description, Country.
Exclusions counted once in order: missing -> malformed -> cancelled -> nonpositive -> nonfinite.
Never commits raw workbook or customer data.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import io
import json
import math
from pathlib import Path
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

FIXTURE_DIR = Path(__file__).resolve().parent.parent / "fixtures" / "retail-v1"

UCI_ARCHIVE_URL = "https://archive.ics.uci.edu/static/public/352/online+retail.zip"
UCI_LANDING_URL = "https://archive.ics.uci.edu/dataset/352/online+retail"
UCI_DOI = "10.24432/C5BW33"
UCI_LICENSE = "CC BY 4.0"


def col_index_from_ref(ref: str) -> int:
    col = "".join(ch for ch in ref if ch.isalpha())
    idx = 0
    for ch in col:
        idx = idx * 26 + (ord(ch.upper()) - ord("A") + 1)
    return idx - 1


def parse_xlsx_rows(xlsx_bytes: bytes) -> tuple[str, list[tuple[int, str, str, str, str]]]:
    """Stream-parse sheet1.xml from an .xlsx archive without third-party dependencies."""
    with zipfile.ZipFile(io.BytesIO(xlsx_bytes)) as zf:
        wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
        ns_main = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        sheet_el = wb_root.find(".//m:sheet", ns_main)
        sheet_name = sheet_el.attrib.get("name", "Online Retail") if sheet_el is not None else "Online Retail"

        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in ss_root.findall("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}si"):
                parts = [
                    t.text or ""
                    for t in si.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")
                ]
                shared_strings.append("".join(parts))

        rows_out: list[tuple[int, str, str, str, str]] = []
        with zf.open("xl/worksheets/sheet1.xml") as stream:
            header_map: dict[str, int] | None = None
            row_ordinal = 0
            for event, elem in ET.iterparse(stream, events=("end",)):
                if elem.tag != "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row":
                    continue
                row_vals: dict[int, str] = {}
                for c in elem:
                    ref = c.attrib.get("r", "")
                    idx = col_index_from_ref(ref) if ref else len(row_vals)
                    ctype = c.attrib.get("t", "")
                    if ctype == "inlineStr":
                        is_el = c.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}is")
                        val = "".join(
                            t.text or ""
                            for t in (is_el.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t") if is_el is not None else [])
                        )
                    else:
                        v_el = c.find("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}v")
                        raw = v_el.text if v_el is not None and v_el.text is not None else ""
                        if ctype == "s" and raw.isdigit():
                            val = shared_strings[int(raw)]
                        else:
                            val = raw
                    row_vals[idx] = val

                if header_map is None:
                    header_map = {v.strip(): k for k, v in row_vals.items()}
                else:
                    row_ordinal += 1
                    inv = row_vals.get(header_map.get("InvoiceNo", 0), "")
                    sku = row_vals.get(header_map.get("StockCode", 1), "")
                    qty = row_vals.get(header_map.get("Quantity", 3), "")
                    price = row_vals.get(header_map.get("UnitPrice", 5), "")
                    rows_out.append((row_ordinal, inv, sku, qty, price))
                elem.clear()
        return sheet_name, rows_out


def select_lines(
    rows: list[tuple[int, str, str, str, str]],
    dataset_digest: str,
    sheet_name: str,
) -> dict:
    excluded = {"missing": 0, "malformed": 0, "cancelled": 0, "nonpositive": 0, "nonfinite": 0}
    accepted: list[dict] = []

    for row_ordinal, inv_raw, sku_raw, qty_raw, price_raw in rows:
        inv = inv_raw.strip()
        sku = sku_raw.strip()
        qty_s = qty_raw.strip()
        price_s = price_raw.strip()

        if not inv or not sku or not qty_s or not price_s:
            excluded["missing"] += 1
            continue

        if inv[:1].lower() == "c":
            excluded["cancelled"] += 1
            continue

        try:
            qty_f = float(qty_s)
        except ValueError:
            excluded["malformed"] += 1
            continue
        if not math.isfinite(qty_f):
            excluded["nonfinite"] += 1
            continue
        if not qty_f.is_integer():
            excluded["malformed"] += 1
            continue
        qty_i = int(qty_f)
        if qty_i <= 0:
            excluded["nonpositive"] += 1
            continue

        try:
            price_f = float(price_s)
        except ValueError:
            excluded["malformed"] += 1
            continue
        if not math.isfinite(price_f):
            excluded["nonfinite"] += 1
            continue
        if price_f <= 0:
            excluded["nonpositive"] += 1
            continue

        try:
            d = Decimal(price_s)
            q2 = d.quantize(Decimal("0.01"))
            if abs(d - q2) < Decimal("1e-9"):
                unit_price_gbp = format(q2, "f")
            else:
                q4 = d.quantize(Decimal("0.0001"))
                unit_price_gbp = format(q4.normalize(), "f")
                if "." not in unit_price_gbp:
                    unit_price_gbp += ".00"
                elif len(unit_price_gbp.split(".")[1]) == 1:
                    unit_price_gbp += "0"
        except InvalidOperation:
            excluded["malformed"] += 1
            continue
        line_id = "ret_" + hashlib.sha256(f"{dataset_digest}:{sheet_name}:{row_ordinal}".encode("utf-8")).hexdigest()[:20]
        sel_hash = hashlib.sha256(line_id.encode("utf-8")).hexdigest()
        inv_group = hashlib.sha256(f"{dataset_digest}:inv:{inv}".encode("utf-8")).hexdigest()[:12]
        canonical_payload = json.dumps(
            {"stockCode": sku, "quantity": qty_i, "unitPriceGbp": unit_price_gbp},
            separators=(",", ":"),
        )
        accepted.append(
            {
                "lineId": line_id,
                "selectionHash": sel_hash,
                "invoiceGroup": inv_group,
                "stockCode": sku,
                "quantity": qty_i,
                "unitPriceGbp": unit_price_gbp,
                "canonicalPayload": canonical_payload,
                "rowOrdinal": row_ordinal,
            }
        )

    accepted.sort(key=lambda x: x["selectionHash"])
    selected: list[dict] = []
    seen_groups: set[str] = set()
    for item in accepted:
        if item["invoiceGroup"] in seen_groups:
            continue
        seen_groups.add(item["invoiceGroup"])
        selected.append({**item, "lineAlias": f"L-{len(selected) + 1:04d}"})
        if len(selected) == 5:
            break

    if len(selected) < 5:
        raise RuntimeError(f"Blocked: found only {len(selected)} distinct invoice groups")

    return {
        "schemaVersion": "v1",
        "source": {
            "citation": "Chen, D. (2015), Online Retail, UCI Machine Learning Repository",
            "doi": UCI_DOI,
            "license": UCI_LICENSE,
            "landingUrl": UCI_LANDING_URL,
            "archiveUrl": UCI_ARCHIVE_URL,
        },
        "retrievedAtUtc": datetime.now(timezone.utc).isoformat(),
        "datasetDigest": dataset_digest,
        "sheetName": sheet_name,
        "totalInputRows": len(rows),
        "acceptedCount": len(accepted),
        "excludedCounts": excluded,
        "selectedLines": selected,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Ingest and verify UCI Online Retail dataset")
    parser.add_argument("--cache-dir", default=str(FIXTURE_DIR))
    parser.add_argument("--manifest", default=str(FIXTURE_DIR / "manifest.json"))
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()

    cache_dir = Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    zip_path = cache_dir / "online_retail.zip"
    manifest_path = Path(args.manifest)

    if args.verify_only:
        if not manifest_path.is_file():
            print(json.dumps({"ok": False, "error": "MANIFEST_NOT_FOUND"}))
            return 2
        m = json.loads(manifest_path.read_text(encoding="utf-8"))
        total_excl = sum(m["excludedCounts"].values())
        ok = (
            m["totalInputRows"] == m["acceptedCount"] + total_excl
            and len(m["selectedLines"]) == 5
        )
        print(json.dumps({"ok": ok, "datasetDigest": m["datasetDigest"], "totalInputRows": m["totalInputRows"], "acceptedCount": m["acceptedCount"]}))
        return 0 if ok else 3

    if not zip_path.is_file():
        req = urllib.request.Request(UCI_ARCHIVE_URL, headers={"User-Agent": "TwinCut-Verifier/1.0"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            zip_bytes = resp.read()
        zip_path.write_bytes(zip_bytes)
    else:
        zip_bytes = zip_path.read_bytes()

    archive_sha256 = hashlib.sha256(zip_bytes).hexdigest()
    if manifest_path.is_file():
        prev = json.loads(manifest_path.read_text(encoding="utf-8"))
        if prev.get("archiveSha256") and prev["archiveSha256"] != archive_sha256:
            print(json.dumps({"ok": False, "error": "DIGEST_DRIFT_DETECTED"}))
            return 3

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        xlsx_name = next(n for n in zf.namelist() if n.lower().endswith(".xlsx"))
        xlsx_bytes = zf.read(xlsx_name)

    dataset_digest = hashlib.sha256(xlsx_bytes).hexdigest()
    sheet_name, rows = parse_xlsx_rows(xlsx_bytes)
    manifest = select_lines(rows, dataset_digest, sheet_name)
    manifest["archiveSha256"] = archive_sha256
    manifest["archiveBytes"] = len(zip_bytes)
    manifest["resourceName"] = xlsx_name

    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "datasetDigest": dataset_digest, "totalInputRows": manifest["totalInputRows"], "acceptedCount": manifest["acceptedCount"], "selectedAliases": [l["lineAlias"] for l in manifest["selectedLines"]]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
