# Day 1 — Integrated Platform Architecture Freeze

**Project:** Cloud Based Accounting Software  
**Date:** 2026-08-09  
**Status:** Approved and frozen — Architecture Baseline v1  
**Decision horizon:** Shared foundation and track integration contracts  

## 1. Decisions required from the owner today

Only the following decisions require owner judgment. The recommended choices are already reflected in this specification, so approval can be given in one response.

| Decision | Recommended freeze | Why it matters |
|---|---|---|
| Platform tenancy | One platform; every business record belongs to an `organization_id`; a CA firm and each client entity are organizations connected through an explicit service relationship | Supports both internal practice work and client accounting without duplicating identity or client data |
| Client model | `client_profile` extends an organization; never create a separate client identity/master | A client can later log in, maintain books, own branches/FYs, and still be managed by the practice |
| Client access channel | Add one Client Portal experience over Common, Practice and Accounting APIs; it owns no duplicate client, communication-document, bill, bank-statement or ledger master | Clients can collaborate and supply source evidence without becoming accounting data-entry users |
| Mobile position | Track C is a delivery/capture channel, not a data-owning domain | Prevents a second staff/client/document/voucher system |
| Financial posting ownership | Only Accounting owns voucher validation, numbering, posting, ledger effects, reversal and period locks | Protects accounting integrity |
| Opening balances | Permit authorized internal users to enter ledger and inventory opening balances through controlled opening batches/vouchers, followed by validation and approval | Supports implementation and migration without direct ledger or stock-table writes |
| Fair-value adjustments | Permit authorized internal users to record a valuation measurement; after internal approval, Accounting may automatically generate and post the configured adjustment voucher | Preserves human approval while allowing reliable ledger automation |
| Document ownership | Common owns file metadata, versions, access, retention and storage; domains own typed links to business records | One document store without losing domain meaning |
| Approval engine | Common provides reusable workflow primitives; each domain owns its approval policy and state transitions | Reuse without placing accounting rules in Common |
| Offline mobile scope for first release | Capture drafts offline; posting/approval requires server connection | Controls duplicate posting and stale master risks |
| Location tracking scope | Event-based check-in/check-out and visit evidence with consent; no continuous background tracking in the first release | Lower privacy, battery and operational risk |
| Architecture style | Modular monolith in one monorepo, one API deployment initially, PostgreSQL with explicit schemas/module boundaries | Faster for one owner/developer while preserving later extraction paths |
| API contract | Versioned REST JSON (`/api/v1`) plus OpenAPI; event outbox for cross-module side effects | Stable Android/web integration and reliable notifications/audit |

### Owner timebox — maximum three hours

1. **45 minutes:** Approve or amend the architecture decisions above.
2. **45 minutes:** Confirm the organization/client relationship using three real examples: the CA firm, one normal audit/tax client, and one client that will use Accounting directly.
3. **45 minutes:** Approve the initial role matrix and mobile privacy/offline boundaries.
4. **30 minutes:** Review the module ownership and forbidden dependencies.
5. **15 minutes:** Record approval, unresolved questions and effective version (`Architecture Baseline v1`).

No UI design, database column-by-column review, cloud vendor decision, or detailed accounting workflow design is required from the owner today.

## 2. Architecture decision

Build **one cloud-native, browser-based platform in one monorepo**. The initial backend is a modular monolith with one PostgreSQL cluster and one object-storage abstraction. Modules are separated in code, database schemas, permissions and API ownership. Deployment may be split later without changing public contracts.

The platform has exactly two bounded domain tracks—**Practice** and **Accounting**—over one **Common** foundation. Common is not a third business track: it owns shared platform capabilities and contracts used by both tracks. No track or delivery channel may introduce a duplicate identity, organization, user/staff, client, branch/FY, document, notification, activity/audit, search or API foundation.

```mermaid
flowchart TD
    W["Web application"] --> API["Versioned platform API"]
    CP["Client Portal"] --> API
    M["Android capture app"] --> API
    API --> C["Common foundation"]
    API --> P["Practice domain"]
    API --> A["Accounting domain"]
    P --> C
    A --> C
```

The Client Portal and Android app consume Common, Practice and Accounting application services through the platform API. Neither connects directly to the database or owns an independent business-data domain. The Client Portal is a restricted role-based experience, not a separate client master or accounting system.

## 3. Monorepo baseline

```text
platform/
  apps/
    web/                    # Browser UI shell and domain routes
    client-portal/          # Restricted client collaboration experience
    android/                # Native Android capture client
    api/                    # Composition root, HTTP API, workers
  packages/
    common-domain/          # Shared business primitives and policies
    common-application/     # Auth, org, users, RBAC, documents, audit, etc.
    common-contracts/       # OpenAPI models, events, IDs, error envelope
    practice-domain/        # Engagements, tasks, assignments, deadlines
    practice-application/
    accounting-domain/      # Books, vouchers, ledgers, inventory, posting
    accounting-application/
    ui-kit/                 # Shared accessible UI components
    test-kit/               # Factories, permission and contract harnesses
  database/
    migrations/
      common/
      practice/
      accounting/
    seeds/
  docs/
    architecture/
    api/
    decisions/
  infra/                    # Portable deployment definitions
```

Package names are conceptual and may be adapted to the selected language/framework. Dependency direction is mandatory:

