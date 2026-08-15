# Data Dictionary and Ownership Register

- Owner: Platform architecture governance
- Status: Architecture-level register; specialist field dictionaries are deferred
- Principle: Every canonical entity has exactly one owner; consumers are not owners

| Canonical entity/concept | Canonical owner | Consumers | Tenant-key expectation | Integration method | Current status | Planned lifecycle/task range |
|---|---|---|---|---|---|---|
| Organization/legal-party/client identity | Common Core | All domains | Tenant root or explicit relationship | Reference ID/API | Common foundation implemented | Common evolution, Days 6–13 |
| Global user identity | Common Core | All domains | Global identity plus tenant membership | Shared auth contract | Metadata foundation and WP-001 authentication binding implemented | WP-001 and later Common evolution |
| Local credential | Common Core | Common authentication only | Global; exactly one immutable identifier per global user; no organization key | Internal credential service | Argon2id persistence and internal establishment/change policy implemented; no public administration endpoint | WP-001; recovery/MFA later |
| Opaque web session | Common Core | Web and protected API composition | Global before selection; optional validated organization/membership context after selection | Digest-only Common session service | Idle/absolute expiry, rotation, five-session cap and lifecycle revocation implemented | WP-001; future approved transports later |
| Authentication throttle | Common Core | Common authentication only | Global pseudonymized identifier/source scope | PostgreSQL transaction | Multi-instance failure windows, cooldown and expiry implemented; no raw identifiers/sources | WP-001 |
| Membership and staff profile | Common Core | All domains | Non-null organization key | Reference ID/API | Relational foundation plus WP-001 eligible-list/context revalidation implemented; administration deferred | WP-001 and later Common evolution |
| Shared role/permission infrastructure | Common Core | All domains | Organization-scoped assignments | Shared RBAC contract | Catalogue/relationship foundation implemented | Days 6–13; domain extension later |
| Branch | Common Core | Accounting, Reporting, Practice, Mobile | Organization-owned | Reference ID/API | Foundation implemented | Common evolution |
| Shared financial year | Common Core | Accounting, Reporting, Practice, Mobile | Organization-owned | Reference ID/API | Foundation implemented | Common evolution |
| File/object identity and document metadata | Common Core | All document-producing domains | Organization-owned | Typed domain link plus storage contract | Metadata foundation implemented | Typed links with parent domains |
| Notification, activity and audit envelope | Common Core | All domains | Organization-owned, except constrained pre-context Common authentication events | Event/API | Append-only envelope plus WP-001 authentication/context security events implemented | Domain catalogues by phase |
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

This register records the WP-001 forward migration but is not itself the source of database truth. No production identity, credential, account or secret is seeded.
