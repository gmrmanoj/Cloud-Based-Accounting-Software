# Day 1 requirement-to-test traceability

| Requirement | Evidence/test |
|---|---|
| One shared foundation, two tracks | `module-ownership-matrix.md`; `boundaries.test.mjs` |
| No cross-domain or Common reverse imports | `boundaries.test.mjs` |
| Web/mobile do not access PostgreSQL | `boundaries.test.mjs` |
| Contracts contain no implementation logic | `boundaries.test.mjs` |
| `/api/v1` skeleton and shared conventions | `platform.openapi.json`; `openapi.test.mjs` |
| Client upload has no ledger effect | `accounting-invariants.md`; `invariants.test.mjs` |
| Client correction cannot modify financial data | `accounting-invariants.md`; `invariants.test.mjs` |
| Opening/fair-value rules remain Accounting-owned | `accounting-invariants.md`; `invariants.test.mjs` |