- Apps may depend on contracts and application packages.
- Practice and Accounting may depend on Common contracts/application interfaces.
- Common must not import Practice or Accounting.
- Practice must not import Accounting internals, and Accounting must not import Practice internals.
- Cross-domain actions use public application interfaces or versioned events, never direct table writes.
- Android and web never implement authoritative business rules that are absent from the server.

## 4. Ownership boundaries

| Capability/data | System of record | Consumers | Explicit prohibition |
|---|---|---|---|
| Login, MFA, sessions, password/security policy | Common | All tracks | No domain-specific login tables |
| Organizations, service relationships, memberships | Common | Practice, Accounting, Android | No separate practice company/accounting company tables |
| Users, staff profiles and invitations | Common | All tracks | No mobile employee master |
| Roles, permissions and scoped grants | Common | All tracks | Domains may define permission keys but not separate RBAC engines |
| Client master/profile | Common | Practice, Accounting | No duplicate client record; domain extensions reference `client_org_id` |
| Client portal access, invitations and consent | Common | Client Portal, Practice, Accounting | Portal identity reuses platform user/membership/RBAC; no portal user master |
| Branch and fiscal-year references | Common | Both domains | Domain-specific settings may extend, not copy, the reference |
| Documents/files, versions, hashes, access policy | Common | Both domains, Android | No file blobs or second document metadata store in domains |
| Signed-document evidence and signature status | Common document/signature service | Client Portal, Practice, Accounting | A signed copy is a retained version/evidence record; domains reference it rather than copy it |
| Notifications/preferences/delivery log | Common | Both domains | Domains request notifications; they do not send independently |
| Activity feed and immutable audit evidence | Common | All tracks | No silent update/delete and no mobile-only audit log |
| Search index and dashboard composition | Common platform service | Both domains | Domains publish/search projections; Common does not own domain truth |
| Engagements, services, assignments, tasks, deadlines, timesheets | Practice | Common dashboard, Android | Practice cannot post accounting entries |
| Client communications, information requests and correction-request workflow | Practice | Client Portal, Common activity/notifications, Accounting through contracts | Client messages cannot mutate domain records; a correction request is not an accounting entry or approval |
| Chart of accounts, books, vouchers, ledgers, inventory, tax/accounting periods, posting | Accounting | Common dashboard, Android capture | No other module may alter ledger effects |
| Accounting bill/invoice and bank-statement interpretation, opening balances and fair-value adjustments | Accounting | Client Portal read/capture views, authorized staff | Clients may submit evidence/descriptions and request correction, but cannot create entries, alter accounting data, approve or post |
| Capture batch, device metadata, sync status | Common capture service | Android, receiving domain | It is transport evidence, not a second voucher/task/document record |

### Organization and client model

- `organization`: a legal/business or practice entity within the platform.
- `organization_relationship`: directional relationship such as `PROVIDES_SERVICE_TO`, with dates and status.
- `client_profile`: optional extension of the client organization containing practice-facing classification, manager, risk/category and service metadata.
- `membership`: links a user to an organization with status and default role(s).
- `access_grant`: grants a user/team scoped access to a related client organization, branch, FY and domain.
- A person has one platform identity and may hold multiple memberships/grants.
- The same organization can be a Practice client and an Accounting tenant without duplication.

### Client Portal boundary

- The Client Portal is a web/mobile-responsive delivery channel for a client organization's authorized users.
- It may show permission-filtered communications, requests, signed documents, issued professional-service bills, client accounting source documents, and approved/posted Accounting read models.
- A client user may upload a bill/invoice, bank statement or supporting file and add a description, statement-period metadata and comments. This creates a Common capture/document plus a Practice information response or Accounting source-submission record; it does **not** create a voucher, ledger entry, inventory transaction or bank reconciliation entry.
- A client may submit a correction request against an eligible communication, document link, bill/source submission or displayed Accounting record. The original record remains unchanged while the request is pending.
- Only an authorized internal team member may accept, reject or return the request. Acceptance authorizes the responsible domain workflow; it does not itself bypass Accounting validation, maker-checker rules, period locks or posting approval.
- Client users can never approve/post vouchers, set opening balances, enter fair values, alter chart-of-account or inventory masters, reverse entries, unlock periods, or overwrite signed/final documents.

## 5. Shared integration contracts

### 5.1 Identity and scope context

Every authenticated request resolves a trusted server-side context:

```text
actor_user_id
active_organization_id
acting_membership_id
client_organization_id? 
branch_id?
fiscal_year_id?
granted_permission_set
correlation_id
device_id? (mobile only)
```

Client-supplied organization, client, branch or FY IDs are never trusted without authorization checks. Cross-tenant references are rejected.

### 5.2 Identifier and time contract

- Globally unique, opaque IDs (UUIDv7 or equivalent) for externally referenced records.
- Server timestamps stored in UTC; organization timezone retained for display and business-date rules. Default may be `Asia/Kathmandu` but must be configurable.
- Accounting `transaction_date`/`voucher_date` is a local business date, separate from creation timestamp.
- Monetary amounts use decimal/numeric types, never binary floating point. Currency is explicit; NPR is a default, not a hard-coded assumption.
- Optimistic concurrency uses `version`/ETag on mutable aggregates.

### 5.3 API contract

