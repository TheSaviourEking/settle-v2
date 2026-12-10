import type { Repos, UnitOfWork } from "@settle/ports";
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
import { createLedgerRepo } from "./repos/ledgerRepo.js";
import { createWebhookRepo } from "./repos/webhookRepo.js";

/** `cipher` seals PII columns (bank account numbers) in the repos; see ADR 0009. */
export function createUnitOfWork(db: Db, opts: { cipher: FieldCipher }): UnitOfWork {
  return {
    run: (fn) =>
      db.transaction((tx) => fn(reposFor(tx, opts.cipher)), { isolationLevel: "read committed" }),
  };
}

function reposFor(tx: Tx, cipher: FieldCipher): Repos {
  return {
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
  };
}
