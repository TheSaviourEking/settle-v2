/* eslint-disable @typescript-eslint/no-explicit-any -- parsed YAML is untyped */
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");
const yaml = (p: string): any => parse(read(p), { merge: true });

/**
 * spawn, awaited. Never spawnSync in these tests: a blocked worker thread misses vitest's RPC
 * heartbeat ("Timeout calling onTaskUpdate") when a parallel turbo run starves the CPU.
 */
function run(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { env: opts.env, cwd: opts.cwd });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    p.on("error", fail);
    p.on("close", (status) => done({ status, stdout, stderr }));
    p.stdin.on("error", () => {}); // a child that exits without reading stdin
    p.stdin.end(opts.input ?? "");
  });
}

/**
 * Probed once, at collection time: can this machine run `caddy adapt` in caddy:2.10.2 without pulling? On CI (CI=true)
 * the workflow pulls it first, so a missing image there fails the test instead of skipping it.
 */
const CADDY_IMAGE_HERE =
  process.env["CI"] === "true" || (await run("docker", ["image", "inspect", "caddy:2.10.2"]).catch(() => ({ status: 1 }))).status === 0;

type Service = Record<string, any>;
const merge = (a: any, b: any): any => {
  if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
  if (a && b && typeof a === "object" && typeof b === "object") {
    const out: any = { ...a };
    for (const k of Object.keys(b)) out[k] = k in a ? merge(a[k], b[k]) : b[k];
    return out;
  }
  return b;
};
/** A compose file as `docker compose -f base -f override` would see it, for the keys these tests read. */
const stack = (env: string): any => merge(yaml("deploy/compose.yml"), yaml(`deploy/compose.${env}.yml`));

const ENVS = ["staging", "production"] as const;
const ALL_ENVS = ["staging", "production", "local"] as const;
const DOCKERFILES = ["apps/api/Dockerfile", "apps/worker/Dockerfile", "apps/web/Dockerfile"];

describe("compose stacks", () => {
  const files = ["deploy/compose.yml", "deploy/compose.staging.yml", "deploy/compose.production.yml"];

  it("never publish ports: only the Caddy stack does", async () => {
    for (const f of files) {
      for (const [name, svc] of Object.entries<Service>(yaml(f).services ?? {})) {
        expect(svc["ports"], `${f} ${name}`).toBeUndefined();
        expect(svc["expose"], `${f} ${name}`).toBeUndefined();
      }
    }
    const caddy = yaml("deploy/caddy/compose.yml");
    expect(Object.values<Service>(caddy.services).flatMap((s) => s["ports"] ?? [])).toEqual(
      expect.arrayContaining([expect.stringMatching(/^80:80/), expect.stringMatching(/^443:443/)]),
    );
  });

  it("postgres is the postgres:17 + WAL-G image with a volume and no ports", async () => {
    const pg = yaml("deploy/compose.yml").services.postgres;
    expect(pg.image).toMatch(/^settle-postgres:/);
    expect(read("deploy/postgres/Dockerfile")).toMatch(/^FROM postgres:17/m);
    expect(pg.ports).toBeUndefined();
    expect(pg.volumes.join()).toContain("pgdata");
  });

  it("the postgres healthcheck checks the env file's owner and database, not a hard-coded name", async () => {
    const test = JSON.stringify(yaml("deploy/compose.yml").services.postgres.healthcheck.test);
    // $$ escapes compose interpolation, so the container's shell expands the env-file values.
    expect(test).toContain("pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}");
    expect(test).not.toMatch(/-U settle\b|-d settle\b/);
  });

  it("api, worker, web and migrate images follow SETTLE_APP_TAG (falling back to SETTLE_TAG); postgres and backup keep SETTLE_TAG", async () => {
    const base = yaml("deploy/compose.yml").services;
    for (const n of ["api", "worker", "web", "migrate"]) expect(base[n].image, n).toMatch(/^settle-[a-z]+:\$\{SETTLE_APP_TAG:-\$\{SETTLE_TAG:-latest\}\}$/);
    for (const n of ["postgres", "backup"]) expect(base[n].image, n).toBe("settle-postgres:${SETTLE_TAG:-latest}");
  });

  it("DATABASE_URL (the owner connection) is on migrate only, in no other service's environment or env file", async () => {
    for (const env of ALL_ENVS) {
      const s = stack(env);
      for (const [name, svc] of Object.entries<Service>(s.services)) {
        const keys = Array.isArray(svc["environment"]) ? svc["environment"].map((e: string) => e.split("=")[0]) : Object.keys(svc["environment"] ?? {});
        if (name === "migrate") expect(keys).not.toContain("DATABASE_URL"); // comes from the owner env file
        else expect(keys, `${env} ${name}`).not.toContain("DATABASE_URL");
      }
      const files = (name: string): string[] => [svcFiles(s.services[name])].flat(2);
      for (const name of ["api", "worker", "web", "admin-api"]) {
        expect(files(name).join(), `${env} ${name}`).not.toMatch(/owner/);
      }
      expect(files("migrate").join()).toMatch(/owner/);
      expect(files("backup").join()).toMatch(/owner/);
    }
    // The example files agree: DATABASE_URL lives only in the owner files.
    for (const f of readdirSync(resolve(root, "deploy/env")).filter((n) => n.endsWith(".example"))) {
      const has = /^DATABASE_URL=/m.test(read(`deploy/env/${f}`));
      expect(has, f).toBe(f.includes(".owner."));
    }
    // WAL-G and object-storage credentials are owner-file only (postgres, migrate, backup): never in api/worker.
    for (const f of readdirSync(resolve(root, "deploy/env")).filter((n) => n.endsWith(".example") && !n.includes(".owner."))) {
      expect(read(`deploy/env/${f}`), f).not.toMatch(/^(WALG_|AWS_)/m);
    }
    // api and worker receive the app login only.
    for (const env of ENVS) {
      const t = read(`deploy/env/${env}.env.example`);
      expect(t).toMatch(/^DATABASE_APP_URL=/m);
      for (const k of ["POSTGRES_PASSWORD", "POSTGRES_USER", "POSTGRES_DB", "DATABASE_URL"]) expect(t, `${env} ${k}`).not.toMatch(new RegExp(`^${k}=`, "m"));
    }
  });

  it("api and worker carry SETTLE_ENV, TRUST_PROXY and PUBLIC_API_URL", async () => {
    for (const env of ALL_ENVS) {
      const s = stack(env);
      for (const name of ["api", "worker"]) {
        expect(s.services[name].environment.SETTLE_ENV, `${env} ${name}`).toBe(env);
        expect(s.services[name].environment.PUBLIC_API_URL, `${env} ${name}`).toMatch(/^https:\/\/.+\/api$/);
        expect(String(s.services[name].environment.TRUST_PROXY)).toBe("true");
      }
    }
  });

  it("every service restarts unless stopped (migrate runs once) and has a memory limit", async () => {
    const limits: Record<string, string> = { postgres: "1g", api: "512m", worker: "512m", web: "768m", "admin-api": "192m" };
    const base = yaml("deploy/compose.yml").services;
    for (const [name, svc] of Object.entries<Service>(base)) {
      if (name === "migrate" || name === "backup") {
        expect(svc["restart"]).toBe("no");
        expect(svc["profiles"]).toContain("tools");
      } else {
        expect(svc["restart"], name).toBe("unless-stopped");
        expect(svc["mem_limit"], name).toBe(limits[name]);
      }
    }
  });

  it("api and worker healthchecks hit /v1/readyz on 4000 and :4100/healthz, with room for a slow handler", async () => {
    const base = yaml("deploy/compose.yml").services;
    expect(JSON.stringify(base.api.healthcheck.test)).toContain("4000/v1/readyz");
    expect(JSON.stringify(base.worker.healthcheck.test)).toContain("4100/healthz");
    for (const name of ["api", "worker"]) {
      const h = base[name].healthcheck;
      expect(h.retries).toBeGreaterThanOrEqual(5);
      expect(h.start_period).toBe("60s");
    }
  });

  it("migrate runs the migrate CLI from the worker image; only staging passes --with-fakes, by default, through MIGRATE_ARGS", async () => {
    for (const env of ENVS) {
      const m = stack(env).services.migrate;
      const cmd = (m.command as string[]).join(" ");
      expect(cmd).toContain("node packages/persistence/dist/migrate-cli.js");
      expect(cmd.includes("--with-fakes")).toBe(env === "staging");
    }
    // Staging can stop creating the fake schema (MIGRATE_ARGS=--no-fakes in deploy/.env) once it moves to PROVIDERS=real.
    expect(yaml("deploy/compose.staging.yml").services.migrate.command).toEqual(["node", "packages/persistence/dist/migrate-cli.js", "${MIGRATE_ARGS:---with-fakes}"]);
    expect(read("deploy/.env.example")).toMatch(/^MIGRATE_ARGS=$/m);
    expect(yaml("deploy/compose.yml").services.migrate.image).toBe(yaml("deploy/compose.yml").services.worker.image);
  });

  it("the staging and production overrides differ only in project name, host, env file, SETTLE_ENV, network and --with-fakes", async () => {
    const norm = (env: string): string => {
      const o = yaml(`deploy/compose.${env}.yml`);
      const text = JSON.stringify(o)
        .replaceAll(/PROD_(APP_)?HOST/g, "PRODUCTION_$1HOST").replaceAll(env, "ENV")
        .replaceAll(/PROD_(APP_)?HOST/g, "PRODUCTION_$1HOST").replaceAll(env.toUpperCase(), "ENV")
        .replace(/,"\$\{MIGRATE_ARGS:---with-fakes\}"/g, "");
      return text;
    };
    expect(norm("staging")).toBe(norm("production"));
    expect(yaml("deploy/compose.staging.yml").name).not.toBe(yaml("deploy/compose.production.yml").name);
  });

  it("the api/worker env examples list every config key the compose override does not set, optional overrides included", async () => {
    const envTs = read("packages/config/src/env.ts");
    const schemaKeys = [...envTs.slice(0, envTs.indexOf(".superRefine")).matchAll(/^ {4}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1] ?? "");
    const fromCompose = new Set(["NODE_ENV", "SETTLE_ENV", "TRUST_PROXY", "WEB_ORIGIN", "SITE_ORIGIN", "PUBLIC_API_URL", "DATABASE_URL", "API_PORT", "WORKER_HEALTH_PORT", "ONSWITCH_BASE_URL"]);
    for (const env of ENVS) {
      const t = read(`deploy/env/${env}.env.example`);
      const names = [...t.matchAll(/^([A-Z][A-Z0-9_]+)=$/gm)].map((m) => m[1] ?? "");
      for (const n of names) expect(schemaKeys, `${env}: ${n} is not a config key`).toContain(n);
      for (const k of schemaKeys.filter((k) => !fromCompose.has(k))) {
        if (env === "production" && (k === "ENABLE_TEST_ROUTES" || k === "TEST_ROUTES_KEY")) continue; // refused there
        expect(names, `${env} lacks ${k}`).toContain(k);
      }
      for (const k of ["ZEPTOMAIL_HOST", "SES_REGION", "SES_CONFIGURATION_SET", "BREVO_SMS_SENDER", "SES_FROM_NAME", "ZEPTOMAIL_FROM_NAME", "BREVO_FROM_NAME", "BASE_SCAN_MAX_BLOCKS"]) {
        expect(t, `${env} ${k}`).toMatch(new RegExp(`#[^\\n]*\\n${k}=$`, "m")); // with a comment above it
      }
      expect(t).toMatch(/api\.zeptomail\.eu/);
    }
  });

  it("env example files list names only, and real env files are gitignored", async () => {
    for (const f of readdirSync(resolve(root, "deploy/env")).filter((n) => n.endsWith(".example"))) {
      for (const line of read(`deploy/env/${f}`).split("\n").filter((l) => /^[A-Z]/.test(l))) {
        expect(line, `${f}: ${line}`).toMatch(/^[A-Z0-9_]+=$/);
      }
    }
    expect(read(".gitignore")).toMatch(/deploy\/env\/\*\.env\b/);
  });
});