- Base path: `/api/v1`.
- OpenAPI is the canonical external contract for web and Android clients.
- Standard response pagination, filtering, sorting and field-error format.
- Mutating mobile endpoints accept an `Idempotency-Key`; replay returns the original result.
- Error envelope includes `code`, safe `message`, `field_errors`, `correlation_id` and retryability.
- Breaking contract changes require `/api/v2` or a formally approved compatibility window.

Representative endpoints:

| Owner | Endpoint family | Purpose |
|---|---|---|
| Common | `/auth`, `/organizations`, `/memberships`, `/users`, `/roles`, `/grants` | Identity and access |
| Common | `/clients`, `/branches`, `/fiscal-years` | Shared references |
| Common | `/documents`, `/document-links`, `/notifications`, `/activity`, `/search` | Shared platform services |
| Common | `/capture-batches`, `/sync` | Android ingestion and reconciliation |
| Practice | `/engagements`, `/tasks`, `/assignments`, `/deadlines`, `/timesheets` | Practice workflows |
| Accounting | `/books`, `/accounts`, `/vouchers`, `/voucher-drafts`, `/ledgers`, `/inventory` | Accounting workflows |

Client Portal contract endpoints use the same domain APIs with client-scoped policies and purpose-built read models:

| Owner | Endpoint family | Client capability |
|---|---|---|
| Common | `/portal/context`, `/portal/documents`, `/portal/uploads` | Own profile/context; view authorized documents; upload source evidence |
| Practice | `/portal/communications`, `/portal/information-requests`, `/portal/correction-requests` | View/respond to communication, supply information and request correction |
| Accounting | `/portal/accounting-bills`, `/portal/accounting-records` | Read only explicitly exposed bill/record summaries; no mutation endpoint |
| Accounting | `/source-submissions`, `/bank-statement-submissions` | Receive client evidence/description into a review queue, never directly into books |

No general Accounting create/update endpoint is exposed to a `CLIENT_USER`. Authorization is enforced server-side even if a client crafts a direct API request.

### 5.4 Document contract

Common owns `document`, `document_version`, storage key, content hash, MIME/type validation, malware-scan state, retention status and access classification. A domain creates a typed `document_link` containing:

```text
document_id
owner_domain: PRACTICE | ACCOUNTING | COMMON
entity_type
entity_id
relationship_type
organization_id
branch_id?
fiscal_year_id?
```

A bill scanned on Android is first a Common capture/document. When Accounting accepts it, Accounting creates a voucher draft and links the same document; it must not copy the file. Bank statements use the same rule. Versions are retained; replacing a file creates a version, not an overwrite.

Signed documents retain the unsigned/original version, signed version, signatory identity or declared external-signature evidence, signature time/status, verification metadata and audit chain. A client may view/download only documents explicitly released to that client. Uploading a new file never silently replaces a signed/final version.

### 5.5 Workflow contract

Common provides workflow definitions, steps, assignments, comments, decisions and escalation primitives. Domain policy remains authoritative:

- Practice defines task/engagement status transitions.
- Accounting defines voucher draft, submitted, approved, posted, rejected, reversed and cancelled semantics.
- A generic workflow decision cannot bypass Accounting posting checks or period locks.
- Client correction requests use `SUBMITTED`, `UNDER_REVIEW`, `NEEDS_CLIENT_INFO`, `ACCEPTED`, `REJECTED`, `IMPLEMENTED` and `CLOSED`. Only internal roles can move a request to `ACCEPTED`, `REJECTED`, `IMPLEMENTED` or `CLOSED`.

### 5.6 Events and reliable side effects

Use a transactional outbox. Domain commits and event recording occur in one database transaction; workers deliver notifications, activity projections, search indexing and dashboard updates.

Initial event envelope:

```text
event_id, event_type, schema_version, occurred_at,
producer, organization_id, actor_user_id,
aggregate_type, aggregate_id, correlation_id, payload
```

Initial events include `ClientActivated`, `PortalAccessGranted`, `DocumentUploaded`, `DocumentReleasedToClient`, `DocumentSigned`, `DocumentLinked`, `ClientCommunicationSent`, `CorrectionRequested`, `CorrectionRequestAccepted`, `CorrectionRequestRejected`, `TaskAssigned`, `TaskCompleted`, `SourceSubmissionReceived`, `VoucherDraftCreated`, `VoucherSubmitted`, `VoucherApproved`, `VoucherPosted`, `VoucherRejected`, `OpeningBalanceBatchSubmitted`, `OpeningBalanceBatchPosted`, `FairValueMeasurementSubmitted`, `FairValueMeasurementApproved`, `FairValueAdjustmentPosted`, `CaptureBatchReceived` and `CaptureBatchReconciled`. Consumers must be idempotent.

## 6. Data changes for the foundation

### Common schema

- `users`, `user_credentials`, `mfa_methods`, `sessions`, `devices`
- `organizations`, `organization_relationships`, `memberships`, `staff_profiles`
- `roles`, `permissions`, `role_permissions`, `membership_roles`, `access_grants`
- `client_profiles`, `branches`, `fiscal_years`
- `documents`, `document_versions`, `document_links`, `document_access_rules`
- `workflow_definitions`, `workflow_instances`, `workflow_steps`, `workflow_decisions`
- `notifications`, `notification_preferences`, `notification_deliveries`
- `activity_events`, `audit_events`, `outbox_events`, `inbox_receipts`
- `capture_batches`, `capture_items`, `sync_checkpoints`
- `portal_access_policies`, `document_releases`, `document_signature_evidence`

