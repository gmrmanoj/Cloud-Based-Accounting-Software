# Architecture-controlled manuals and registers

- Owner: Repository owner delegates each register to the named architectural owner
- Status: Register catalogue only; specialist contents are created at their approved maturity gate

| Register/manual | Owner | Planned lifecycle | Current status | Planned range/maturity |
|---|---|---|---|---|
| Master Architecture and Scope | Platform architecture owner | Decision → review → ADR-controlled revision | Started by Day 5 | Days 1–13; maintained thereafter |
| Common Core and Module Entitlement | Common Core architecture owner | Design → implement → package validation | WP-001 tenant/authentication and WP-002 organization/RBAC implemented; entitlement not implemented | WP-001/WP-002; entitlement Days 287–298 |
| Accounting and TB Integrity | Accounting architecture owner | Design → implementation → reconciliation → close | Boundary only | Days 14–91 |
| Financial Statement Preparation | Financial Reporting architecture owner | Samples → mappings → adjustments → approval/finalization | Boundary only | Days 92–121 |
| Financial Projection and Scenario | Financial Projection architecture owner | Samples → assumptions → deterministic model → sensitivity approval | Boundary only | Days 122–139 |
| OCR Company Document Preparation | Company Documents and OCR architecture owner | Template → extraction → human verification → versioned output | Boundary only | Days 192–206 |
| Data Dictionary and Ownership | Data governance owner | Register → field-level elaboration → compatibility review | Architecture register started | All phases |
| API and Integration Contracts | Contract governance owner | Propose → version → implement → compatibility/deprecation | Frozen authentication/context `v1` implemented by WP-001; bounded administration/RBAC `v1` implemented by WP-002; domain contracts deferred | WP-001 onward; integration Days 263–286 |
| Permissions and Approval Matrix | Security architecture owner | Threat/role design → implementation → access review | WP-002 Common 21-key catalogue, protected mappings and delegation implemented; domain matrices deferred | WP-002 then each domain |
| Audit Event Catalogue | Audit governance owner | Define → implement → retention/verification | Frozen authentication/context catalogue persisted by WP-001; separate Common administration catalogue persisted by WP-002; domain catalogues deferred | WP-001/WP-002 and each domain phase |
| Validation and Reconciliation | Validation governance owner | Rules → fixtures → automated acceptance → operational evidence | Gate identified | Accounting onward |
| Sample, Template and Version | Sample and template governance owner | Representative sample approval → version control → regression gate | Gate identified; no specialist samples invented | Reporting, Projection and OCR phases |
| Testing and Acceptance | Quality governance owner | Plan → automated/manual evidence → release regression | Existing repository verification applies | Every task day |
| Deployment, Backup and Recovery | Platform operations owner | Profile design → deployment → backup/restore drills | Local foundation exists; production work deferred | Days 287–298 and 299–328, including 297/326 |
| Development Continuity and Handoff | Repository continuity owner | End-of-day checkpoint → isolated restore → handoff → retention | Policy established Day 5 | Every task day |

## Governance rules

- Register owners record decisions, lifecycle status and task/maturity range. A listed register is not evidence that specialist content has been implemented.
- Changes affecting established boundaries require an ADR. Common cannot depend on a business domain; no domain may duplicate a shared master.
- Approval matrices distinguish module entitlement from user permission. Both deny by default.
- Testing registers retain positive and negative evidence, including bundle composition, tenant boundaries, read-only downstream contracts and cleanup/restore behavior.

## Sample and template gates

Approved representative samples control later presentation and specialist implementation. Financial-statement samples, projection input/output samples, legal-document templates and representative OCR source documents each require their scheduled gate.

English and Nepali content remains Unicode. Kokila may be an available presentation font, but Kokila and every other font must never be used as a legacy data encoding.
