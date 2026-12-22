import * as Sentry from "@sentry/node";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";
import { redact } from "./redact.js";
import { createSentryReporter, scrubEvent } from "./sentry.js";

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/dGhlLWRldmljZS1hZGRyZXNz";
const P256DH = "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";
const AUTH = "tBHItJI5svbpez7KI4CCXg";
/** A contact no pattern of `redact` would catch by itself. */
const NAME = "Adaeze Okafor-Nwosu";
const LEAKS = [ENDPOINT, "dGhlLWRldmljZS1hZGRyZXNz", P256DH, AUTH, NAME, "Nwosu"];
const clean = (text: string): void => {
  for (const leak of LEAKS) expect(text, leak).not.toContain(leak);
};

/** What the database driver throws: its `detail` quotes the values. */
const driverError = (message: string, detail: string) => Object.assign(new Error(message), { name: "PostgresError", detail, code: "23505" });

const PUSH_QUERY = 'insert into "push_subscriptions" ("endpoint", "p256dh", "auth") values ($1, $2, $3)';
const pushError = () =>
  new DrizzleQueryError(PUSH_QUERY, [ENDPOINT, P256DH, AUTH], driverError('duplicate key value violates unique constraint "push_subscriptions_endpoint_key"', `Key (endpoint)=(${ENDPOINT}) already exists.`));
const CONTACT_QUERY = 'insert into "contacts" ("kind", "value", "display_name") values ($1, $2, $3)';
const contactError = () =>
  new DrizzleQueryError(CONTACT_QUERY, ["email", "adaeze@okafor.studio", `${NAME}\n    at home`], driverError("value too long for type character varying(64)", `Failing row contains (1, ${NAME}).`));

afterEach(async () => {
  await Sentry.close();
});

describe.each([
  ["push_subscriptions", pushError, PUSH_QUERY, "duplicate key value violates unique constraint"],
  ["contacts", contactError, CONTACT_QUERY, "value too long for type character varying(64)"],
])("a failed query on %s", (_table, make, query, cause) => {
  it("is logged with the query and the database's error, and no values", () => {
    const lines: string[] = [];
    const log = createLogger({ service: "api", env: "ci", sink: (l) => lines.push(l) });
    const err = make();
    log.error("api.error", { message: "unhandled error", err, again: { stack: err.stack, text: String(err), wrapped: new Error("outer", { cause: err }) } }, err);
    const all = lines.join("\n");
    clean(all);
    expect(all).not.toContain("adaeze@");
    expect(all).toContain(JSON.stringify(query).slice(1, -1));
    expect(all).toContain(JSON.stringify(cause).slice(1, -1));
  });

  it("reaches the error reporter with no values", async () => {
    const sent: string[] = [];
    const reporter = createSentryReporter("https://public@o0.ingest.invalid/0", {
      service: "api",
      env: "ci",
      transport: () => ({
        send: async (envelope) => (sent.push(JSON.stringify(envelope)), {}),
        flush: async () => true,
      }),
    });
    reporter.capture(new Error("the request failed", { cause: make() }), { err: make() });
    await Sentry.flush(2000);
    const all = sent.join("\n");
    clean(all);
    expect(all).toContain("Failed query");
    expect(all).toContain(cause.split("(")[0]);
  });
});

describe("scrubEvent and the database driver's own words", () => {
  it("cuts the values from every exception in the chain, and from the event message", () => {
    const err = pushError();
    const out = scrubEvent({ type: undefined, message: err.message, exception: { values: [{ type: "Error", value: err.message }, { type: "Error", value: String(err.stack) }] } });
    clean(JSON.stringify(out));
    expect(out.exception?.values?.[0]?.value).toContain(PUSH_QUERY);
  });

  it("cuts any quoted value from a database error in the chain, by its type", () => {
    const value = `cannot read "${NAME}" in column "name"`;
    const out = scrubEvent({ type: undefined, exception: { values: [{ type: "PostgresError", value }, { type: "Error", value: 'no route for "home"' }] } });
    expect(out.exception?.values?.map((v) => v.value)).toEqual(['cannot read "[redacted]"', 'no route for "home"']);
  });

  it("hides values in a detail field, and keeps which column and what was wrong", () => {
    expect(redact({ detail: `Key (endpoint)=(${ENDPOINT}) already exists.` })).toEqual({ detail: "Key (endpoint)=([redacted]) already exists." });
    expect(redact({ detail: `Key (user_id, name)=(1, ${NAME} (home)) is not present in table "users".` })).toEqual({ detail: 'Key (user_id, name)=([redacted]) is not present in table "users".' });
    expect(redact({ detail: `Key (lower(name))=(${NAME}) conflicts with existing key (lower(name))=(${NAME}).` })).not.toMatchObject({ detail: expect.stringContaining("Nwosu") });
    expect(redact(`invalid input syntax for type uuid: "${NAME}"`)).toBe('invalid input syntax for type uuid: "[redacted]"');
  });

  it("cuts the values of a query error that has been flattened into a plain object", () => {
    const flat = { query: PUSH_QUERY, params: [ENDPOINT, P256DH, AUTH], parameters: [NAME] };
    expect(redact(flat)).toEqual({ query: PUSH_QUERY, params: "[redacted]", parameters: "[redacted]" });
    expect(redact({ params: ["kept"] })).toEqual({ params: ["kept"] });
  });

  it("cuts params written with an escaped newline, as in a JSON string", () => {
    clean(redact(JSON.stringify({ m: pushError().message })) as string);
  });
});