### Practice schema

- `engagements`, `engagement_services`, `tasks`, `task_dependencies`
- `assignments`, `deadlines`, `timesheets`, `practice_comments`
- `client_communications`, `information_requests`, `information_responses`, `correction_requests`, `correction_request_decisions`
- All roots include `organization_id` and relevant `client_organization_id`; they reference Common IDs but own their lifecycle.

### Accounting schema

- `accounting_books`, `accounting_settings`, `chart_of_accounts`
- `voucher_headers`, `voucher_lines`, `voucher_approvals`, `voucher_sequences`
- `ledger_entries`, `accounting_periods`, `inventory_*` domain tables
- `source_submissions`, `bank_statement_submissions`, `opening_balance_batches`, `opening_ledger_lines`, `opening_inventory_lines`
- `fair_value_measurements`, `fair_value_adjustment_rules`, `fair_value_adjustment_links`
- Accounting tables reference Common organization, branch, FY, user and document IDs. Ledger entries are produced only by the Accounting posting service.

### Mandatory persistence controls

- Foreign keys where modules share the same database and lifecycle permits them.
- Unique constraints for organization codes, membership uniqueness, document hashes as appropriate, and voucher numbering within its approved scope.
- Row-level tenant filtering enforced in repository/application boundaries; PostgreSQL RLS may be added as defence in depth after tests are mature.
- Soft deletion only where legally and operationally appropriate. Posted accounting/audit evidence is reversed or superseded, never physically deleted through normal APIs.
- Audit events are append-only and separately permissioned.

## 7. UI changes

### Shared web shell

- One login, MFA, organization/client switcher and active branch/FY context.
- One navigation shell with permission-filtered Practice and Accounting sections.
- Shared global search, notification centre, activity panel, document viewer/uploader and dashboard frame.
- Persistent visible context showing active organization/client, branch and FY to reduce cross-client posting errors.
- Context switching warns about unsaved changes and never silently carries a draft to another client.

### Practice UI

- Client workspace uses the Common client identity.
- Engagement/task screens link shared documents and show authorized Accounting references only through defined read models.

### Accounting UI

- Voucher entry uses Common client/branch/FY/user/document context.
- Uploaded bills and bank statements are selected from the shared document inbox.
- Posting, approval, reversal and period status are visibly distinguished from capture/upload status.
- Opening-balance workbench supports separate ledger and inventory lines, import/manual entry, validation totals, supporting documents, review and approval status.
- Fair-value workbench records asset/investment, valuation date, fair value, carrying value, method/basis, valuer/source and evidence; it previews the proposed ledger impact before approval.

### Client Portal UI

- Dashboard shows unread communications, open information/correction requests, documents released for review/signature, professional-service bills, recent source uploads and their processing status.
- Communication centre supports threaded messages and attachments without exposing internal notes.
- Document centre separates `For information`, `For signature`, `Signed/final` and `Uploaded by client`; access and download are audited.
- Upload forms distinguish bill/invoice from bank statement. Bank statements require account/reference, statement period and optional description; bill/invoice submissions accept supplier/customer, document number/date/amount fields as optional extraction aids, not accounting entries.
- Accounting view is read-only and limited to fields expressly released under policy. Every correction action opens a request with reason and attachment; it never edits the displayed record inline.
- Status language must distinguish `Uploaded`, `Under review`, `Needs information`, `Accepted for processing`, `Recorded`, `Rejected` and `Correction completed`. `Uploaded` or `Accepted` must never imply that an accounting entry was posted.

### Android UI

- Sign-in/MFA and server-issued scoped workspace selection.
- Capture modes: scanned bill, bank statement, general attachment, task/visit evidence and optional expense/voucher draft.
- Local encrypted queue displays `Draft`, `Queued`, `Uploading`, `Received`, `Needs correction`, `Accepted` and `Duplicate` states.
- Location permission is contextual, explained and requested only for an authorized check-in/visit action.
- Android never displays “Posted” merely because upload succeeded.

## 8. Validation rules

### Common

- Active membership and grant required for every organization/client-scoped request.
- Branch must belong to the selected organization; FY must be valid for that organization and relevant business date.
- Service relationship must be active before practice staff can access a client organization.
- Document MIME signature, size, extension, malware scan and hash must pass configured policy.
- Links may target only an entity in the same authorized organization/client context.
- Deactivated users cannot create sessions; historic authorship is retained.

### Practice

- Task client must match its engagement client.
- Assignment recipient must have an effective access grant for the task scope.
- Completed/closed workflows require configured mandatory evidence and decisions.

### Accounting