describe("the admin service", () => {
  it("admin-api has a 192m memory limit and only the admin env file", async () => {
    const base = yaml("deploy/compose.yml").services["admin-api"];
    expect(base.mem_limit).toBe("192m");
    expect(base.restart).toBe("unless-stopped");
    // The api image, its admin entry point.
    expect(base.image).toBe(yaml("deploy/compose.yml").services.api.image);
    expect(base.command).toEqual(["node", "dist/admin/main.js"]);
    expect(JSON.stringify(base.healthcheck.test)).toContain("4001/healthz");
    for (const env of ALL_ENVS) {
      const s = stack(env);
      const admin = s.services["admin-api"];
      expect(admin.env_file, env).toEqual([`env/${env}.admin.env`]);
      expect(admin.environment.SETTLE_ENV, env).toBe(env);
      expect(String(admin.environment.TRUST_PROXY), env).toBe("true");
      expect(Object.keys(admin.environment), env).not.toContain("DATABASE_APP_URL");
      expect(admin.networks.default.aliases, env).toEqual([`admin-api-${env === "local" ? "staging" : env}`]);
      // The customer api and worker never get the admin env file; admin-api never gets theirs.
      for (const name of ["api", "worker", "web", "migrate", "backup"]) {
        expect(JSON.stringify(s.services[name].env_file ?? []), `${env} ${name}`).not.toMatch(/admin/);
      }
    }
    for (const env of ENVS) {
      const t = read(`deploy/env/${env}.admin.env.example`);
      for (const k of ["DATABASE_ADMIN_URL", "ADMIN_ORIGIN", "ADMIN_RP_ID", "PII_KEYS", "PII_KEY_CURRENT", "EMAIL_PROVIDER", "EMAIL_FALLBACK", "SENTRY_DSN"]) {
        expect(t, `${env} ${k}`).toMatch(new RegExp(`^${k}=$`, "m"));
      }
      expect(t, env).not.toMatch(/^DATABASE_APP_URL=/m);
      expect(t, env).not.toMatch(/^(DATABASE_URL|CODE_PEPPER|CHAIN_HOOK_SECRET|NOT_ME_TOKEN_SECRET|ONSWITCH_API_KEY)=/m);
      expect(read(`deploy/env/${env}.env.example`), env).not.toMatch(/^DATABASE_ADMIN_URL=/m);
    }
  });
});

/** The top-level blocks of a Caddyfile: `{ label, body }`, body without its braces. */
function caddyBlocks(text: string): Array<{ label: string; body: string }> {
  const out: Array<{ label: string; body: string }> = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\S.*?)\s*\{\s*$/.exec(lines[i] ?? "");
    if (!m || (lines[i] ?? "").startsWith("#")) continue;
    const start = i;
    while (i < lines.length && lines[i] !== "}") i++;
    out.push({ label: m[1] ?? "", body: lines.slice(start + 1, i).join("\n") });
  }
  return out;
}

