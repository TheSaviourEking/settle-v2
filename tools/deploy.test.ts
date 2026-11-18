/* eslint-disable @typescript-eslint/no-explicit-any -- parsed YAML is untyped */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");
const yaml = (p: string): any => parse(read(p), { merge: true });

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

  it("never publish ports: only the Caddy stack does", () => {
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

  it("postgres is the postgres:17 + WAL-G image with a volume and no ports", () => {
    const pg = yaml("deploy/compose.yml").services.postgres;
    expect(pg.image).toMatch(/^settle-postgres:/);
    expect(read("deploy/postgres/Dockerfile")).toMatch(/^FROM postgres:17/m);
    expect(pg.ports).toBeUndefined();
    expect(pg.volumes.join()).toContain("pgdata");
  });

  it("DATABASE_URL (the owner connection) is on migrate only, in no other service's environment or env file", () => {
    for (const env of ALL_ENVS) {
      const s = stack(env);
      for (const [name, svc] of Object.entries<Service>(s.services)) {
        const keys = Array.isArray(svc["environment"]) ? svc["environment"].map((e: string) => e.split("=")[0]) : Object.keys(svc["environment"] ?? {});
        if (name === "migrate") expect(keys).not.toContain("DATABASE_URL"); // comes from the owner env file
        else expect(keys, `${env} ${name}`).not.toContain("DATABASE_URL");
      }
      const files = (name: string): string[] => [svcFiles(s.services[name])].flat(2);
      for (const name of ["api", "worker", "web"]) {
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

  it("api and worker carry SETTLE_ENV, TRUST_PROXY and PUBLIC_API_ORIGIN", () => {
    for (const env of ALL_ENVS) {
      const s = stack(env);
      for (const name of ["api", "worker"]) {
        expect(s.services[name].environment.SETTLE_ENV, `${env} ${name}`).toBe(env);
        expect(s.services[name].environment.PUBLIC_API_ORIGIN, `${env} ${name}`).toMatch(/^https:\/\/.+\/api$/);
        expect(String(s.services[name].environment.TRUST_PROXY)).toBe("true");
      }
    }
  });

  it("every service restarts unless stopped (migrate runs once) and has a memory limit", () => {
    const limits: Record<string, string> = { postgres: "1g", api: "512m", worker: "512m", web: "768m" };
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

  it("api and worker healthchecks hit /v1/readyz on 4000 and :4100/healthz, with room for a slow handler", () => {
    const base = yaml("deploy/compose.yml").services;
    expect(JSON.stringify(base.api.healthcheck.test)).toContain("4000/v1/readyz");
    expect(JSON.stringify(base.worker.healthcheck.test)).toContain("4100/healthz");
    for (const name of ["api", "worker"]) {
      const h = base[name].healthcheck;
      expect(h.retries).toBeGreaterThanOrEqual(5);
      expect(h.start_period).toBe("60s");
    }
  });

  it("migrate runs the migrate CLI from the worker image; only staging passes --with-fakes", () => {
    for (const env of ENVS) {
      const m = stack(env).services.migrate;
      const cmd = (m.command as string[]).join(" ");
      expect(cmd).toContain("node packages/persistence/dist/migrate-cli.js");
      expect(cmd.includes("--with-fakes")).toBe(env === "staging");
    }
    expect(yaml("deploy/compose.yml").services.migrate.image).toBe(yaml("deploy/compose.yml").services.worker.image);
  });

  it("the staging and production overrides differ only in project name, host, env file, SETTLE_ENV, network and --with-fakes", () => {
    const norm = (env: string): string => {
      const o = yaml(`deploy/compose.${env}.yml`);
      const text = JSON.stringify(o)
        .replaceAll("PROD_HOST", "PRODUCTION_HOST").replaceAll(env, "ENV")
        .replaceAll("PROD_HOST", "PRODUCTION_HOST").replaceAll(env.toUpperCase(), "ENV")
        .replace(/,"--with-fakes"/g, "");
      return text;
    };
    expect(norm("staging")).toBe(norm("production"));
    expect(yaml("deploy/compose.staging.yml").name).not.toBe(yaml("deploy/compose.production.yml").name);
  });

  it("env example files list names only, and real env files are gitignored", () => {
    for (const f of readdirSync(resolve(root, "deploy/env")).filter((n) => n.endsWith(".example"))) {
      for (const line of read(`deploy/env/${f}`).split("\n").filter((l) => /^[A-Z]/.test(l))) {
        expect(line, `${f}: ${line}`).toMatch(/^[A-Z0-9_]+=$/);
      }
    }
    expect(read(".gitignore")).toMatch(/deploy\/env\/\*\.env\b/);
  });
});

function svcFiles(svc: Service): unknown {
  return svc["env_file"] ?? [];
}

describe("images", () => {
  it.each(DOCKERFILES)("%s is multi-stage node:24-slim and runs as a non-root user", (f) => {
    const text = read(f);
    expect(text.match(/^FROM /gm)?.length).toBeGreaterThanOrEqual(2);
    expect(text).toMatch(/^FROM node:24-slim/m);
    expect(text).toMatch(/^ENV NODE_ENV=production/m);
    const users = [...text.matchAll(/^USER (\S+)/gm)].map((m) => m[1]);
    expect(users.length).toBeGreaterThan(0);
    expect(users.at(-1)).toBe("node");
  });

  it("the worker image carries the migrations and the migrate CLI; api and worker use pnpm deploy --prod", () => {
    expect(read("apps/worker/Dockerfile")).toMatch(/pnpm.*deploy.*--prod/);
    expect(read("apps/api/Dockerfile")).toMatch(/pnpm.*deploy.*--prod/);
    // persistence is a workspace dependency of the worker, so its dist and migrations ship with it.
    expect(read("apps/worker/Dockerfile")).toMatch(/migrations/);
  });

  it("the web image is Next's standalone output", () => {
    expect(read("apps/web/Dockerfile")).toContain(".next/standalone");
    expect(read("apps/web/next.config.ts")).toMatch(/output:\s*"standalone"/);
  });

  it(".dockerignore keeps env files, docs, fixtures and tests out of the build context", () => {
    expect(existsSync(resolve(root, ".dockerignore"))).toBe(true);
    const lines = read(".dockerignore").split("\n").map((l) => l.trim());
    for (const want of [".env*", "**/.env*", "docs", "**/fixtures", "**/*.test.ts", "deploy/env", "node_modules", ".git"]) {
      expect(lines, want).toContain(want);
    }
  });
});

describe("Caddy", () => {
  const caddyfile = read("deploy/Caddyfile");

  it("never configures trusted_proxies, and strips /api with handle_path", () => {
    expect(caddyfile).not.toMatch(/trusted_proxies/);
    expect(caddyfile).toMatch(/handle_path \/api\/\*/);
  });

  it("sends HSTS only to real hosts, never to localhost", () => {
    const m = /(@\w+) not host ([^\n]*)\n\s*header \1 Strict-Transport-Security/.exec(caddyfile);
    expect(m, "HSTS must sit behind a not-host matcher").not.toBeNull();
    expect(m?.[2]).toMatch(/\blocalhost\b/);
    expect(m?.[2]).toMatch(/127\.0\.0\.1/);
    // No unconditional HSTS inside a bare header block.
    expect(caddyfile.replace(/header @\w+ Strict-Transport-Security[^\n]*/, "")).not.toMatch(/Strict-Transport-Security/);
  });

  it("serves both hosts, compresses, sets security headers and caps bodies at 1 MB", () => {
    expect(caddyfile).toContain("{$PROD_HOST}");
    expect(caddyfile).toContain("{$STAGING_HOST}");
    expect(caddyfile).toMatch(/encode zstd gzip/);
    expect(caddyfile).toMatch(/X-Content-Type-Options "?nosniff/);
    expect(caddyfile).toMatch(/Referrer-Policy "?strict-origin-when-cross-origin/);
    expect(caddyfile).toMatch(/frame-ancestors 'none'/);
    expect(caddyfile).toMatch(/max_size 1MB/);
    expect(caddyfile).toMatch(/reverse_proxy web[-a-z]*:3000/);
    expect(caddyfile).toMatch(/reverse_proxy api[-a-z]*:4000/);
  });

  it("the Caddy stack joins both environments' networks and is shared", () => {
    const c = yaml("deploy/caddy/compose.yml");
    const nets = Object.values<any>(c.networks);
    expect(nets).toHaveLength(2);
    for (const n of nets) expect(n.external).toBe(true);
    expect(c.services.caddy.image).toMatch(/^caddy:2\.\d+\.\d+$/);
    expect(c.services.caddy.restart).toBe("unless-stopped");
  });
});

describe("web Sentry", () => {
  it("scrubs: no default PII, redact in beforeSend, query strings stripped, replay off", () => {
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
