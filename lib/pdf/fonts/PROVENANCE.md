# PDF fonts: provenance and licence

Vendored by V2-10 plan 10-05 (forward-fix F-1: the receipt PDF needs a font with ₹ U+20B9 and the minus sign U+2212; the standard PDF fonts have
neither). No npm dependency was added. Registered by `lib/pdf/fonts.ts` for `@react-pdf/renderer`.

| File | Bytes | SHA-256 | Source |
|---|---|---|---|
| `IBMPlexSans-Regular.woff` | 87,508 | `b731cf56514a4bd711ab2f9acf641f9311707f4386772eb306d25c2b29b73b1a` | npm tarball `ibm-plex-sans-1.1.0.tgz`, `fonts/complete/woff/` |
| `IBMPlexSans-SemiBold.woff` | 92,244 | `fff45f420f0d026b4a39f99b3bfc47dfc06561c598c8db825cfce5fd706bda7a` | npm tarball `ibm-plex-sans-1.1.0.tgz`, `fonts/complete/woff/` |
| `IBMPlexSans-OFL.txt` | 4,456 | (copy of `.planning/sketches/themes/fonts/OFL.txt`) | the IBM Plex packages' licence file |

- Typeface: IBM Plex Sans by IBM Corp., <https://github.com/IBM/plex>. Static fonts (not variable: the PDF renderer draws one instance per weight).
- Files: unmodified, from the npm tarball `ibm-plex-sans-1.1.0.tgz` of `@ibm/plex-sans` (`fonts/complete/woff/`), fetched 2026-12-19 with `npm pack`
  (not added to package.json); tarball sha256 `c3818979c2a2c82927ea3e7c485e389a18de0b7462887dd4f7acc9a525568962`, the same tarball recorded in
  `.planning/sketches/themes/fonts/PROVENANCE.txt`.
- CLQ-26 (2026-12-19): the WOFF2 files of the same tarball were replaced by these WOFF 1.0 files. fontkit subsets WOFF2 into an embedded font without
  outlines, so the receipt PDF printed invisible text (blank page). Do not switch back to WOFF2; `tests/billing/receipt-content.spec.ts` would fail.
- Licence: SIL Open Font License 1.1, Reserved Font Name "Plex". The files are distributed unmodified under their own name, as the OFL allows; the
  licence text travels with them (`IBMPlexSans-OFL.txt`).
- Glyph coverage checked with fontkit (2026-11-28): ₹ (U+20B9) and − (U+2212) present in both weights.
