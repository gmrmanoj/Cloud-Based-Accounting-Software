# Common and contract compatibility policy

Internal packages remain workspace packages; they are not externally published today. Public HTTP remains `/api/v1`.

- **Additive:** optional field, endpoint, event, or capability that preserves existing consumers.
- **Deprecating:** retained behavior/field with a documented compatibility period and consumer migration plan.
- **Breaking:** removal, meaning change, or incompatible migration. It needs owner approval, an ADR, compatibility and migration impact, coordinated consumers, updated OpenAPI/contracts/tests, and a controlled Common-first sequence.

Common, contracts, and Common migrations use `feature/common/*`. A domain cannot copy or privately fork Common code. After a Common integration, dependent tracks synchronize from `main` and re-run full verification.
