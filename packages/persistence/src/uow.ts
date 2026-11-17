import type { Repos, UnitOfWork } from "@settle/ports";
import type { Db, Tx } from "./db.js";
import { createOutboxRepo } from "./outbox.js";
import { createAccountRepo } from "./repos/accountRepo.js";
import { createDepositRepo } from "./repos/depositRepo.js";
import { createIdentityRepo } from "./repos/identityRepo.js";
import { createLinkRepo } from "./repos/linkRepo.js";
import { createLedgerRepo } from "./repos/ledgerRepo.js";
import { createWebhookRepo } from "./repos/webhookRepo.js";

export function createUnitOfWork(db: Db): UnitOfWork {
  return {
    run: (fn) =>
      db.transaction((tx) => fn(reposFor(tx)), { isolationLevel: "read committed" }),
  };
}

function reposFor(tx: Tx): Repos {
  return {
    ledger: createLedgerRepo(tx),
    outbox: createOutboxRepo(tx),
    identity: createIdentityRepo(tx),
    accounts: createAccountRepo(tx),
    links: createLinkRepo(tx),
    deposits: createDepositRepo(tx),
    webhooks: createWebhookRepo(tx),
  };
}
