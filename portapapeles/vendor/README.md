# Librerías incluidas (sin CDN; CSP script-src 'self')

| Archivo | Origen | Versión | Licencia |
|---|---|---|---|
| zxing-reader.js, zxing_reader.wasm | npm zxing-wasm (dist/iife/reader, zxing-cpp) | 2.2.4 | MIT (zxing-wasm) / Apache-2.0 (zxing-cpp) |
| ocr/tesseract.min.js, ocr/worker.min.js | npm tesseract.js | 5.1.1 | Apache-2.0 |
| ocr/tesseract-core-*-lstm.wasm.js | npm tesseract.js-core | 5.1.1 | Apache-2.0 |
| ocr/eng.traineddata.gz | npm @tesseract.js-data/eng (4.0.0_best_int, tessdata_best de Google) | 1.0.0 | Apache-2.0 (tessdata) / MIT (paquete) |

Se quitaron solo las líneas `//# sourceMappingURL`. SHA-256:

```
a8ed89e52eae415285e54abc555fa1bcd5bdfcc7d4d586a2f85a88669b7c66aa  zxing-reader.js
85d46f55d7c86a4d09bb04273367408b19c324f582d040d018aecb25a9a82942  zxing_reader.wasm
8f04aa0cc81e7bde33f80e92fa01a7a665f0b4884d098acf5de9c7104a11dfaa  ocr/tesseract-core-lstm.wasm.js
ce20eda9533cbed1e6c2b4276fbae1e0adc61b6754b5513084be601787b457cf  ocr/tesseract-core-simd-lstm.wasm.js
ed5af9d144dd7acd19918367d28b786483f1a666bf87848aebde41781b5f0161  ocr/tesseract.min.js
d7b79c3abf643ec51e9f2111edce2e48c25eadf395d89d7e914c1abe38975b29  ocr/worker.min.js
45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91  ocr/eng.traineddata.gz
```
