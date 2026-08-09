import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const invariants = await readFile("docs/architecture/accounting-invariants.md", "utf8");
test("accounting integrity invariants are frozen", () => {
  for (const phrase of ["never directly create ledger effects", "never modify accounting data", "authorized internal staff", "controlled Accounting opening-balance batches", "reversal or adjustment", "valuation evidence", "draft voucher", "separate from approval and posting", "Accounting alone owns final voucher posting"]) assert.match(invariants, new RegExp(phrase, "i"));
});

