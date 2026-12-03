# Vendored libraries (self-hosted, pinned)

Served by the app itself so no third-party CDN can change the code that runs (DIR-005 / C4).
Fetched with `npm pack` from the npm registry (integrity checked by npm), copied unchanged.
Do not edit these files; to upgrade, pack the new version and replace the folder.

| File | Package | Bytes | SHA-256 |
|---|---|---|---|
| `tesseract-5.1.1/tesseract.min.js` | tesseract.js@5.1.1 `dist/` | 66,695 | `a8e29918d098b2b06e1012bdaeffb4aec0445c5d5654709023e0bd1f442a80e8` |
| `tesseract-5.1.1/worker.min.js` | tesseract.js@5.1.1 `dist/` | 123,724 | `aca1229639fc9907d86f96e825955a2b7c5716d17f3bc3acd71f9c7ab66181fc` |
| `tesseract-5.1.1/core/tesseract-core-simd-lstm.wasm.js` | tesseract.js-core@5.1.1 | 3,938,657 | `ce20eda9533cbed1e6c2b4276fbae1e0adc61b6754b5513084be601787b457cf` |
| `tesseract-5.1.1/core/tesseract-core-lstm.wasm.js` | tesseract.js-core@5.1.1 (no-SIMD fallback) | 3,938,277 | `8f04aa0cc81e7bde33f80e92fa01a7a665f0b4884d098acf5de9c7104a11dfaa` |
| `tesseract-5.1.1/lang/eng.traineddata.gz` | @tesseract.js-data/eng@1.0.0 `4.0.0_best_int/` | 2,952,873 | `45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91` |
| `pdfjs-3.11.174/pdf.min.js` | pdfjs-dist@3.11.174 `build/` | 320,004 | `5b5799e6f8c680663207ac5b42ee14eed2a406fa7af48f50c154f0c0b1566946` |
| `pdfjs-3.11.174/pdf.worker.min.js` | pdfjs-dist@3.11.174 `build/` | 1,087,212 | `feabdf309770ed24bba31a5467836cdc8cf639c705af27d52b585b041bb8527b` |

These are the same files the app used to load from jsDelivr / cdnjs (`tesseract.js@5.1.1`, core `v5.1.1`,
`@tesseract.js-data/eng/4.0.0_best_int`, `pdf.js/3.11.174`). Licences: Apache-2.0 (see `LICENSE` files).

`js/ocr.js` points Tesseract at these paths (`workerPath`, `corePath`, `langPath`, `workerBlobURL: false`) and
pdf.js at `pdf.worker.min.js`. They are not in the service worker's install list (that would add ~12 MB to every
install); the service worker caches them the first time OCR is used, like any other file of the app.
`.gitattributes` marks this folder `-text` so line endings are never rewritten.
