# Approved 328-task-unit roadmap

- Status: Prospective execution authority from Day 5
- Historical treatment: Days 1–4 remain completed and are not rerun or rewritten
- Supersession: The earlier 316-task plan is superseded prospectively only

## Phase schedule

| Phase | Inclusive days | Units |
|---|---:|---:|
| Foundation & Modular Product Alignment | 1–13 | 13 |
| Accounting Core & Reliable Trial Balance | 14–91 | 78 |
| Financial Statement Preparation & Reporting | 92–121 | 30 |
| Financial Projection & Scenario Modelling | 122–139 | 18 |
| Practice & Task Management | 140–191 | 52 |
| OCR Company Document Preparation | 192–206 | 15 |
| Android & Mobile Data Capture | 207–258 | 52 |
| Accounting & Android Closure | 259–262 | 4 |
| Formal Integration/Compilation | 263–286 | 24 |
| Selective Deployment & Product Packaging | 287–298 | 12 |
| Stabilization & Production | 299–328 | 30 |
| **Total** | **1–328** | **328** |

The inclusive calculation is `13 + 78 + 30 + 18 + 52 + 15 + 52 + 4 + 24 + 12 + 30 = 328`. Ranges are contiguous and non-overlapping.

## Sequence and gates

The dependency order is Common Core → Accounting → Financial Reporting → Projection → Practice → Company Documents/OCR → Mobile → Integration → Selective Deployment → Stabilization. Earlier architecture and representative sample work may occur before implementation, but dependent business logic waits for a stable prerequisite.

Days 287–298 implement selective deployment and packaging principles recorded in [ADR-004](./ADR-004-modular-commercial-product-strategy.md). Day 5 documents them only.

Development-continuity checkpoints are required at every task-day boundary. They are not production backups. The roadmap’s later production backup, retention, disaster-recovery and restore work includes the specific controls scheduled for Days 297 and 326 and remains mandatory.

Performance validation remains part of the 328-task-unit roadmap within Stabilization & Production task units 323–324. Task unit 323 covers load/performance validation of Practice search/dashboard and Android synchronization/upload under realistic connectivity. Task unit 324 covers accounting reports, financial outputs, voucher concurrency, OCR, company-document generation and bank-statement processing. Validation includes agreed response targets, concurrency and data-integrity protection, retry behaviour and duplicate-action prevention where applicable. Performance results and any required optimization must be evidenced before final production acceptance; this roadmap does not claim that performance testing is already implemented or complete.

## Historical boundary

Days 1–4 retain their original approved scope, commits, ADRs and evidence. Day 5 expands only future architecture. Nothing in this roadmap reclassifies or invalidates completed work.