- Debit equals credit before submission/posting.
- Account, book, branch, FY, currency and transaction date must be valid and mutually compatible.
- Voucher number is allocated server-side within the configured organization/book/branch/FY/type sequence.
- Closed or locked periods reject posting and prohibited edits.
- Approval segregation and limits are checked server-side.
- Posted vouchers cannot be edited; correction uses reversal and replacement/amendment policy.
- Inventory and tax validations remain Accounting-owned and will be expanded without altering shared contracts.
- Ledger opening balances are accepted only through an `OPENING_BALANCE` batch/voucher for an authorized book/FY/opening date. Debit and credit totals must balance; control-account, currency, sub-ledger and source-reference requirements apply.
- Inventory openings require item, unit, location/godown, quantity and value; batch/lot/serial/expiry details are mandatory where configured. Inventory valuation and the related opening ledger effect must reconcile under the selected accounting policy.
- Opening balances cannot be written directly to ledger or stock tables. After posting they are immutable; corrections use reversal/replacement or an approved migration-reopen procedure with full audit.
- Fair-value measurements require asset/investment reference, measurement date, currency, entered fair value, carrying amount snapshot, valuation basis/method, source/valuer and supporting evidence. The server computes the adjustment delta.
- Approval may automatically invoke Accounting's posting service using an approved rule mapping debit/credit accounts, reserve/P&L treatment and dimensions. The approval and posting must be atomic or recoverably linked and idempotent; failure leaves the measurement approved-but-unposted or routes it to a controlled retry queue, never a partial ledger.
- Fair-value posting is prohibited for an unapproved measurement, missing account mapping, stale carrying value, closed period, unauthorized approver or failed maker-checker rule. Re-measurement or correction creates a new measurement and reversal/adjustment trail; it never overwrites the prior valuation.

### Client Portal

- Portal access requires an active client membership, explicit portal grant and an active service relationship where the practice is the data controller/operator.
- Client uploads pass the same MIME, malware, size, hash and tenant checks as staff uploads.
- Bank-statement period must be valid and start on/before end; selected bank/account reference must belong to the client where supplied.
- Client-supplied descriptions are untrusted source notes, preserved verbatim for evidence but never executed as instructions or treated as ledger narration without internal review.
- Correction requests require target, category, reason and current target version. Duplicate open requests may be merged or warned; stale targets require staff re-evaluation.
- Client users cannot change the target record, decision status, internal assignee, approval result or implementation evidence.

### Mobile sync

- Idempotency key is unique per device operation and retained for the replay window.
- File hash and business keys support duplicate detection without automatically deleting suspected duplicates.
- Expired grants stop synchronization; queued data remains encrypted and is recoverable/exportable only under approved policy.
- Server validates all offline drafts against current masters on sync; stale references produce actionable correction errors.

## 9. Permission baseline

Permissions use `domain.resource.action` keys plus organization/client/branch/FY scope.

| Role archetype | Common | Practice | Accounting | Mobile/location |
|---|---|---|---|---|
| Platform administrator | Platform configuration; no automatic client financial access | None unless granted | None unless granted | Device administration only |
| Organization administrator | Manage members, roles, branches/FYs within own organization | Configure practice if licensed/granted | Configure accounting if licensed/granted | Authorize devices/policies |
| Practice partner/manager | Authorized client and document access | Full authorized engagement oversight | Read/export only if separately granted | Review visits/captures if granted |
| Practice staff | Assigned client/document access | Assigned tasks and timesheets | None or limited reference access | Capture/check-in within assignment |
| Accountant/data entry | Shared masters/documents in accounting scope | None unless assigned | Create/edit drafts; no approval/posting by default | Capture and reconcile drafts |
| Accounting approver | Shared read access | None unless granted | Review/approve within limits; posting only if explicitly granted | Review capture evidence |
| Client user | Own organization and released documents only | Portal communication/request access as granted | Explicit released read models only; no entry, alteration, approval or posting | Own source-document upload scope; no accounting capture conversion |
| Auditor/read-only | Time-bound scoped read/export | Read assigned engagements | Read posted books/evidence | No location collection |

High-risk permissions are separate: `accounting.voucher.approve`, `accounting.voucher.post`, `accounting.period.lock`, `common.role.manage`, `common.audit.export`, `common.document.purge`, and location-data access. Role assignment and permission changes require audit events.

Replace the generic Client user baseline with explicit permissions:

| Permission | Client user | Internal team |
|---|---:|---:|
| `portal.communication.read/respond` | Own released threads | Scoped staff |
| `portal.document.read/download/sign` | Released documents only | Scoped staff |
| `portal.source.upload/describe` | Own client scope | Scoped staff |
| `portal.accounting.read` | Explicit released read model only | As Accounting grant permits |
| `portal.correction.request` | Yes, own visible targets | Yes |
| `portal.correction.decide/implement` | **Never** | Authorized internal roles only |
| `accounting.opening_balance.create/submit/approve/post` | **Never** | Separately granted internal roles |
| `accounting.fair_value.create/submit/approve/post` | **Never** | Separately granted internal roles; maker-checker enforced |
| `accounting.voucher.create/edit/approve/post` | **Never** under portal role | Separately granted internal roles |

A user who is both staff and client receives no privilege union: the active membership/context and endpoint policy determine access.

## 10. Activity and audit effects

Maintain two related but distinct records:

- **Activity feed:** user-friendly operational events, permission-filtered, potentially summarized.
- **Audit event:** immutable evidence including actor, impersonation/delegation context, time, source, correlation ID, organization/client/branch/FY scope, action, target, before/after or field-level change summary, reason where required, IP/device metadata under policy, and success/failure outcome for high-risk actions.

