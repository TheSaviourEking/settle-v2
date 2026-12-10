import { loadEnv, type Env } from "@settle/config";
import { newId } from "@settle/contracts";
import { useTestDb, type TestDb } from "@settle/persistence/testing";
import type { FakeChain, FakeNotifier } from "@settle/fakes";
import { createFakeChain, createFakeNotifier, createFakeSanctionsSource } from "@settle/fakes";
import { migrateFakes } from "@settle/persistence/fake-schema";
import type { Logger } from "@settle/ports";
import { beforeAll } from "vitest";
import { composeWorker } from "../compose.js";
import type { WorkerDeps } from "../types.js";

/** The not-me link secret the test worker derives tokens with (tests recompute them). */
export const NOT_ME_SECRET = "not-me-token-secret-0123456789abcdef";

export function testEnv(ownerUrl: string): Env {
  return loadEnv({
    NODE_ENV: "test",
    SETTLE_ENV: "ci",
    EMAIL_PROVIDER: "fake",
    SMS_PROVIDER: "fake",
    PROVIDERS: "fake",
    DATABASE_URL: ownerUrl,
    DATABASE_APP_URL: "postgres://unused:unused@localhost:1/unused",
    CODE_PEPPER: "p".repeat(32),
    WEB_ORIGIN: "http://localhost:3000",
    CHAIN_HOOK_SECRET: "chain-hook-secret-0123456789",
    BASE_START_BLOCK: "1",
    NOT_ME_TOKEN_SECRET: NOT_ME_SECRET,
  });
}

export type Harness = {
  t: TestDb;
  /** Fresh deps over the shared test database; `over` replaces any of them. */
  deps(over?: Partial<WorkerDeps>): WorkerDeps;
  chain: FakeChain;
  notifier: FakeNotifier;
  logs: Array<{ event: string } & Record<string, unknown>>;
};

export function useWorker(): Harness {
  const t = useTestDb();
  let base: WorkerDeps | undefined;
  const logs: Harness["logs"] = [];
  const log: Logger = {
    info: (event, fields) => void logs.push({ event, ...fields }),
    warn: (event, fields) => void logs.push({ event, ...fields }),
    error: (event, fields) => void logs.push({ event, ...fields }),
    child: () => log,
  };
  beforeAll(async () => {
    // What `migrate --with-fakes` does in dev, e2e and fake-provider staging: composeWorker never does.
    await migrateFakes(t.ownerUrl);
    // The sanctions list source on the fake store, which tests steer with setList and failNext.
    base = { ...(await composeWorker(testEnv(t.ownerUrl), { db: t.db, log })).deps, sanctionsSource: createFakeSanctionsSource({ db: t.db }) };
  });
  return {
    t,
    logs,
    get chain() {
      return createFakeChain({ db: t.db });
    },
    get notifier() {
      return createFakeNotifier({ db: t.db });
    },
    deps(over = {}) {
      if (!base) throw new Error("useWorker() is only available inside tests");
      return { ...base, ...over };
    },
  };
}

export const EMAIL = "ada@example.com";

/** A user with an email contact. Enqueues their wallet.provision exactly as sign-up does. */
export async function seedUser(h: Harness, over: { contact?: { kind: "email" | "phone"; value: string } | null } = {}): Promise<string> {
  const userId = newId();
  const contact = over.contact === undefined ? { kind: "email" as const, value: EMAIL } : over.contact;
  await h.deps().uow.run(async (r) => {
    await r.accounts.insertUser({ id: userId, username: "ada", displayName: "Ada Okonkwo", now: new Date() });
    if (contact) await r.accounts.insertContact({ userId, contact });
    await r.outbox.enqueue({ topic: "wallet.provision", key: `user:${userId}`, payload: { userId } });
  });
  return userId;
}

export type OutboxRow = { id: string; topic: string; key: string; status: string; attempts: number; last_error: string | null; in_future_s: number };

export async function outboxRows(h: Harness, topic?: string): Promise<OutboxRow[]> {
  return h.t.owner<OutboxRow[]>`
    select id, topic, key, status, attempts, last_error, extract(epoch from (available_at - now()))::float as in_future_s
    from outbox ${topic ? h.t.owner`where topic = ${topic}` : h.t.owner``} order by created_at, id`;
}

/**
 * The database's clock. The outbox claim compares `available_at` with database time, so a test clock that dates
 * due-now messages starts from this, never from the host's clock (the Docker VM's can lag the host's by a minute).
 */
export async function dbNow(h: Harness): Promise<Date> {
  const [r] = await h.t.owner<{ now: Date }[]>`select clock_timestamp() as now`;
  if (!r) throw new Error("no database time");
  return r.now;
}

export async function enqueue(h: Harness, topic: string, key: string, payload: unknown): Promise<void> {
  await h.deps().uow.run((r) => r.outbox.enqueue({ topic, key, payload }));
}

export async function walletAddress(h: Harness, userId: string): Promise<string> {
  const [row] = await h.t.owner<{ address: string }[]>`select address from wallet_addresses where user_id = ${userId}`;
  if (!row) throw new Error("no wallet address");
  return row.address;
}

