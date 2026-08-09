# Accounting invariants

1. Client uploads are source evidence only and never directly create ledger effects.
2. Client correction requests never modify accounting data; only authorized internal staff may implement a financial correction.
3. Ledger and inventory openings use controlled Accounting opening-balance batches. Posted openings are corrected by reversal or adjustment, never overwrite.
4. Fair-value input requires valuation evidence, reference, date, currency, fair value, carrying-value snapshot, basis/method and valuer/source.
5. An approved fair-value measurement may generate at most one idempotently traceable draft voucher. Draft generation is separate from approval and posting.
6. Accounting alone owns final voucher posting and ledger effects.
