# PDF fonts: provenance and licence

Vendored by V2-10 plan 10-05 (forward-fix F-1: the receipt PDF needs a font with ₹ U+20B9 and the minus sign U+2212; the standard PDF fonts have
neither). No npm dependency was added. Registered by `lib/pdf/fonts.ts` for `@react-pdf/renderer`.

| File | Bytes | SHA-256 | Source |
|---|---|---|---|
| `IBMPlexSans-Regular.woff2` | 63,020 | `ba711a3085ff9f27440b6b9c4550cfc47c97bf36591d5da958b975bb3add8c1a` | `.planning/sketches/themes/fonts/IBMPlexSans-Regular.woff2` |
| `IBMPlexSans-SemiBold.woff2` | 67,060 | `f78048030eab62e860efa39a0df79e2e5581bf122eb95b9bc42c0b8a4988d205` | `.planning/sketches/themes/fonts/IBMPlexSans-SemiBold.woff2` |
| `IBMPlexSans-OFL.txt` | 4,456 | (copy of `.planning/sketches/themes/fonts/OFL.txt`) | the IBM Plex packages' licence file |

- Typeface: IBM Plex Sans by IBM Corp., <https://github.com/IBM/plex>. Static fonts (not variable: the PDF renderer draws one instance per weight).
- Files: unmodified, from the npm tarball `ibm-plex-sans-1.1.0.tgz` (`fonts/complete/woff2/`), as recorded in
  `.planning/sketches/themes/fonts/PROVENANCE.txt` (tarball sha256 `c3818979c2a2c82927ea3e7c485e389a18de0b7462887dd4f7acc9a525568962`).
- Licence: SIL Open Font License 1.1, Reserved Font Name "Plex". The files are distributed unmodified under their own name, as the OFL allows; the
  licence text travels with them (`IBMPlexSans-OFL.txt`).
- Glyph coverage checked with fontkit (2026-11-28): ₹ (U+20B9) and − (U+2212) present in both weights.
