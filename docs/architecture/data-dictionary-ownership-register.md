# Data Dictionary and Ownership Register

- Owner: Platform architecture governance
- Status: Architecture-level register; specialist field dictionaries are deferred
- Principle: Every canonical entity has exactly one owner; consumers are not owners

| Canonical entity/concept | Canonical owner | Consumers | Tenant-key expectation | Integration method | Current status | Planned lifecycle/task range |
|---|---|---|---|---|---|---|
| Organization/legal-party/client identity | Common Core | All domains | Tenant root or explicit relationship | Reference ID/API | Foundation plus WP-002 lifecycle administration implemented; creation/reactivation remain internal | Common evolution, Days 6–13 |
| Global user identity | Common Core | All domains | Global identity plus tenant membership | Internal lifecycle service and shared auth contract | WP-001 authentication binding plus WP-002 trusted internal lifecycle implemented; no public lookup/administration | WP-001/WP-002 and later Common evolution |
| Local credential | Common Core | Common authentication only | Global; exactly one immutable identifier per global user; no organization key | Internal credential service | Argon2id persistence and internal establishment/change policy implemented; no public administration endpoint | WP-001; recovery/MFA later |
| Opaque web session | Common Core | Web and protected API composition | Global before selection; optional validated organization/membership context after selection | Digest-only Common session service | Idle/absolute expiry, rotation, five-session cap and lifecycle revocation implemented | WP-001; future approved transports later |
| Authentication throttle | Common Core | Common authentication only | Global pseudonymized identifier/source scope | PostgreSQL transaction | Multi-instance failure windows, cooldown and expiry implemented; no raw identifiers/sources | WP-001 |
| Membership and staff profile | Common Core | All domains | Non-null organization key | Reference ID/API | WP-002 lifecycle administration implemented; direct active-membership provisioning remains internal and invitations are absent | WP-001/WP-002 and later Common evolution |
| Shared role/permission infrastructure | Common Core | All domains | Organization-scoped assignments | Shared RBAC contract | Exact 21-key Common catalogue, protected/custom roles, delegation and reusable live evaluator implemented | WP-002; domain extension later |
| Branch | Common Core | Accounting, Reporting, Practice, Mobile | Organization-owned | Reference ID/API | Foundation implemented | Common evolution |
| Shared financial year | Common Core | Accounting, Reporting, Practice, Mobile | Organization-owned | Reference ID/API | Foundation implemented | Common evolution |
| File/object identity and document metadata | Common Core | All document-producing domains | Organization-owned | Typed domain link plus storage contract | Metadata foundation implemented | Typed links with parent domains |
| Notification, activity and audit envelope | Common Core | All domains | Organization-owned, except constrained pre-context authentication and global-user administration events | Event/API | Append-only envelope plus separate WP-001 security and WP-002 administration catalogues implemented | Domain catalogues by phase |
| Global search contract/index identity | Common Core | All domains | Tenant-scoped | API/event | Planned, not implemented | Common and integration phases |
| Accounting-company configuration | Accounting | Reporting, Projection, Mobile | Organization/client legal-party key | API/snapshot | Not implemented | Days 14–91 |
| Actual books and chart of accounts | Accounting | Reporting, Projection | Organization + book context | Query/snapshot | Not implemented | Days 14–91 |
| Voucher, transaction and ledger | Accounting | Reporting (read-only snapshot) | Organization + book/FY | Authorized command; immutable snapshot | Not implemented | Days 14–91 |
| Trial Balance | Accounting | Reporting, Projection | Organization + book/FY/version | Immutable snapshot/API | Not implemented | Days 14–91 |
| Accounting periods and book close | Accounting | Reporting, Projection | Organization + book/FY | API/event | Not implemented | Days 14–91 |
| Imported TB snapshot | Financial Reporting | Reporting Only, Projection | Organization + FY + version | Approved import/immutable snapshot | Not implemented | Days 92–121 |
| Reporting snapshot, WTB and ATB | Financial Reporting | Projection, authorized UI | Organization + FY + version | Query/snapshot/event | Not implemented | Days 92–121 |
| Reporting adjustment/mapping/lead/note/statement | Financial Reporting | Projection and export consumers | Organization + reporting snapshot | Authorized command/query | Not implemented | Days 92–121 |
| Projection base reference, assumptions and scenarios | Projection | Authorized UI/export | Organization + source snapshot | Reference ID/command | Not implemented | Days 122–139 |
| Projection results, ratios and sensitivities | Projection | Authorized UI/export | Organization + scenario/version | Query/immutable result snapshot | Not implemented | Days 122–139 |
| Engagement, assignment and task | Practice | Mobile, notifications, reporting UI | Organization + Common client/staff refs | API/event | Not implemented | Days 140–191 |
| Template version and OCR job | Company Documents/OCR | Authorized UI, Common documents | Organization + template/document refs | Command/event | Not implemented | Days 192–206 |
| OCR candidate field | Company Documents/OCR | Human verifier; Common master only after approval | Organization + OCR job | Verification command | Not implemented; never authoritative before verification | Days 192–206 |
| Generated company-document version | Company Documents/OCR | Common document access and authorized users | Organization + typed workflow ref | Typed document link/API | Not implemented | Days 192–206 |
| Mobile-local capture draft and synchronization cursor | Mobile client | Common Core and enabled domain APIs | Explicit tenant context validated server-side | Versioned API/sync contract | Not implemented; not authoritative server data | Days 207–258 |
| Module entitlement/deployment profile | Common Core | Composition layers and all domains | Organization/deployment scoped | Configuration/API | Principle documented only | Days 287–298 |

## Ownership rules

- Common client/legal-party identity is never duplicated as an Accounting company master. Accounting stores only its configuration keyed to the organization.
- Common financial year is a shared reference. Accounting alone owns period locks and book-close status.
- Common owns file/storage identity. Domains own typed meaning and workflow; no unconstrained polymorphic link is authorized.
- Domain records are tenant-scoped. Tenant identity is established through authenticated Common membership, not trusted solely from payload data.
- Reporting is not a ledger. Projection cannot modify actuals. OCR candidates cannot overwrite Common masters without authorized verification.
- Future integration uses reference IDs, versioned APIs, events, immutable snapshots or explicitly approved imports. Direct cross-domain table access is prohibited.

This register records the WP-001 and WP-002 forward migrations but is not itself the source of database truth. WP-002 seeds only the approved permission catalogue; no production identity, credential, organization, membership, staff, role, assignment, account or secret is seeded.