Audit at minimum: login/MFA/security changes; invitations and memberships; portal access/revocation; role/grant changes; client/relationship changes; branch/FY changes; document upload/view/download/release/link/version/signature/retention actions; client communication and information responses; correction request/decision/implementation; mobile check-ins and capture sync; source and bank-statement submissions/descriptions; voucher create/edit/submit/approve/post/reject/reverse; opening-balance create/import/edit/submit/approve/post/reverse; fair-value measurement, approval, rule selection and generated adjustment posting; period lock/unlock; exports and privileged searches.

Sensitive values and secrets must be redacted. Audit logs must not become an alternative document or ledger store. Retention, access and export are controlled separately.

## 11. Edge cases

- One user works for the practice and is also a client user: one identity, multiple memberships; explicit active context prevents privilege union.
- The practice ceases serving a client: relationship/grants end, but historical engagement and audit evidence remain; client-owned Accounting data is not deleted.
- Client changes legal name or PAN/VAT details: version effective-dated master data where historical reporting requires it; do not rewrite posted evidence silently.
- Client has several branches/FYs with different rights: grants and UI context enforce the narrower scope.
- Same invoice is uploaded by web and Android: hash/business-key warning and human reconciliation; retain both capture attempts in audit.
- Android uploads while FY is later locked: document may be received, but Accounting draft/posting is rejected or routed for correction.
- User loses access while offline: sync authorization fails and no new server records are accepted under the expired grant.
- Document is linked to both task and voucher: one file with two authorized typed links; access is the intersection/union defined by central policy, never public by implication.
- Voucher approval task exists in Practice: it may mirror status for workload visibility, but only Accounting approval changes voucher state.
- Notification or search indexing fails: source transaction remains committed; outbox retries and dead-letter operations are audited.
- Fiscal year overlap, migration year or different calendar: Accounting validates book/period configuration; Common only supplies the reference and dates.
- Employee location is unavailable or permission denied: allow an approved exception/evidence flow; never fabricate coordinates.
- A client uploads a password-protected or unreadable statement: retain quarantined evidence/status, request a safe replacement or approved processing method, and create no Accounting record.
- A client requests correction of a posted voucher in a locked period: accept the request for review, but Accounting must reject direct alteration and route any approved correction through the lawful reversal/adjustment period workflow.
- A client uploads a revised invoice after the first was linked: retain both versions/submissions, mark the relationship, and require internal selection; do not replace posted evidence silently.
- Opening trial balance is unbalanced: allow save as draft, prohibit submission/posting, and show the difference; suspense use requires explicit policy and approval rather than automatic balancing.
- Inventory opening value does not reconcile to ledger opening: prohibit posting as one integrated batch or require an explicitly approved reconciliation policy.
- Fair value changes between preparation and approval: revalidate carrying amount and period at approval; stale measurements return for refresh rather than posting an outdated delta.
- Automatic fair-value posting fails after approval: idempotent retry must not duplicate the adjustment; status and audit clearly show approved but unposted until resolved.

## 12. Migration and backward compatibility

This is a Day 1 baseline, so no production migration is expected. Still, the following rules are frozen:

- All future legacy imports map people to one `user`, businesses to one `organization`, practice clients to `client_profile`, and files to Common documents.
- Existing Tally data import is an Accounting adapter. It maps company, FY, masters, vouchers, inventory and attachments without creating alternative platform identities.
- Source-system identifiers are stored in namespaced mapping tables (`source_system`, `source_tenant`, `source_id`) for repeatable/idempotent imports.
- Imports are staged, validated and reconciled before posting. Original source files and import reports are retained as documents/audit evidence.
- Legacy opening balances map into the same opening-balance batches/vouchers and must pass reconciliation/approval; imports never write ledger or inventory balances directly.
- Existing fair-value journals may be imported as posted historical vouchers with source mapping. Future remeasurement uses the new measurement-to-adjustment workflow; migration must not re-post historical effects.
- Existing client files and communications may be exposed only after an explicit release/access-classification migration. No historic internal document becomes portal-visible by default.
- Public API fields are additive within `/api/v1`; removals/meaning changes require deprecation and versioning.
- Events are schema-versioned; consumers tolerate additive fields and keep idempotent inbox receipts.
- If modules are later separated into services, IDs, contracts and ownership remain unchanged; direct foreign keys crossing the new boundary are replaced by validated references/read models.

## 13. Integration gates

No track is considered integrated merely because screens render.

### Gate 0 — Foundation contract freeze

- Architecture decision record approved.
- Module dependency rules enforced by build/lint tests.
- Shared IDs, request context, error envelope, permissions, audit and event envelope documented.

### Gate 1 — Common foundation usable

- One login/MFA, organization, membership, client, branch/FY, RBAC, document and audit flow works end to end.
- Practice, Accounting, web and Android use generated/shared API contracts.
- Client Portal reuses the same identity, organization, membership, document, permission and audit contracts.

### Gate 2 — Parallel track contract compliance

- Practice creates tasks against Common clients/users/documents.
- Accounting creates voucher drafts against Common clients/branches/FYs/documents.
- Android uploads one capture that becomes a linked Accounting draft without copying the file.
- Cross-tenant and unauthorized-context tests pass.
- A client uploads and describes a bill or statement; it reaches an internal review queue without creating a voucher or ledger effect.
- A client correction request changes no target data until an authorized internal workflow implements an approved correction.

### Gate 3 — Integrated workflow