/** The directives at the top of a site block (one tab in), each with its own block if it has one. */
function topDirectives(body: string): Array<{ line: string; inner: string }> {
  const out: Array<{ line: string; inner: string }> = [];
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (!/^\t\S/.test(l) || /^\t#/.test(l)) continue;
    const line = l.trim();
    if (!line.endsWith("{")) {
      out.push({ line, inner: "" });
      continue;
    }
    const start = i;
    while (i < lines.length && lines[i] !== "\t}") i++;
    out.push({ line: line.replace(/\s*\{$/, ""), inner: lines.slice(start + 1, i).map((x) => x.trim()).join("\n") });
  }
  return out;
}

describe("Caddy: the admin console", () => {
  const caddyfile = read("deploy/Caddyfile");
  const blocks = caddyBlocks(caddyfile);
  const site = (label: string) => {
    const b = blocks.find((x) => x.label === label);
    if (!b) throw new Error(`no ${label} block`);
    return topDirectives(b.body);
  };

  it("the admin hosts proxy /api/admin to admin-api, serve /admin and /_next from web, and redirect the rest inside handle blocks", async () => {
    for (const [host, env] of [["{$PROD_ADMIN_HOST}", "production"], ["{$STAGING_ADMIN_HOST}", "staging"]] as const) {
      const d = site(host);
      expect(d.map((x) => x.line), host).toEqual(["import site", "handle_path /api/admin/*", "@console path /admin* /_next/*", "handle @console", "handle"]);
      expect(d[1]?.inner, host).toBe(`reverse_proxy admin-api-${env}:4001`);
      expect(d[3]?.inner, host).toBe(`reverse_proxy web-${env}:3000`);
      // `redir /admin` alone would read /admin as a path matcher with no target: Caddy refuses to load it.
      expect(d[4]?.inner, host).toBe("redir * /admin");
    }
  });

  it("the main hosts answer 404 for /admin and /api/admin before any other handle", async () => {
    for (const host of ["{$PROD_HOST}, {$PROD_APP_HOST}", "{$STAGING_HOST}, {$STAGING_APP_HOST}"]) {
      const d = site(host).map((x) => `${x.line} | ${x.inner}`);
      expect(d.slice(0, 3), host).toEqual(["import site | ", "handle /admin* | respond 404", "handle /api/admin/* | respond 404"]);
      expect(d[3], host).toMatch(/^handle_path \/api\/\* \| reverse_proxy api-/);
      expect(d[4], host).toMatch(/^handle \| reverse_proxy web-/);
    }
  });

  it("never a top-level respond or redir in a site block", async () => {
    for (const b of blocks.filter((x) => x.label.startsWith("{$"))) {
      for (const d of topDirectives(b.body)) expect(d.line, `${b.label}: ${d.line}`).not.toMatch(/^(respond|redir)\b/);
    }
  });

  // CI pulls the image (.github/workflows/ci.yml), so there the test always runs; locally, without docker or the image,
  // it shows as skipped with the reason in its name, never as a silent pass.
  it.skipIf(!CADDY_IMAGE_HERE)(`caddy:2.10.2 loads the Caddyfile and routes each host in the intended order${CADDY_IMAGE_HERE ? "" : " (SKIPPED: docker or the caddy:2.10.2 image is not here; run docker pull caddy:2.10.2)"}`, async () => {
    const hosts = { PROD_HOST: "v2.example.test", STAGING_HOST: "v2-staging.example.test", PROD_APP_HOST: "app.example.test", STAGING_APP_HOST: "v2-staging-app.example.test", PROD_ADMIN_HOST: "admin.example.test", STAGING_ADMIN_HOST: "v2-staging-admin.example.test" };
    const r = await run(
      "docker",
      ["run", "--rm", ...Object.entries(hosts).flatMap(([k, v]) => ["-e", `${k}=${v}`]), "-v", `${resolve(root, "deploy")}:/etc/caddy:ro`, "caddy:2.10.2", "caddy", "adapt", "--config", "/etc/caddy/Caddyfile"],
      { env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "" } },
    );
    expect(r.status, r.stderr).toBe(0);
    const routes = JSON.parse(r.stdout).apps.http.servers.srv0.routes as any[];
    /** One host's grouped (mutually exclusive) handle routes, in order: "path -> what it does". */
    const order = (host: string): string[] => {
      const site = routes.find((x) => x.match?.[0]?.host?.includes(host));
      const subs = (site?.handle?.[0]?.routes ?? []) as any[];
      const flat = (h: any): any[] => (h.handler === "subroute" ? h.routes.flatMap((y: any) => y.handle.flatMap(flat)) : [h]);
      return subs
        .filter((x) => x.group)
        .map((x) => {
          const did = x.handle.flatMap(flat).filter((h: any) => h.handler !== "rewrite")[0];
          const what = did.handler === "reverse_proxy" ? did.upstreams[0].dial : `${did.status_code}${did.headers?.Location ? ` ${did.headers.Location[0]}` : ""}`;
          return `${(x.match?.[0]?.path ?? ["*"]).join(" ")} -> ${what}`;
        });
    };
    for (const env of ["production", "staging"] as const) {
      const p = env === "production" ? "" : "v2-staging-";
      expect(order(`${p}admin.example.test`), env).toEqual([
        `/api/admin/* -> admin-api-${env}:4001`,
        `/admin* /_next/* -> web-${env}:3000`,
        "* -> 302 /admin",
      ]);
      // The site and the app route alike; the console is on neither.
      for (const host of env === "production" ? ["v2.example.test", "app.example.test"] : ["v2-staging.example.test", "v2-staging-app.example.test"]) expect(order(host), host).toEqual([
        "/api/admin/* -> 404",
        "/admin* -> 404",
        `/api/* -> api-${env}:4000`,
        `* -> web-${env}:3000`,
      ]);
    }
  }, 60_000);

  it("the caddy compose requires the app and admin hosts", async () => {
    const env = yaml("deploy/caddy/compose.yml").services.caddy.environment;
    const dotenv = read("deploy/.env.example");
    for (const k of ["PROD_APP_HOST", "STAGING_APP_HOST", "PROD_ADMIN_HOST", "STAGING_ADMIN_HOST"]) {
      expect(env[k]).toBe(`\${${k}:?set ${k} in deploy/.env}`);
      expect(dotenv).toMatch(new RegExp(`^${k}=$`, "m"));
    }
  });

  it("api, worker, web and admin-api agree on the app's and the site's address, and provider callbacks stay on the site", async () => {
    for (const [env, v] of [["production", "PROD"], ["staging", "STAGING"]] as const) {
      const services = yaml(`deploy/compose.${env}.yml`).services;
      for (const s of ["api", "worker", "web", "admin-api"]) {
        expect(services[s].environment.WEB_ORIGIN, `${env} ${s}`).toMatch(new RegExp(`^https://\\$\\{${v}_APP_HOST\\b`));
        expect(services[s].environment.SITE_ORIGIN, `${env} ${s}`).toMatch(new RegExp(`^https://\\$\\{${v}_HOST\\b`));
      }
      expect(services.api.environment.PUBLIC_API_URL, env).toBe(`https://\${${v}_HOST}/api`);
    }
    // The local rehearsal too: admin-api's emails link to the same addresses as the api's.
    const local = yaml("deploy/compose.local.yml").services;
    for (const k of ["WEB_ORIGIN", "SITE_ORIGIN"]) expect(local["admin-api"].environment[k], k).toBe(local.api.environment[k]);
  });
});

function svcFiles(svc: Service): unknown {
  return svc["env_file"] ?? [];
}

describe("images", () => {
  it.each(DOCKERFILES)("%s is multi-stage node:24-slim and runs as a non-root user", async (f) => {
    const text = read(f);
    expect(text.match(/^FROM /gm)?.length).toBeGreaterThanOrEqual(2);
    expect(text).toMatch(/^FROM node:24-slim/m);
    expect(text).toMatch(/^ENV NODE_ENV=production/m);
    const users = [...text.matchAll(/^USER (\S+)/gm)].map((m) => m[1]);
    expect(users.length).toBeGreaterThan(0);
    expect(users.at(-1)).toBe("node");
  });

  it("the worker image carries the migrations and the migrate CLI; api and worker use pnpm deploy --prod", async () => {
    expect(read("apps/worker/Dockerfile")).toMatch(/pnpm.*deploy.*--prod/);
    expect(read("apps/api/Dockerfile")).toMatch(/pnpm.*deploy.*--prod/);
    // persistence is a workspace dependency of the worker, so its dist and migrations ship with it.
    expect(read("apps/worker/Dockerfile")).toMatch(/migrations/);
  });

  it("the api image carries admin-api: the WebAuthn adapter as a runtime dependency and dist/admin/main.js", async () => {
    const dockerfile = read("apps/api/Dockerfile");
    // Builds @settle/api and every workspace package it depends on, then ships its production dependencies.
    expect(dockerfile).toMatch(/turbo build --filter=@settle\/api\.\.\./);
    expect(dockerfile).toMatch(/--filter @settle\/api deploy --prod/);
    const pkg = JSON.parse(read("apps/api/package.json"));
    expect(pkg.dependencies["@settle/adapter-webauthn"]).toBe("workspace:*");
    expect(pkg.devDependencies?.["@settle/adapter-webauthn"]).toBeUndefined();
    expect(JSON.parse(read("packages/adapter-webauthn/package.json")).dependencies["@simplewebauthn/server"]).toMatch(/^\d+\.\d+\.\d+$/);
    // src/admin/main.ts compiles to dist/admin/main.js (rootDir src, outDir dist), which compose runs.
    expect(existsSync(resolve(root, "apps/api/src/admin/main.ts"))).toBe(true);
    const tsconfig = JSON.parse(read("apps/api/tsconfig.json"));
    expect(tsconfig.compilerOptions).toMatchObject({ rootDir: "src", outDir: "dist" });
    expect(JSON.stringify(JSON.parse(read("apps/api/tsconfig.build.json")).exclude ?? [])).not.toMatch(/admin/);
    expect(yaml("deploy/compose.yml").services["admin-api"].command).toEqual(["node", "dist/admin/main.js"]);
    // The build context keeps the adapter's source (only its fixtures and tests are ignored).
    expect(read(".dockerignore")).not.toMatch(/webauthn|^packages\b/m);
  });

  it("the web image is Next's standalone output", async () => {
    expect(read("apps/web/Dockerfile")).toContain(".next/standalone");
    expect(read("apps/web/next.config.ts")).toMatch(/output:\s*"standalone"/);
  });

  it(".dockerignore keeps env files, docs, fixtures and tests out of the build context", async () => {
    expect(existsSync(resolve(root, ".dockerignore"))).toBe(true);
    const lines = read(".dockerignore").split("\n").map((l) => l.trim());
    for (const want of [".env*", "**/.env*", "docs", "**/fixtures", "**/*.test.ts", "deploy/env", "node_modules", ".git"]) {
      expect(lines, want).toContain(want);
    }
  });
});

