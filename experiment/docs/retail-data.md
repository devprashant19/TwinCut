# UCI Online Retail Replay Dataset (`retail-v1`)

## Source Attribution
- **Dataset**: Chen, D. (2015). *Online Retail*. UCI Machine Learning Repository.
- **DOI**: `10.24432/C5BW33`
- **License**: Creative Commons Attribution 4.0 International (CC BY 4.0) — https://creativecommons.org/licenses/by/4.0/
- **Landing page**: https://archive.ics.uci.edu/dataset/352/online+retail

## Filtering, Redaction & Deterministic Selection
To evaluate TwinCut's recovery semantics on real historical retail transactions without retaining customer metadata or free-text descriptions:
1. Only `InvoiceNo`, `StockCode`, `Quantity`, and `UnitPrice` are read from `Online Retail.xlsx` (`541,909` total rows). All customer/description/country columns are ignored and the raw workbook is never committed or uploaded.
2. Excluded rows are counted once in strict order: `missing` -> `malformed` -> `cancelled` (`InvoiceNo` starting with `C`/`c`, `9,288` rows) -> `nonpositive` (`Quantity <= 0` or `UnitPrice <= 0`, `2,517` rows) -> `nonfinite`. Remaining accepted lines: `530,104`.
3. IEEE-754 XML float representation artifacts (e.g., `2.5499999999999998`) are normalized to exact decimal GBP strings (`2.55`).
4. Each accepted line receives a stable `lineId` (`ret_` + SHA-256 prefix of `datasetDigest:sheetName:rowOrdinal`) and a pseudonymous `invoiceGroup` hash (`sha256(datasetDigest:inv:InvoiceNo)`).
5. Accepted lines are sorted by `sha256(lineId)` ascending, and the first five distinct `invoiceGroup`s (one line each) are pinned as `L-0001` through `L-0005` in `experiment/fixtures/retail-v1/manifest.json`.
6. Replay values represent controlled synthetic recovery trials and never real financial losses or production fulfillment actions.