- An Accounting capture can generate/associate a Practice review task through an event/application contract.
- Task completion alone cannot post a voucher.
- Accounting approval/posting updates shared activity, notifications, search and dashboards through reliable events.
- An approved opening-balance batch posts balanced ledger/inventory effects only through Accounting.
- An approved fair-value measurement generates at most one mapped adjustment posting and retains measurement-to-voucher traceability.

### Gate 4 — Release readiness

- Security, permission, concurrency, idempotency, offline sync, backup/restore and audit-export tests pass.
- Migration dry run and reconciliation pass.
- Nepal-hosted deployment can be changed later without application redesign; independent encrypted backup/export procedures are verified.

## 14. Tests

### Automated tests

**Architecture**

- Package dependency test rejects Common importing either domain and rejects cross-domain internal imports.
- Migration ownership test ensures each table belongs to one module/schema.
- OpenAPI breaking-change test blocks incompatible `/api/v1` changes.

**Common/security**

- Authentication, MFA, session revocation and disabled-user tests.
- Tenant isolation matrix across organization, client, branch and FY.
- Role/grant allow-and-deny tests, including privilege-union attempts across memberships.
- Document signature/hash/version/link/access/malware-state tests.
- Audit append-only and sensitive-field-redaction tests.
- Client Portal endpoint tests prove client roles cannot call Accounting mutation/approval/posting endpoints or see unreleased/internal documents and notes.

**Practice**

- Engagement/client consistency and assignment-scope tests.
- Workflow transition, deadline and mandatory-evidence tests.
- Communication release/internal-note separation and correction-request state/decision authorization tests.

**Accounting**

- Balanced/unbalanced voucher tests; sequence concurrency tests.
- approval limit and maker-checker segregation tests.
- period lock, immutable-posting, reversal and ledger atomicity tests.
- Every accepted posting produces exactly one correct ledger effect despite retries.
- Ledger opening debit/credit balance, currency/sub-ledger requirements, approval and immutable-posting tests.
- Inventory opening quantity/value/location/batch/serial and ledger-reconciliation tests.
- Fair-value delta, account mapping, stale carrying amount, maker-checker, period lock, atomic/idempotent auto-post and reversal-trace tests.

**Android/contracts**

- Generated client/schema compatibility tests.
- Offline queue encryption, sync retry and expired-grant tests.
- Idempotency replay returns the same capture/voucher draft.
- Duplicate file warning and reconciliation tests.

**Integration**

- Common client → Practice task → shared document.
- Common client/FY → Android bill capture → same Common document → Accounting voucher draft → approval → posting → activity/notification/search projections.
- Failure injection verifies outbox retry without duplicate notification, task or ledger posting.
- Client bill/statement upload → Common document → source submission → staff review → voucher draft, proving zero ledger effect before Accounting approval/posting.
- Client correction request → internal decision → domain correction workflow, proving the client never mutates the original record.

### Manual acceptance tests

1. Sign in once, switch between the CA firm and an authorized client, and confirm menus/data change with context.
2. Create one client organization and activate its practice relationship; verify it appears in both authorized Practice and Accounting selectors without duplicate entry.
3. Upload a bill from Android; open the identical document/version in web Practice and Accounting views.
4. Convert the capture to a voucher draft; confirm upload success is not shown as posting.
5. Attempt posting as data-entry staff, then approve/post with separately authorized roles; verify denials and audit events.
6. Lock the FY/period and confirm offline captured material can upload but cannot be posted.
7. Remove staff access while their phone is offline; reconnect and verify new synchronization is denied safely.
8. Search for the client/document/task/voucher from the shared shell and verify permission-filtered results.
9. Review the activity feed and immutable audit trail for the full chain using one correlation ID.
10. Confirm no duplicate auth, organization, user/staff, client, branch/FY, document or audit tables/services exist in Practice, Accounting or Android.
11. Sign in as a client, view a released communication/signed document/accounting bill, upload and describe a bill and bank statement, and verify no voucher or ledger entry is created.
12. Request correction of an Accounting display as the client; verify direct edit and approval are denied, then accept/implement it as authorized staff and inspect the full audit chain.
13. Enter and approve balanced ledger and inventory opening batches; verify Accounting creates reconciled opening effects and blocks unbalanced or mismatched submissions.
14. Enter a fair-value measurement, preview its delta, approve it with a separate authorized user, and verify exactly one adjustment voucher posts; repeat/retry to prove idempotency.

## 15. Definition of done for Day 1

- Architecture Baseline v1 is approved with any exceptions recorded.
- Common, Practice, Accounting and Android-channel ownership is unambiguous.
- Client Portal ownership and non-posting/non-editing limits are unambiguous.
- Forbidden dependencies and integration contracts are documented.
- Gate criteria and test obligations are accepted.
- Unresolved technology selections are logged separately and do not weaken the ownership freeze.

## 16. Ready-to-copy Codex instruction

