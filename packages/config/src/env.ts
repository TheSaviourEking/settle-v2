import { z } from "zod";

const empty = (v: unknown): unknown => (v === "" ? undefined : v);
const bool = z.enum(["true", "false"]).transform((v) => v === "true");

const schema = z
  .object({
    /** No default: an unset value must fail, never silently become non-production. */
    NODE_ENV: z.enum(["development", "test", "production"]),
    PROVIDERS: z.enum(["fake", "real"]),
    /** Owner connection: migrations and the dev-only fake schema. Never used to serve requests. */
    DATABASE_URL: z.string().url(),
    /** App connection: a LOGIN role that is a member of settle_app. */
    DATABASE_APP_URL: z.string().url(),
    CODE_PEPPER: z.string().min(32, "must be at least 32 characters"),
    WEB_ORIGIN: z.string().url(),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    EVM_RPC_BASE: z.preprocess(empty, z.string().url().optional()),
    ONSWITCH_BASE_URL: z.string().url().default("https://api.onswitch.xyz"),
    ONSWITCH_API_KEY: z.preprocess(empty, z.string().min(1).optional()),
    CHAIN_HOOK_SECRET: z.string().min(16, "must be at least 16 characters"),
    /** First block the worker scans on a fresh database: the deploy block, so never 0. */
    BASE_START_BLOCK: z
      .string()
      .regex(/^\d+$/, "must be a whole number")
      .default("1")
      .transform((v) => BigInt(v))
      .refine((v) => v >= 1n, "must be at least 1 (the deploy block)"),
    /** Registers the fakes' HTTP surface (/_test/*). Needs PROVIDERS=fake; refused in production. */
    ENABLE_TEST_ROUTES: bool.default("false"),
    /** Trust the right-most x-forwarded-for entry. Only behind a proxy that sets it. */
    TRUST_PROXY: bool.default("false"),
  })
  .superRefine((e, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    if (e.NODE_ENV === "production" && e.PROVIDERS === "fake") issue("PROVIDERS", "PROVIDERS=fake is refused in production");
    if (e.NODE_ENV === "production" && e.ONSWITCH_API_KEY?.startsWith("sandbox_")) {
      issue("ONSWITCH_API_KEY", "a sandbox key is refused in production");
    }
    if (e.NODE_ENV === "production" && e.ENABLE_TEST_ROUTES) issue("ENABLE_TEST_ROUTES", "ENABLE_TEST_ROUTES is refused in production");
    if (e.PROVIDERS === "real") {
      if (!e.ONSWITCH_API_KEY) issue("ONSWITCH_API_KEY", "required when PROVIDERS=real");
      if (!e.EVM_RPC_BASE) issue("EVM_RPC_BASE", "required when PROVIDERS=real");
    }
  });

export type Env = {
  nodeEnv: "development" | "test" | "production";
  providers: "fake" | "real";
  databaseUrl: string;
  databaseAppUrl: string;
  codePepper: string;
  /** Normalised to an origin (no path, no trailing slash). */
  webOrigin: string;
  apiPort: number;
  evmRpcBase: string | undefined;
  onswitchBaseUrl: string;
  onswitchApiKey: string | undefined;
  chainHookSecret: string;
  baseStartBlock: bigint;
  trustProxy: boolean;
  enableTestRoutes: boolean;
};

/** Parses and validates the environment, throwing one error that names every bad variable. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const r = schema.safeParse(source);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`);
    throw new Error(`Invalid environment:\n${lines.join("\n")}`);
  }
  const e = r.data;
  return {
    nodeEnv: e.NODE_ENV,
    providers: e.PROVIDERS,
    databaseUrl: e.DATABASE_URL,
    databaseAppUrl: e.DATABASE_APP_URL,
    codePepper: e.CODE_PEPPER,
    webOrigin: new URL(e.WEB_ORIGIN).origin,
    apiPort: e.API_PORT,
    evmRpcBase: e.EVM_RPC_BASE,
    onswitchBaseUrl: e.ONSWITCH_BASE_URL,
    onswitchApiKey: e.ONSWITCH_API_KEY,
    chainHookSecret: e.CHAIN_HOOK_SECRET,
    baseStartBlock: e.BASE_START_BLOCK,
    trustProxy: e.TRUST_PROXY,
    enableTestRoutes: e.ENABLE_TEST_ROUTES,
  };
}
