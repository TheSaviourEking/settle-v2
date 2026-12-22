import type { Logger, Repos, UnitOfWork } from "@settle/ports";
import type { FieldCipher } from "./crypto/fieldCipher.js";
import type { Db, Tx } from "./db.js";
import { createOpsRepo } from "./repos/opsRepo.js";
import { createConfigRepo } from "./repos/configRepo.js";
import { createOutboxRepo } from "./outbox.js";
import { createAccountRepo } from "./repos/accountRepo.js";
import { createDepositRepo } from "./repos/depositRepo.js";
import { createIdentityRepo } from "./repos/identityRepo.js";
import { createLinkRepo } from "./repos/linkRepo.js";
import { createPayoutRepo } from "./repos/payoutRepo.js";
import { createTransferRepo } from "./repos/transferRepo.js";
import { createWithdrawAddressRepo } from "./repos/withdrawAddressRepo.js";
import { createComplianceRepo, type CaseOpened } from "./repos/complianceRepo.js";
import { createRecoveryRepo } from "./repos/recoveryRepo.js";
import { createSanctionsRepo } from "./repos/sanctionsRepo.js";
import { createLedgerRepo } from "./repos/ledgerRepo.js";
import { createWebhookRepo } from "./repos/webhookRepo.js";
import { createReconRepo } from "./repos/reconRepo.js";
import { createAdjustmentRepo } from "./repos/adjustmentRepo.js";
import { createAdminRepo } from "./repos/adminRepo.js";
import { createConsoleRepo } from "./repos/consoleRepo.js";
import { createPushRepo } from "./repos/pushRepo.js";
import { createStatementRepo } from "./repos/statementRepo.js";

/**
 * `cipher` seals PII columns (bank account numbers, ID numbers, addresses, recovery contacts) in the repos;
 * see ADR 0009. `log` raises the alert for every compliance case a transaction opened, once it has committed
 * (ids only), as Phase 4 does for `needs_review`: until Phase 6 nobody reads the case list unprompted.
 */
export function createUnitOfWork(db: Db, opts: { cipher: FieldCipher; log: Logger }): UnitOfWork {
  return {
    async run(fn) {
      const opened: CaseOpened[] = [];
      const out = await db.transaction((tx) => fn(reposFor(tx, opts.cipher, (c) => opened.push(c))), { isolationLevel: "read committed" });
      for (const c of opened) opts.log.error("compliance.case_opened", { caseId: c.caseId, kind: c.kind });
      return out;
    },
  };
}

function reposFor(tx: Tx, cipher: FieldCipher, onCaseOpened: (c: CaseOpened) => void): Repos {
  return {
    admin: createAdminRepo(tx),
    console: createConsoleRepo(tx),
    compliance: createComplianceRepo(tx, cipher, onCaseOpened),
    recovery: createRecoveryRepo(tx, cipher),
    sanctions: createSanctionsRepo(tx),
    ops: createOpsRepo(tx),
    config: createConfigRepo(tx),
    ledger: createLedgerRepo(tx),
    outbox: createOutboxRepo(tx),
    identity: createIdentityRepo(tx),
    accounts: createAccountRepo(tx, cipher),
    links: createLinkRepo(tx),
    deposits: createDepositRepo(tx),
    webhooks: createWebhookRepo(tx),
    payouts: createPayoutRepo(tx),
    transfers: createTransferRepo(tx),
    withdrawAddresses: createWithdrawAddressRepo(tx),
    recon: createReconRepo(tx),
    adjustments: createAdjustmentRepo(tx),
    push: createPushRepo(tx),
    statements: createStatementRepo(tx),
  };
}