```text
DAY 1 IMPLEMENTATION — FREEZE INTEGRATED PLATFORM ARCHITECTURE

Work only on the architecture-foundation deliverables for one integrated cloud platform. Do not implement full Practice or Accounting features today.

Create or update the monorepo documentation and minimal contract skeleton so the platform has:
1. one Common foundation owning authentication/MFA, organizations, organization relationships, users/staff, memberships, roles/permissions/scoped grants, client profiles, branches, fiscal years, documents/versions/typed links, reusable workflow primitives, notifications, activity/audit, search/dashboard contracts, capture/sync envelopes and outbox/inbox infrastructure;
2. one Practice bounded domain owning engagements, services, assignments, tasks, deadlines and timesheets;
3. one Accounting bounded domain owning books, chart of accounts, vouchers, approval/posting, ledgers, periods, inventory and accounting/tax validations;
4. Android as a capture/delivery client of the same API, with no duplicate identity, staff, client, document, voucher or audit service;
5. one Client Portal channel reusing the same identity/client/document/audit foundation. It may show released communications, signed documents, professional-service/accounting bill views and approved Accounting read models; accept bill/invoice and bank-statement uploads with descriptions; and accept correction requests. It must not let a client create/edit accounting entries, alter domain data, approve/post, enter opening balances or fair values, or decide correction requests.

Use a modular-monolith baseline in one monorepo and one PostgreSQL database initially, with separate Common, Practice and Accounting packages/schemas. Enforce these dependency rules: Common imports neither domain; Practice and Accounting do not import each other's internals; cross-domain work uses public application interfaces or versioned outbox events; clients never access the database directly.

Add:
- an Architecture Decision Record for this baseline;
- a module ownership matrix and forbidden-dependency rules;
- versioned `/api/v1` OpenAPI skeleton for shared context, clients, branches/FYs, documents, capture batches, Practice tasks and Accounting voucher drafts;
- canonical opaque IDs, UTC timestamp/business-date rules, decimal money rules, standard error envelope, optimistic concurrency and mobile idempotency-key contracts;
- event envelope and initial event catalogue;
- permission-key catalogue with organization/client/branch/FY scope;
- audit-event contract and minimum audited actions;
- Client Portal read/release, source-submission, communication and correction-request contracts with internal-only decision/implementation controls;
- Accounting contracts for manual ledger/inventory opening-balance batches and fair-value measurements that may generate one automatic adjustment posting only after authorized internal approval;
- database migration folders/schemas without duplicating Common masters;
- automated architecture/dependency tests and contract tests;
- a traceability table mapping every acceptance condition to a test.

Preserve all existing approved accounting requirements. Do not rename, remove or weaken an existing requirement merely to fit this architecture. If the repository contains conflicting prior work, do not overwrite it silently: document the conflict and make the smallest compatible change. Do not choose hosting vendor, redesign the final UI, or implement ledger/posting logic beyond interfaces and invariants.

Acceptance conditions:
- exactly one auth/organization/user/client/branch-FY/document/audit foundation exists;
- ownership of every shared and domain capability is explicit;
- Android is a channel, not a separate backend domain;
- Client Portal is a restricted channel, not a duplicate domain or a client accounting-entry interface;
- Accounting alone owns voucher posting and ledger effects;
- opening balances post only through approved Accounting opening batches/vouchers, and fair-value adjustments post only from approved measurements with idempotent traceability;
- API/event/document/workflow integration contracts are explicit and versioned;
- forbidden dependencies fail automated tests;
- documentation, contract skeleton and tests pass existing lint/test commands.

Before editing, inspect the repository structure, existing architecture documents, migrations and tests. At completion, report files changed, commands/tests run, results, unresolved conflicts and any owner decision still required. Stop after this bounded Day 1 scope.
```

## 17. Approval checklist

- [x] I approve one integrated modular-monolith platform and monorepo baseline.
- [x] I approve one Common identity/organization/client/document/audit foundation.
- [x] I approve `client_profile` as an extension of an organization.
- [x] I approve the Client Portal as a restricted channel over Common, Practice and Accounting, with no duplicate masters.
- [x] I approve client view/upload/description/correction-request rights and prohibit client entry, alteration, approval and posting.
- [x] I approve Accounting as the sole owner of posting and ledger effects.
- [x] I approve manual ledger and inventory opening-balance entry through controlled Accounting batches/vouchers.
- [x] I approve manual fair-value measurement entry and automatic adjustment posting only after authorized internal approval.
- [x] I approve Android as a capture channel with offline drafts but online approval/posting.
- [x] I approve event-based employee visit location only for the first release.
- [x] I approve the ownership matrix, integration contracts and Gates 0–4.
- [x] No exceptions were stated at approval.

### Approval record

- **Status:** Approved and frozen as Architecture Baseline v1
- **Approved on:** 2026-08-09 (Asia/Kathmandu)
- **Compatibility clarifications included:** Common owns generic request/case infrastructure; Accounting exclusively decides and implements financial corrections; opening balances use controlled batches/vouchers; fair-value input generates a traceable draft/adjustment that posts only after authorized internal approval; Client Portal visibility is limited by scope and release status.
- **Change control:** Any later change to these ownership boundaries, posting controls or shared-master rules must be recorded as a new architecture decision and assessed for migration, API, permission, audit and test impact.

## 18. Change log

| Date | Baseline | Change | Effect |
|---|---|---|---|
| 2026-08-09 | v1 | Froze one Common foundation with two bounded domain tracks, Practice and Accounting; confirmed delivery channels own no duplicate services; froze integration contracts, ownership boundaries and Gates 0–4. | Documentation/contract baseline only. No schema, migration or runtime API change was made because no implementation monorepo was present in the inspected workspace. |
