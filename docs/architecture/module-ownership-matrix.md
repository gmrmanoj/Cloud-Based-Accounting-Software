# Module ownership matrix

| Owner | Owns | Must not own |
|---|---|---|
| Common | auth/MFA, organizations, users/staff, memberships, roles/grants, client profiles, branch/FY, documents, notification, activity/audit, search contracts, capture/sync, outbox | Practice or Accounting business truth |
| Practice | engagements, services, assignments, tasks, deadlines, timesheets, communications and non-financial correction workflow | voucher posting, ledgers, accounting masters |
| Accounting | books, chart of accounts, voucher drafts/approval/posting, ledgers, periods, inventory, tax validation, opening batches, fair-value measurements | auth, client master, document store, a second audit service |
| Web/Mobile | presentation and API calls | PostgreSQL access or authoritative business rules |

`client_profile` is an extension of a Common organization. Documents are Common records linked by domains; they are not copied.