describe("Caddy", () => {
  const caddyfile = read("deploy/Caddyfile");

  it("never configures trusted_proxies, and strips /api with handle_path", async () => {
    expect(caddyfile).not.toMatch(/trusted_proxies/);
    expect(caddyfile).toMatch(/handle_path \/api\/\*/);
  });

  it("sends HSTS only to real hosts, never to localhost", async () => {
    const m = /(@\w+) not host ([^\n]*)\n\s*header \1 Strict-Transport-Security/.exec(caddyfile);
    expect(m, "HSTS must sit behind a not-host matcher").not.toBeNull();
    expect(m?.[2]).toMatch(/\blocalhost\b/);
    expect(m?.[2]).toMatch(/127\.0\.0\.1/);
    // No unconditional HSTS inside a bare header block.
    expect(caddyfile.replace(/header @\w+ Strict-Transport-Security[^\n]*/, "")).not.toMatch(/Strict-Transport-Security/);
  });

  it("serves both hosts, compresses, sets security headers and caps bodies at 1 MB", async () => {
    for (const h of ["PROD_HOST", "STAGING_HOST", "PROD_APP_HOST", "STAGING_APP_HOST"]) expect(caddyfile).toContain(`{$${h}}`);
    expect(caddyfile).toMatch(/encode zstd gzip/);
    expect(caddyfile).toMatch(/X-Content-Type-Options "?nosniff/);
    expect(caddyfile).toMatch(/Referrer-Policy "?strict-origin-when-cross-origin/);
    expect(caddyfile).toMatch(/frame-ancestors 'none'/);
    expect(caddyfile).toMatch(/max_size 1MB/);
    expect(caddyfile).toMatch(/reverse_proxy web[-a-z]*:3000/);
    expect(caddyfile).toMatch(/reverse_proxy api[-a-z]*:4000/);
  });

  it("admits 16 MB on exactly the two document uploads and keeps 1 MB for every other path", async () => {
    const uploads = "/api/v1/verify/document /api/v1/recovery/document";
    expect(caddyfile).toContain(`@upload path ${uploads}\n`);
    expect(caddyfile).toContain(`@notupload not path ${uploads}\n`);
    expect(caddyfile).toMatch(/request_body @upload \{\s*max_size 16MB\s*\}/);
    expect(caddyfile).toMatch(/request_body @notupload \{\s*max_size 1MB\s*\}/);
    // No other body limit applies to every path.
    expect(caddyfile.match(/request_body/g)).toHaveLength(2);
  });

  it("the Caddy stack joins both environments' networks and is shared", async () => {
    const c = yaml("deploy/caddy/compose.yml");
    const nets = Object.values<any>(c.networks);
    expect(nets).toHaveLength(2);
    for (const n of nets) expect(n.external).toBe(true);
    expect(nets.map((n) => n.name).sort()).toEqual(["settle-production", "settle-staging"]);
    expect(c.services.caddy.image).toMatch(/^caddy:2\.\d+\.\d+$/);
    expect(c.services.caddy.restart).toBe("unless-stopped");
  });
});

describe("Caddy starts with only staging deployed", () => {
  // Bootstrap creates both environments' networks, so no network Caddy needs waits on a production deploy.
  const created = [...read("deploy/bootstrap.sh").matchAll(/docker network create (\S+)/g)].map((m) => m[1]);
  const bootstrapNets = (): string[] => {
    const envs = /ENVIRONMENTS=\(([^)]*)\)/.exec(read("deploy/bootstrap.sh"))?.[1]?.split(/\s+/).filter(Boolean) ?? [];
    return created.flatMap((c) => (c === '"settle-$e"' || c === "settle-$e" ? envs.map((e) => `settle-${e}`) : [c ?? ""]));
  };

  it("every network the Caddy stack joins is external and created by bootstrap, not by an environment's deploy", async () => {
    const c = yaml("deploy/caddy/compose.yml");
    const wanted = Object.values<any>(c.networks).map((n) => n.name as string);
    expect(bootstrapNets().sort()).toEqual(expect.arrayContaining(wanted.sort()));
    expect(read("deploy/bootstrap.sh")).toMatch(/docker network inspect "?settle-\$e"? >\/dev\/null 2>&1 \|\| docker network create "?settle-\$e"?/);
  });

  it("the environments use those networks as external (no project owns or removes them)", async () => {
    for (const env of ENVS) {
      const net = yaml(`deploy/compose.${env}.yml`).networks.default;
      expect(net, env).toEqual({ name: `settle-${env}`, external: true });
    }
  });

  it("the Caddy stack resolves with only the staging host's stack deployed (docker compose config), when docker is available", async () => {
    const probe = await run("docker", ["compose", "version"]).catch(() => ({ status: 1 }));
    if (probe.status !== 0) return; // no docker here: the static checks above still hold
    const r = await run("docker", ["compose", "-f", resolve(root, "deploy/caddy/compose.yml"), "config", "--quiet"], {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "",
        STAGING_HOST: "staging.example.test",
        PROD_HOST: "v2.example.test",
        STAGING_APP_HOST: "app.staging.example.test",
        PROD_APP_HOST: "app.example.test",
        STAGING_ADMIN_HOST: "v2-staging-admin.settleme.cash",
        PROD_ADMIN_HOST: "admin.example.test",
      },
    });
    expect(r.status, r.stderr).toBe(0);
  });

  it("the server runbook starts Caddy after bootstrap and before the first deploy (deploy.sh polls readyz through it)", async () => {
    const server = read("docs/runbooks/server.md");
    const caddy = server.search(/## \d+\. Start Caddy/);
    const firstDeploy = server.search(/## \d+\. Pin the base images/);
    expect(caddy).toBeGreaterThan(0);
    expect(caddy).toBeLessThan(firstDeploy);
    expect(server).not.toMatch(/After the first deploy of \*\*both\*\* environments/);
    const deploy = read("docs/runbooks/deploy.md");
    expect(deploy.indexOf("Start Caddy")).toBeGreaterThanOrEqual(0);
    expect(deploy.indexOf("Start Caddy")).toBeLessThan(deploy.indexOf("scripts/deploy.sh staging"));
  });
});

describe("web Sentry", () => {
  it("scrubs: no default PII, redact in beforeSend, query strings stripped, replay off", async () => {
    // Next inlines only dot access of NEXT_PUBLIC_* in client code.
    expect(read("apps/web/sentry.client.config.ts")).toMatch(/process\.env\.NEXT_PUBLIC_SENTRY_DSN/);
    for (const f of ["apps/web/sentry.server.config.ts", "apps/web/sentry.client.config.ts"]) {
      const t = read(f);
      expect(t, f).toMatch(/sendDefaultPii:\s*false/);
      expect(t, f).toMatch(/beforeSend/);
      expect(t, f).toMatch(/scrubWebEvent|redact/);
    }
    expect(read("apps/web/sentry.client.config.ts")).toMatch(/replaysSessionSampleRate:\s*0/);
    expect(read("apps/web/sentry.client.config.ts")).toMatch(/replaysOnErrorSampleRate:\s*0/);
    expect(read("apps/web/instrumentation.ts")).toMatch(/sentry\.server\.config/);
  });
});

/** Runs a copy of scripts/deploy.sh inside a throwaway git repo (the script finds its repo from its own path). */
async function deployDryRun(args: string[], extraEnv: Record<string, string> = {}, staleLocalMain = false): Promise<{ status: number | null; out: string; err: string; sha: Record<string, string> }> {
  const dir = mkdtempSync(join(tmpdir(), "settle-deploy-test-"));
  try {
    mkdirSync(join(dir, "scripts"));
    cpSync(resolve(root, "scripts/deploy.sh"), join(dir, "scripts/deploy.sh"));
    const git = async (...a: string[]): Promise<string> =>
      (await run("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a])).stdout.trim();
    await git("init", "-q", "-b", "main");
    await git("commit", "-q", "--allow-empty", "-m", "on main");
    const main = await git("rev-parse", "HEAD");
    await git("update-ref", "refs/remotes/origin/main", main);
    await git("checkout", "-q", "-b", "side");
    await git("commit", "-q", "--allow-empty", "-m", "side only");
    const side = await git("rev-parse", "HEAD");
    await git("update-ref", "refs/remotes/origin/staging", side);
    // A stale local branch: `main` here points at a commit that is NOT on origin/main.
    if (staleLocalMain) await git("branch", "-f", "main", side);
    const r = await run("bash", [join(dir, "scripts/deploy.sh"), ...args.map((a) => a.replace("$MAIN", main).replace("$SIDE", side))], {
      env: { PATH: process.env["PATH"] ?? "", DEPLOY_DRY_RUN: "1", STAGING_HOST: "staging.example.test", PROD_HOST: "v2.example.test", ...extraEnv },
    });
    return { status: r.status, out: r.stdout, err: r.stderr, sha: { main, side } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("scripts/deploy.sh", () => {
  const script = read("scripts/deploy.sh");

  it("is strict bash and has a dry-run mode that echoes instead of running", async () => {
    expect(script).toMatch(/^#!\/usr\/bin\/env bash/);
    expect(script).toMatch(/^set -euo pipefail/m);
    expect(script).toContain("DEPLOY_DRY_RUN");
  });

  it("builds, then migrates, then brings the stack up, then polls readyz for 120 s", async () => {
    const r = await deployDryRun(["staging"]);
    expect(r.status, r.err).toBe(0);
    const at = (needle: RegExp): number => {
      const i = r.out.search(needle);
      expect(i, String(needle)).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [/git fetch/, /docker build .*apps\/api\/Dockerfile/, /docker build .*apps\/worker\/Dockerfile/, /docker build .*apps\/web\/Dockerfile/, /--profile tools run --rm migrate/, /docker compose [^\n]* up -d/, /https:\/\/staging\.example\.test\/api\/v1\/readyz/].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(r.out).toMatch(/120/);
    // Connects as the deploy user, to the host's own checkout, with the environment's compose files.
    expect(r.out).toContain("deploy@staging.example.test");
    expect(r.out).toContain("/srv/settle/staging/repo");
    expect(r.out).toContain("-f compose.yml -f compose.staging.yml");
    // The default ref is the tip of origin/staging.
    expect(r.out).toContain("origin/staging");
  });

  it("migrates with the environment's own override (the --with-fakes default comes from the staging override)", async () => {
    expect(script).not.toMatch(/run --rm migrate[^\n]*--with-fakes/);
    expect(script).toMatch(/migrate/);
  });

  it("images are tagged per environment, so staging and production never share a tag on one box", async () => {
    expect(script).toMatch(/SETTLE_TAG="?\$\{?ENVIRONMENT/);
    expect(script).toMatch(/SETTLE_APP_TAG="?\$\{?ENVIRONMENT\}?-\$\{?SHORT/);
  });

  it("production deploys default to origin/main and use the production host", async () => {
    const r = await deployDryRun(["production"]);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain("origin/main");
    expect(r.out).toContain("deploy@v2.example.test");
    expect(r.out).toContain("/srv/settle/production/repo");
    expect(r.out).toContain("https://v2.example.test/api/v1/readyz");
  });

  it("refuses production for a ref that is not on origin/main, before touching the host", async () => {
    const off = await deployDryRun(["production", "$SIDE"]);
    expect(off.status).not.toBe(0);
    expect(off.err).toMatch(/not on origin\/main/);
    expect(off.out).not.toMatch(/ssh /);
    const on = await deployDryRun(["production", "$MAIN"]);
    expect(on.status, on.err).toBe(0);
    // The host re-checks on its own clone: the same refusal sits in the remote script.
    expect(script).toMatch(/merge-base --is-ancestor .*origin\/main/);
    expect(on.out).toMatch(/merge-base --is-ancestor/);
  });

  it("a bare branch name deploys the fetched origin tip, never a stale local branch (host and local guard)", async () => {
    expect(script).toMatch(/origin\/\$REF\^\{commit\}/);
    const r = await deployDryRun(["staging", "main"]);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toMatch(/TARGET="origin\/\$REF"|origin\/\$REF/);
    // In the dry-run repo a local `main` exists and so does origin/main; a stale local branch must not
    // win: make origin/main differ from local main and check production judges origin's tip.
    const bare = await deployDryRun(["production", "main"], {}, true);
    expect(bare.status, bare.err).toBe(0); // origin/main (on main) wins over the stale local main
    const stale = await deployDryRun(["production", "side"]);
    expect(stale.status).not.toBe(0); // origin/side does not exist; the local `side` is off main
    expect(stale.err).toMatch(/not on origin\/main/);
  });

  it("distinguishes the host's production refusal from a build or migration failure, and validates the ssh target", async () => {
    expect(script).toMatch(/3\) die "the host refused/);
    expect(script).toMatch(/the build or migration failed/);
    const bad = await deployDryRun(["staging"], { DEPLOY_SSH_TARGET: "-oProxyCommand=evil" });
    expect(bad.status).not.toBe(0);
    expect(bad.err).toContain("DEPLOY_SSH_TARGET");
  });

  it("staging accepts any ref; bad environments and odd refs are refused", async () => {
    expect((await deployDryRun(["staging", "$SIDE"])).status).toBe(0);
    expect((await deployDryRun(["qa"])).status).not.toBe(0);
    expect((await deployDryRun([])).status).not.toBe(0);
    expect((await deployDryRun(["staging", "--upload-pack=evil"])).status).not.toBe(0);
    expect((await deployDryRun(["staging", "a b; rm -rf /"])).status).not.toBe(0);
  });

  it("needs the environment's host", async () => {
    const r = await deployDryRun(["staging"], { STAGING_HOST: "" });
    expect(r.status).not.toBe(0);
    expect(r.err).toContain("STAGING_HOST");
  });

  it("a failed build or migrate leaves the running containers alone (nothing is recreated before them)", async () => {
    expect(script).toMatch(/set -euo pipefail/);
    const remote = script.slice(script.indexOf("docker build"));
    expect(remote.indexOf("run --rm migrate")).toBeLessThan(remote.indexOf("up -d"));
    expect(script).not.toMatch(/docker compose[^\n]* (down|rm|stop)\b/);
  });
});

/**
 * Runs deploy.sh's remote half (the heredoc the host executes) locally, against a scratch "/srv/settle"
 * with stub git and docker on PATH. `fail` makes the stub docker exit 1 on the first call matching it.
 * Returns the docker calls (each with the SETTLE_TAG, SETTLE_APP_TAG and MIGRATE_ARGS it saw).
 */
type AdminPrereq = "admin.env" | "PROD_APP_HOST" | "STAGING_APP_HOST" | "PROD_ADMIN_HOST" | "STAGING_ADMIN_HOST";
async function remoteRun(
  env: "staging" | "production",
  opts: { fail?: RegExp; dotenv?: string; omit?: AdminPrereq[]; emptyHost?: AdminPrereq } = {},
): Promise<{ status: number | null; out: string; err: string; calls: string[] }> {
  const script = read("scripts/deploy.sh");
  const body = /cat <<'REMOTE'\n([\s\S]*?)\nREMOTE\n/.exec(script)?.[1];
  if (!body) throw new Error("no REMOTE heredoc in deploy.sh");
  const dir = mkdtempSync(join(tmpdir(), "settle-remote-test-"));
  try {
    const repo = join(dir, "srv", env, "repo");
    mkdirSync(join(repo, "deploy"), { recursive: true });
    // What the host must have first: the admin console's env file (D28), and the app and admin hosts in deploy/.env.
    const omit = new Set(opts.omit ?? []);
    const adminHosts = (["STAGING_APP_HOST", "PROD_APP_HOST", "STAGING_ADMIN_HOST", "PROD_ADMIN_HOST"] as const)
      .filter((k) => !omit.has(k))
      .map((k) => `${k}=${opts.emptyHost === k ? "" : `${k.startsWith("PROD") ? "p" : "s"}a.example.test`}\n`)
      .join("");
    writeFileSync(join(repo, "deploy/.env"), (opts.dotenv ?? "STAGING_HOST=s.example.test\nPROD_HOST=p.example.test\n") + adminHosts);
    mkdirSync(join(repo, "deploy/env"));
    if (!omit.has("admin.env")) writeFileSync(join(repo, `deploy/env/${env}.admin.env`), "ADMIN_RP_ID=\n");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "calls.log");
    writeFileSync(join(bin, "git"), `#!/usr/bin/env bash
case "$*" in
  "rev-parse --short=12 "*) echo 0123456789ab ;;
  "rev-parse HEAD"|"rev-parse --verify"*) echo 0123456789abcdef0123456789abcdef01234567 ;;
esac
exit 0
`);
    writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
echo "SETTLE_TAG=\${SETTLE_TAG:-} SETTLE_APP_TAG=\${SETTLE_APP_TAG:-} MIGRATE_ARGS=\${MIGRATE_ARGS-unset} :: $*" >> "${log}"
if [ -n "\${FAIL_ON:-}" ] && [[ "$*" =~ $FAIL_ON ]]; then exit 1; fi
# Like the real one, \`run\` attaches stdin, which on the host is the rest of the piped deploy script.
case "$*" in *" run --rm "*) cat >/dev/null ;; esac
case "$*" in "network inspect"*) exit 1 ;; esac
exit 0
`);
    chmodSync(join(bin, "git"), 0o755);
    chmodSync(join(bin, "docker"), 0o755);
    const text = body.replaceAll("/srv/settle/", `${join(dir, "srv")}/`);
    const r = await run("bash", ["-s", "--", env, "main"], {
      input: text,
      env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, ...(opts.fail ? { FAIL_ON: opts.fail.source } : {}) },
    });
    const calls = existsSync(log) ? read(log).split("\n").filter(Boolean) : [];
    return { status: r.status, out: r.stdout, err: r.stderr, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("deploy.sh on the host (stub git and docker)", () => {
  const idx = (calls: string[], re: RegExp): number => calls.findIndex((c) => re.test(c));

  it("builds {env}-{sha} images, migrates with that tag, retags {env} only after migrate succeeds, then brings the stack up on {env}", async () => {
    const r = await remoteRun("staging");
    expect(r.status, r.err).toBe(0);
    const c = r.calls;
    for (const app of ["api", "worker", "web"]) {
      const b = c[idx(c, new RegExp(`build -f apps/${app}/Dockerfile`))] ?? "";
      expect(b, app).toContain(`-t settle-${app}:staging-0123456789ab`);
      expect(b, app).not.toMatch(new RegExp(`-t settle-${app}:staging(\\s|$)`));
    }
    const migrate = idx(c, /run --rm migrate/);
    expect(c[migrate]).toMatch(/SETTLE_TAG=staging SETTLE_APP_TAG=staging-0123456789ab /);
    const tags = c.map((x, i) => [x, i] as const).filter(([x]) => / :: tag /.test(x));
    expect(tags.map(([x]) => x.split(" :: ")[1])).toEqual([
      "tag settle-api:staging-0123456789ab settle-api:staging",
      "tag settle-worker:staging-0123456789ab settle-worker:staging",
      "tag settle-web:staging-0123456789ab settle-web:staging",
    ]);
    for (const [, i] of tags) expect(i).toBeGreaterThan(migrate);
    const up = idx(c, / up -d/);
    expect(up).toBeGreaterThan(Math.max(...tags.map(([, i]) => i)));
    expect(c[up]).toMatch(/SETTLE_TAG=staging SETTLE_APP_TAG=staging /);
  });

  it("a failed migration retags nothing, starts nothing, and says the previous containers are still running", async () => {
    const r = await remoteRun("staging", { fail: /run --rm migrate/ });
    expect(r.status).toBe(1);
    expect(r.calls.some((x) => / :: tag /.test(x))).toBe(false);
    expect(r.calls.some((x) => / up -d/.test(x))).toBe(false);
    expect(r.err).toMatch(/previous containers are still running/);
  });

  it("a failed `up -d` exits 4 and never claims the previous containers are still running", async () => {
    const r = await remoteRun("staging", { fail: / up -d/ });
    expect(r.status).toBe(4);
    expect(r.err).not.toMatch(/still running/);
    expect(r.err).toMatch(/up -d had started/);
  });

  it("creates the environment's network when it is missing, before compose touches the stack", async () => {
    const r = await remoteRun("production");
    expect(r.status, r.err).toBe(0);
    const create = idx(r.calls, / :: network create settle-production$/);
    expect(create).toBeGreaterThanOrEqual(0);
    expect(create).toBeLessThan(idx(r.calls, /run --rm migrate/));
  });

  it("passes MIGRATE_ARGS from deploy/.env through to the migrator; production refuses --with-fakes", async () => {
    expect((await remoteRun("staging")).calls.find((x) => /run --rm migrate/.test(x))).toMatch(/MIGRATE_ARGS=--with-fakes /);
    const off = await remoteRun("staging", { dotenv: "MIGRATE_ARGS=--no-fakes\n" });
    expect(off.status, off.err).toBe(0);
    expect(off.calls.find((x) => /run --rm migrate/.test(x))).toMatch(/MIGRATE_ARGS=--no-fakes /);
    expect((await remoteRun("production")).calls.find((x) => /run --rm migrate/.test(x))).toMatch(/MIGRATE_ARGS= /);
    const bad = await remoteRun("staging", { dotenv: "MIGRATE_ARGS=--drop-everything\n" });
    expect(bad.status).not.toBe(0);
    expect(bad.calls.some((x) => /run --rm migrate/.test(x))).toBe(false);
    const prodFakes = await remoteRun("production", { dotenv: "MIGRATE_ARGS=--with-fakes\n" });
    expect(prodFakes.status).not.toBe(0);
    expect(prodFakes.err).toMatch(/--with-fakes/);
  });
});

describe("deploy.sh preflight: the app's and the admin console's host prerequisites", () => {
  it.each([
    ["admin.env", /deploy\/env\/staging\.admin\.env/],
    ["PROD_APP_HOST", /PROD_APP_HOST/],
    ["STAGING_APP_HOST", /STAGING_APP_HOST/],
    ["PROD_ADMIN_HOST", /PROD_ADMIN_HOST/],
    ["STAGING_ADMIN_HOST", /STAGING_ADMIN_HOST/],
  ] as const)("refuses before fetching or building when %s is missing, and says which", async (missing, says) => {
    const r = await remoteRun("staging", { omit: [missing] });
    expect(r.status).toBe(2);
    expect(r.err).toMatch(says);
    expect(r.err).toMatch(/deploy\/\.env|deploy\/env/);
    // Nothing touched: no build, no migrate, no up.
    expect(r.calls).toEqual([]);
  });

  it("an empty admin host counts as missing", async () => {
    const r = await remoteRun("production", { emptyHost: "PROD_ADMIN_HOST" });
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/PROD_ADMIN_HOST/);
    expect(r.calls).toEqual([]);
    // Only a comment after the = is still empty.
    const commented = await remoteRun("staging", { dotenv: "STAGING_ADMIN_HOST=   # set before the first deploy\n", omit: ["STAGING_ADMIN_HOST"] });
    expect(commented.status).toBe(2);
    expect(commented.err).toMatch(/STAGING_ADMIN_HOST/);
  });

  it("a quoted empty admin host counts as missing, and a CRLF deploy/.env is read like an LF one", async () => {
    for (const v of ['""', "''", '"" # later']) {
      const r = await remoteRun("staging", { dotenv: `STAGING_ADMIN_HOST=${v}\nPROD_ADMIN_HOST=pa.example.test\n`, omit: ["STAGING_ADMIN_HOST", "PROD_ADMIN_HOST"] });
      expect(r.status, v).toBe(2);
      expect(r.err, v).toMatch(/STAGING_ADMIN_HOST in deploy\/\.env/);
      expect(r.err, v).not.toMatch(/PROD_ADMIN_HOST in deploy\/\.env/);
    }
    // A bare CR (an editor on Windows) is not a host.
    const cr = await remoteRun("staging", { dotenv: "STAGING_ADMIN_HOST=\r\nPROD_ADMIN_HOST=pa.example.test\r\n", omit: ["STAGING_ADMIN_HOST", "PROD_ADMIN_HOST"] });
    expect(cr.status).toBe(2);
    expect(cr.err).toMatch(/STAGING_ADMIN_HOST in deploy\/\.env/);
    // Real hosts, quoted or with CRLF endings, pass.
    const ok = await remoteRun("staging", { dotenv: 'STAGING_ADMIN_HOST="sa.example.test"\r\nPROD_ADMIN_HOST=pa.example.test\r\n', omit: ["STAGING_ADMIN_HOST", "PROD_ADMIN_HOST"] });
    expect(ok.status, ok.err).toBe(0);
  });

  it("names every missing prerequisite at once, with the environment's own admin env file", async () => {
    const r = await remoteRun("production", { omit: ["admin.env", "PROD_ADMIN_HOST", "STAGING_ADMIN_HOST"] });
    expect(r.status).toBe(2);
    for (const n of ["deploy/env/production.admin.env", "PROD_ADMIN_HOST", "STAGING_ADMIN_HOST"]) expect(r.err, n).toContain(n);
  });

  it("with all three present the deploy goes on to build and migrate", async () => {
    const r = await remoteRun("staging");
    expect(r.status, r.err).toBe(0);
    expect(r.calls.some((x) => /run --rm migrate/.test(x))).toBe(true);
  });
});

describe("deploy.sh reports the host's failure stage", () => {
  /** Runs deploy.sh for real with a stub ssh that exits `code`, and a stub curl. */
  const withSsh = async (code: number): Promise<{ status: number | null; err: string }> => {
    const dir = mkdtempSync(join(tmpdir(), "settle-ssh-test-"));
    try {
      mkdirSync(join(dir, "scripts"));
      cpSync(resolve(root, "scripts/deploy.sh"), join(dir, "scripts/deploy.sh"));
      await run("git", ["-C", dir, "init", "-q"]);
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "ssh"), `#!/usr/bin/env bash\ncat >/dev/null\nexit ${code}\n`);
      writeFileSync(join(bin, "curl"), "#!/usr/bin/env bash\nexit 0\n");
      chmodSync(join(bin, "ssh"), 0o755);
      chmodSync(join(bin, "curl"), 0o755);
      const r = await run("bash", [join(dir, "scripts/deploy.sh"), "staging", "main"], {
        env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, STAGING_HOST: "staging.example.test" },
      });
      return { status: r.status, err: r.stderr };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("a build or migrate failure says the previous containers are still running", async () => {
    const r = await withSsh(1);
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/previous containers are still running/);
  });

  it("a failure after `up -d` started says so, and does not claim the previous containers are running", async () => {
    const r = await withSsh(4);
    expect(r.status).toBe(4);
    expect(r.err).toMatch(/after `up -d` had started/);
    expect(r.err).not.toMatch(/still running/);
  });
});

describe(".github/workflows/ci.yml", () => {
  it("runs the tools tests with the caddy:2.10.2 image pulled first, so the caddy adapt check runs in CI", async () => {
    const steps = (yaml(".github/workflows/ci.yml").jobs.verify.steps as Array<{ run?: string }>).map((x) => x.run ?? "");
    const pull = steps.findIndex((r) => /^docker pull caddy:2\.10\.2$/.test(r.trim()));
    const tools = steps.findIndex((r) => /pnpm test:tools/.test(r));
    expect(pull).toBeGreaterThanOrEqual(0);
    expect(tools).toBeGreaterThan(pull);
  });
});

describe(".github/workflows/deploy.yml", () => {
  const wf = yaml(".github/workflows/deploy.yml");
  const jobs = Object.entries<any>(wf.jobs);
  const steps = (j: any): any[] => j.steps as any[];

  it("triggers on pushes to staging and main only", async () => {
    expect(Object.keys(wf.on)).toEqual(["push"]);
    expect([...wf.on.push.branches].sort()).toEqual(["main", "staging"]);
  });

  it.each(["ci.yml", "deploy.yml", "backup-e2e.yml"])("%s pins every action to a full 40-hex SHA with a version comment", async (file) => {
    const uses = read(`.github/workflows/${file}`).split("\n").filter((l) => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l, l).toMatch(/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s*v\d/);
  });

  it("staging deploys on the staging branch and then runs the smoke test; production runs on main behind the production environment", async () => {
    const staging = jobs.find(([, j]) => j.environment === "staging")?.[1];
    const production = jobs.find(([, j]) => j.environment === "production")?.[1];
    expect(staging).toBeDefined();
    expect(production).toBeDefined();
    expect(staging.if).toContain("refs/heads/staging");
    expect(production.if).toContain("refs/heads/main");
    const run = (j: any): string[] => steps(j).map((s) => String(s.run ?? ""));
    const sIdx = run(staging).findIndex((r) => r.includes("scripts/deploy.sh staging"));
    const smokeIdx = run(staging).findIndex((r) => r.includes("pnpm e2e:smoke"));
    expect(sIdx).toBeGreaterThanOrEqual(0);
    expect(smokeIdx).toBeGreaterThan(sIdx);
    expect(run(production).some((r) => r.includes("scripts/deploy.sh production"))).toBe(true);
    expect(run(production).some((r) => r.includes("e2e:smoke"))).toBe(false);
  });

  it("takes the SSH key and host fingerprint from secrets, never serialises two deploys of one environment, and has no token beyond read", async () => {
    const text = read(".github/workflows/deploy.yml");
    expect(text).toMatch(/secrets\.DEPLOY_SSH_KEY/);
    expect(text).toMatch(/secrets\.DEPLOY_KNOWN_HOSTS/);
    expect(text).not.toMatch(/StrictHostKeyChecking\s*=?\s*no/);
    expect(wf.permissions).toEqual({ contents: "read" });
    for (const [, j] of jobs) expect(j.concurrency?.["cancel-in-progress"]).toBe(false);
  });
});

describe("deploy/bootstrap.sh", () => {
  const text = read("deploy/bootstrap.sh");

  it("is strict bash, root-only, and idempotent in shape", async () => {
    expect(text).toMatch(/^set -euo pipefail/m);
    expect(text).toMatch(/EUID/);
    expect(text).toMatch(/24\.04/);
    expect((await run("bash", ["-n", resolve(root, "deploy/bootstrap.sh")])).status).toBe(0);
  });

  it("locks SSH to keys: no passwords, no root login", async () => {
    expect(text).toMatch(/PasswordAuthentication no/);
    expect(text).toMatch(/PermitRootLogin no/);
    expect(text).toMatch(/sshd -t/); // validates before reloading
    expect(text).toMatch(/if ! sshd -t[\s\S]*rm -f "\$SSHD_DROPIN"/); // and reverts a rejected drop-in
    // It refuses to lock the door before a key is in place.
    expect(text).toMatch(/authorized_keys/);
  });

  it("opens 22, 80 and 443 and nothing else", async () => {
    expect(text).toMatch(/ufw default deny incoming/);
    const allows = [...text.matchAll(/ufw allow (\S+)/g)].map((m) => m[1]);
    expect(allows.sort()).toEqual(["22/tcp", "443/tcp", "80/tcp"]);
  });

  it("installs unattended-upgrades, fail2ban and Docker Engine with the compose plugin", async () => {
    for (const pkg of ["unattended-upgrades", "fail2ban", "docker-ce", "docker-compose-plugin"]) expect(text).toContain(pkg);
    expect(text).toMatch(/download\.docker\.com/);
    expect(text).toMatch(/9DC858229FC7DD38854AE2D88D81803C0EBFCD88/); // Docker's published signing-key fingerprint
  });

  it("creates the deploy user and /srv/settle/{staging,production} as mode 700 owned by deploy", async () => {
    expect(text).toMatch(/deploy/);
    expect(text).toMatch(/install -d -m 700 -o "?(deploy|\$DEPLOY_USER)"? -g "?(deploy|\$DEPLOY_USER)"?/);
    expect(text).toContain("staging");
    expect(text).toContain("production");
    expect(text).toContain("/srv/settle");
  });

  it("installs a nightly backup timer per environment that runs the compose backup service", async () => {
    expect(text).toMatch(/settle-backup-/);
    expect(text).toMatch(/OnCalendar=/);
    expect(text).toMatch(/Persistent=true/);
    expect(text).toMatch(/--profile tools run --rm backup/);
    expect(text).toMatch(/systemctl enable --now/);
  });

  it("contains no secret values", async () => {
    expect(text).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
    expect(text).not.toMatch(/ssh-(ed25519|rsa) AAAA/);
  });
});

describe("staging smoke test", () => {
  it("is wired: pnpm e2e:smoke, a staging-smoke project selected by E2E_BASE_URL, and its own spec", async () => {
    expect(JSON.parse(read("package.json")).scripts["e2e:smoke"]).toMatch(/e2e:smoke/);
    expect(JSON.parse(read("apps/web/package.json")).scripts["e2e:smoke"]).toMatch(/--project=staging-smoke/);
    const cfg = read("apps/web/playwright.config.ts");
    expect(cfg).toContain("staging-smoke");
    expect(cfg).toMatch(/smoke\\\.staging\\\.spec\\\.ts/);
    expect(existsSync(resolve(root, "apps/web/e2e/smoke.staging.spec.ts"))).toBe(true);
  });

  it("the suite on its own does not run the smoke spec, and the smoke project does not run the suite", async () => {
    const cfg = read("apps/web/playwright.config.ts");
    expect(cfg).toMatch(/testIgnore:[^\n]*smoke/);
    expect(cfg).toMatch(/testMatch:[^\n]*smoke\\\.staging/);
  });

  it("the spec follows the brief: test key header, last-code, a link, a fake-chain deposit, a receipt, and the IP bucket", async () => {
    const spec = read("apps/web/e2e/smoke.staging.spec.ts");
    for (const needle of ["x-settle-test-key", "/api/v1/_test/last-code", "/api/v1/links", "/api/v1/_test/chain/emit", "/api/v1/_test/chain/confirm", "/api/v1/_debug/ip", "smoke_", "assertSmokeHost"]) {
      expect(spec, needle).toContain(needle);
    }
    expect(spec).toMatch(/View receipt|\/r\/STL-/);
  });

  it("signs up with the reserved smoke recipient domain and sends the test key to the staging origin only", async () => {
    const spec = read("apps/web/e2e/smoke.staging.spec.ts");
    expect(spec).toContain("@smoke.settle.test");
    expect(spec).not.toMatch(/setExtraHTTPHeaders/);
    expect(spec).not.toMatch(/test\.use\(\{\s*extraHTTPHeaders/); // that would also reach the browser page
    expect(spec).toMatch(/newContext\(\{[^}]*baseURL[^}]*extraHTTPHeaders/);
  });

  it("ignores TLS errors only for localhost (Caddy's internal CA), never for a real staging host", async () => {
    const { localTlsOnly } = (await import("../apps/web/e2e/smokeGuard")) as { localTlsOnly: (u: string | undefined) => boolean };
    for (const local of ["https://localhost", "https://localhost:8443/", "https://app.localhost", "https://127.0.0.1"]) expect(localTlsOnly(local), local).toBe(true);
    for (const real of ["https://staging.settleme.cash", "https://localhost.evil.com", undefined, "", "not a url"]) expect(localTlsOnly(real), String(real)).toBe(false);
    const spec = read("apps/web/e2e/smoke.staging.spec.ts");
    expect(spec).not.toMatch(/ignoreHTTPSErrors:\s*true/);
    expect(spec.match(/ignoreHTTPSErrors: localTlsOnly\(BASE\)/g)).toHaveLength(2);
    expect(read("apps/web/playwright.config.ts")).toMatch(/ignoreHTTPSErrors: localTlsOnly\(EXTERNAL\)/);
  });

  it("refuses any host without staging or localhost in it", async () => {
    const { assertSmokeHost } = (await import("../apps/web/e2e/smokeGuard")) as { assertSmokeHost: (u: string | undefined) => void };
    for (const ok of ["https://staging.settleme.cash", "https://localhost", "https://localhost:8443/", "https://app.localhost"]) {
      expect(() => assertSmokeHost(ok), ok).not.toThrow();
    }
    for (const bad of ["https://settleme.cash", "https://v2.settleme.cash", "https://evil.example/staging", "https://example.com/?h=localhost", "https://localhost.evil.com", undefined, "", "not a url"]) {
      expect(() => assertSmokeHost(bad), String(bad)).toThrow(/smoke/i);
    }
  });
});

describe("docs", () => {
  it("runbooks and ADR 0010 exist and say what the brief requires", async () => {
    const server = read("docs/runbooks/server.md");
    for (const n of ["2 vCPU", "4 GB", "80 GB", "Ubuntu 24.04", "bootstrap.sh", "settle-backups", "/api/v1/hooks/onswitch", "/api/v1/hooks/alchemy", "WALG_LIBSODIUM_KEY", "log_statement", "digest"]) {
      expect(server, n).toContain(n);
    }
    const deploy = read("docs/runbooks/deploy.md");
    expect(deploy).toMatch(/image prune.*--filter/);
    expect(deploy).toMatch(/other environment/i);
    expect(server).not.toMatch(/EMAIL_PROVIDER=fake/);
    expect(deploy).not.toMatch(/EMAIL_PROVIDER=fake/);
    for (const n of ["@smoke.settle.test", "scripts/deploy.sh production", "forward-only", "additive", "escrow-exit.md", "Actions billing", "x-settle-test-key", "_debug/ip"]) {
      expect(deploy, n).toContain(n);
    }
    const restore = read("docs/runbooks/restore.md");
    for (const n of ["wal-g backup-fetch", "restore-drill.sh", "--disable-triggers", "balance", "DRILL_MAX_AGE_SECONDS", "0008"]) {
      expect(restore, n).toContain(n);
    }
    const adr = read("docs/adr/0010-hosting-and-environments.md");
    for (const n of ["SETTLE_ENV", "single point of failure", "Caddy", "WAL-G", "SSH", "ZeptoMail", "Brevo", "SES", "OnSwitch", "KMS"]) {
      expect(adr, n).toContain(n);
    }
  });

  it("Phase 6: ADR 0014 and the reconciliation and admin runbooks say what the brief requires; staging hosts are v2-staging", async () => {
    const adr = read("docs/adr/0014-reconciliation-adjustments-and-admin.md");
    for (const n of ["two runs", "settle_admin_login", "passkey", "ops_audit", "CONFIG_SCHEDULE_PENDING", "kill", "maker", "per-user and percentage", "PAYOUT_NOT_FOUND"]) {
      expect(adr, n).toContain(n);
    }
    const recon = read("docs/runbooks/reconciliation.md");
    for (const n of ["never post an adjustment to make a case go away", "wallet_shortfall", "partial", "abandoned", "holder_surplus", "debit_user", "$100.00", "system", "initiated_at"]) {
      expect(recon.toLowerCase(), n).toContain(n.toLowerCase());
    }
    const admin = read("docs/runbooks/admin.md");
    for (const n of ["ops:admin:invite", "alert:true", "v2-staging-admin.settleme.cash", "admin.settleme.cash", "#t=", "DATABASE_ADMIN_PASSWORD", "redir * /admin", "new email"]) {
      expect(admin, n).toContain(n);
    }
    // The hand-added Dallas admin block carries what V2's (site) snippet sets on every host.
    const site = /\(site\) \{\n([\s\S]*?)\n\}/.exec(read("deploy/Caddyfile"))?.[1] ?? "";
    for (const line of ["encode zstd gzip", 'Strict-Transport-Security "max-age=31536000; includeSubDomains"', 'X-Content-Type-Options "nosniff"', 'Referrer-Policy "strict-origin-when-cross-origin"', `Content-Security-Policy "frame-ancestors 'none'"`, "-Server", "max_size 1MB"]) {
      expect(site, line).toContain(line);
      expect(admin, line).toContain(line);
    }
    expect(admin).not.toMatch(/trusted_proxies\s+\S/);
    const server = read("docs/runbooks/server.md");
    const deploy = read("docs/runbooks/deploy.md");
    for (const n of ["STAGING_ADMIN_HOST", "PROD_ADMIN_HOST", "admin-api", "192m", "DATABASE_ADMIN_URL", "ADMIN_ORIGIN", "ADMIN_RP_ID", "Dallas"]) {
      expect(server, n).toContain(n);
    }
    for (const n of ["v2-staging.settleme.cash/admin", "caddy:2.10.2", "caddy adapt", ".admin.env"]) expect(deploy, n).toContain(n);
    // V2 staging is v2-staging.settleme.cash: no bare staging.settleme.cash host is left as a V2 host.
    for (const [name, text] of [["server.md", server], ["deploy.md", deploy]] as const) {
      expect(text.replaceAll("V1's staging plan claims `staging.settleme.cash`", ""), name).not.toMatch(/(?<![\w-])staging\.settleme\.cash/);
    }
  });

  it("the escrow runbook warns that keygen --out needs hard links", async () => {
    expect(read("docs/runbooks/escrow-exit.md")).toMatch(/hard link/i);
  });
});
