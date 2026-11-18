/* eslint-disable @typescript-eslint/no-explicit-any -- parsed YAML is untyped */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

/** Runs a copy of scripts/deploy.sh inside a throwaway git repo (the script finds its repo from its own path). */
function deployDryRun(args: string[], extraEnv: Record<string, string> = {}, staleLocalMain = false): { status: number | null; out: string; err: string; sha: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "settle-deploy-test-"));
  try {
    mkdirSync(join(dir, "scripts"));
    cpSync(resolve(root, "scripts/deploy.sh"), join(dir, "scripts/deploy.sh"));
    const git = (...a: string[]): string =>
      spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).stdout.trim();
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "on main");
    const main = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", main);
    git("checkout", "-q", "-b", "side");
    git("commit", "-q", "--allow-empty", "-m", "side only");
    const side = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/staging", side);
    // A stale local branch: `main` here points at a commit that is NOT on origin/main.
    if (staleLocalMain) git("branch", "-f", "main", side);
    const r = spawnSync("bash", [join(dir, "scripts/deploy.sh"), ...args.map((a) => a.replace("$MAIN", main).replace("$SIDE", side))], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", DEPLOY_DRY_RUN: "1", STAGING_HOST: "staging.example.test", PROD_HOST: "v2.example.test", ...extraEnv },
    });
    return { status: r.status, out: r.stdout, err: r.stderr, sha: { main, side } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("scripts/deploy.sh", () => {
  const script = read("scripts/deploy.sh");

  it("is strict bash and has a dry-run mode that echoes instead of running", () => {
    expect(script).toMatch(/^#!\/usr\/bin\/env bash/);
    expect(script).toMatch(/^set -euo pipefail/m);
    expect(script).toContain("DEPLOY_DRY_RUN");
  });

  it("builds, then migrates, then brings the stack up, then polls readyz for 120 s", () => {
    const r = deployDryRun(["staging"]);
    expect(r.status, r.err).toBe(0);
    const at = (needle: RegExp): number => {
      const i = r.out.search(needle);
      expect(i, String(needle)).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [/git fetch/, /docker build .*apps\/api\/Dockerfile/, /docker build .*apps\/worker\/Dockerfile/, /docker build .*apps\/web\/Dockerfile/, /--profile tools run --rm migrate/, /up -d/, /https:\/\/staging\.example\.test\/api\/v1\/readyz/].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(r.out).toMatch(/120/);
    // Connects as the deploy user, to the host's own checkout, with the environment's compose files.
    expect(r.out).toContain("deploy@staging.example.test");
    expect(r.out).toContain("/srv/settle/staging/repo");
    expect(r.out).toContain("-f compose.yml -f compose.staging.yml");
    // The default ref is the tip of origin/staging.
    expect(r.out).toContain("origin/staging");
  });

  it("migrates with the environment's own override (--with-fakes comes from the staging override, never a flag here)", () => {
    expect(script).not.toContain("--with-fakes");
    expect(script).toMatch(/migrate/);
  });

  it("images are tagged per environment, so staging and production never share a tag on one box", () => {
    expect(script).toMatch(/SETTLE_TAG="?\$\{?ENVIRONMENT/);
  });

  it("production deploys default to origin/main and use the production host", () => {
    const r = deployDryRun(["production"]);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain("origin/main");
    expect(r.out).toContain("deploy@v2.example.test");
    expect(r.out).toContain("/srv/settle/production/repo");
    expect(r.out).toContain("https://v2.example.test/api/v1/readyz");
  });

  it("refuses production for a ref that is not on origin/main, before touching the host", () => {
    const off = deployDryRun(["production", "$SIDE"]);
    expect(off.status).not.toBe(0);
    expect(off.err).toMatch(/not on origin\/main/);
    expect(off.out).not.toMatch(/ssh /);
    const on = deployDryRun(["production", "$MAIN"]);
    expect(on.status, on.err).toBe(0);
    // The host re-checks on its own clone: the same refusal sits in the remote script.
    expect(script).toMatch(/merge-base --is-ancestor .*origin\/main/);
    expect(on.out).toMatch(/merge-base --is-ancestor/);
  });

  it("a bare branch name deploys the fetched origin tip, never a stale local branch (host and local guard)", () => {
    expect(script).toMatch(/origin\/\$REF\^\{commit\}/);
    const r = deployDryRun(["staging", "main"]);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toMatch(/TARGET="origin\/\$REF"|origin\/\$REF/);
    // In the dry-run repo a local `main` exists and so does origin/main; a stale local branch must not
    // win: make origin/main differ from local main and check production judges origin's tip.
    const bare = deployDryRun(["production", "main"], {}, true);
    expect(bare.status, bare.err).toBe(0); // origin/main (on main) wins over the stale local main
    const stale = deployDryRun(["production", "side"]);
    expect(stale.status).not.toBe(0); // origin/side does not exist; the local `side` is off main
    expect(stale.err).toMatch(/not on origin\/main/);
  });

  it("distinguishes the host's production refusal from a build or migration failure, and validates the ssh target", () => {
    expect(script).toMatch(/3\) die "the host refused/);
    expect(script).toMatch(/the build or migration failed/);
    const bad = deployDryRun(["staging"], { DEPLOY_SSH_TARGET: "-oProxyCommand=evil" });
    expect(bad.status).not.toBe(0);
    expect(bad.err).toContain("DEPLOY_SSH_TARGET");
  });

  it("staging accepts any ref; bad environments and odd refs are refused", () => {
    expect(deployDryRun(["staging", "$SIDE"]).status).toBe(0);
    expect(deployDryRun(["qa"]).status).not.toBe(0);
    expect(deployDryRun([]).status).not.toBe(0);
    expect(deployDryRun(["staging", "--upload-pack=evil"]).status).not.toBe(0);
    expect(deployDryRun(["staging", "a b; rm -rf /"]).status).not.toBe(0);
  });

  it("needs the environment's host", () => {
    const r = deployDryRun(["staging"], { STAGING_HOST: "" });
    expect(r.status).not.toBe(0);
    expect(r.err).toContain("STAGING_HOST");
  });

  it("a failed build or migrate leaves the running containers alone (nothing is recreated before them)", () => {
    expect(script).toMatch(/set -euo pipefail/);
    const remote = script.slice(script.indexOf("docker build"));
    expect(remote.indexOf("run --rm migrate")).toBeLessThan(remote.indexOf("up -d"));
    expect(script).not.toMatch(/docker compose[^\n]* (down|rm|stop)\b/);
  });
});

describe(".github/workflows/deploy.yml", () => {
  const wf = yaml(".github/workflows/deploy.yml");
  const jobs = Object.entries<any>(wf.jobs);
  const steps = (j: any): any[] => j.steps as any[];

  it("triggers on pushes to staging and main only", () => {
    expect(Object.keys(wf.on)).toEqual(["push"]);
    expect([...wf.on.push.branches].sort()).toEqual(["main", "staging"]);
  });

  it("pins every action to a full 40-hex SHA", () => {
    const uses = read(".github/workflows/deploy.yml").split("\n").filter((l) => /^\s*-?\s*uses:/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l, l).toMatch(/uses:\s*[\w.-]+\/[\w./-]+@[0-9a-f]{40}(\s|$)/);
  });

  it("staging deploys on the staging branch and then runs the smoke test; production runs on main behind the production environment", () => {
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

  it("takes the SSH key and host fingerprint from secrets, never serialises two deploys of one environment, and has no token beyond read", () => {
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

  it("is strict bash, root-only, and idempotent in shape", () => {
    expect(text).toMatch(/^set -euo pipefail/m);
    expect(text).toMatch(/EUID/);
    expect(text).toMatch(/24\.04/);
    expect(spawnSync("bash", ["-n", resolve(root, "deploy/bootstrap.sh")]).status).toBe(0);
  });

  it("locks SSH to keys: no passwords, no root login", () => {
    expect(text).toMatch(/PasswordAuthentication no/);
    expect(text).toMatch(/PermitRootLogin no/);
    expect(text).toMatch(/sshd -t/); // validates before reloading
    expect(text).toMatch(/if ! sshd -t[\s\S]*rm -f "\$SSHD_DROPIN"/); // and reverts a rejected drop-in
    // It refuses to lock the door before a key is in place.
    expect(text).toMatch(/authorized_keys/);
  });

  it("opens 22, 80 and 443 and nothing else", () => {
    expect(text).toMatch(/ufw default deny incoming/);
    const allows = [...text.matchAll(/ufw allow (\S+)/g)].map((m) => m[1]);
    expect(allows.sort()).toEqual(["22/tcp", "443/tcp", "80/tcp"]);
  });

  it("installs unattended-upgrades, fail2ban and Docker Engine with the compose plugin", () => {
    for (const pkg of ["unattended-upgrades", "fail2ban", "docker-ce", "docker-compose-plugin"]) expect(text).toContain(pkg);
    expect(text).toMatch(/download\.docker\.com/);
    expect(text).toMatch(/9DC858229FC7DD38854AE2D88D81803C0EBFCD88/); // Docker's published signing-key fingerprint
  });

  it("creates the deploy user and /srv/settle/{staging,production} as mode 700 owned by deploy", () => {
    expect(text).toMatch(/deploy/);
    expect(text).toMatch(/install -d -m 700 -o "?(deploy|\$DEPLOY_USER)"? -g "?(deploy|\$DEPLOY_USER)"?/);
    expect(text).toContain("staging");
    expect(text).toContain("production");
    expect(text).toContain("/srv/settle");
  });

  it("installs a nightly backup timer per environment that runs the compose backup service", () => {
    expect(text).toMatch(/settle-backup-/);
    expect(text).toMatch(/OnCalendar=/);
    expect(text).toMatch(/Persistent=true/);
    expect(text).toMatch(/--profile tools run --rm backup/);
    expect(text).toMatch(/systemctl enable --now/);
  });

  it("contains no secret values", () => {
    expect(text).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
    expect(text).not.toMatch(/ssh-(ed25519|rsa) AAAA/);
  });
});

describe("staging smoke test", () => {
  it("is wired: pnpm e2e:smoke, a staging-smoke project selected by E2E_BASE_URL, and its own spec", () => {
    expect(JSON.parse(read("package.json")).scripts["e2e:smoke"]).toMatch(/e2e:smoke/);
    expect(JSON.parse(read("apps/web/package.json")).scripts["e2e:smoke"]).toMatch(/--project=staging-smoke/);
    const cfg = read("apps/web/playwright.config.ts");
    expect(cfg).toContain("staging-smoke");
    expect(cfg).toMatch(/smoke\\\.staging\\\.spec\\\.ts/);
    expect(existsSync(resolve(root, "apps/web/e2e/smoke.staging.spec.ts"))).toBe(true);
  });

  it("the suite on its own does not run the smoke spec, and the smoke project does not run the suite", () => {
    const cfg = read("apps/web/playwright.config.ts");
    expect(cfg).toMatch(/testIgnore:[^\n]*smoke/);
    expect(cfg).toMatch(/testMatch:[^\n]*smoke\\\.staging/);
  });

  it("the spec follows the brief: test key header, last-code, a link, a fake-chain deposit, a receipt, and the IP bucket", () => {
    const spec = read("apps/web/e2e/smoke.staging.spec.ts");
    for (const needle of ["x-settle-test-key", "/api/v1/_test/last-code", "/api/v1/links", "/api/v1/_test/chain/emit", "/api/v1/_test/chain/confirm", "/api/v1/_debug/ip", "smoke_", "assertSmokeHost"]) {
      expect(spec, needle).toContain(needle);
    }
    expect(spec).toMatch(/View receipt|\/r\/STL-/);
  });

  it("signs up with the reserved smoke recipient domain and sends the test key to the staging origin only", () => {
    const spec = read("apps/web/e2e/smoke.staging.spec.ts");
    expect(spec).toContain("@smoke.settle.test");
    expect(spec).not.toMatch(/setExtraHTTPHeaders/);
    expect(spec).not.toMatch(/test\.use\(\{\s*extraHTTPHeaders/); // that would also reach the browser page
    expect(spec).toMatch(/newContext\(\{[^}]*baseURL[^}]*extraHTTPHeaders/);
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
  it("runbooks and ADR 0010 exist and say what the brief requires", () => {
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

  it("the escrow runbook warns that keygen --out needs hard links", () => {
    expect(read("docs/runbooks/escrow-exit.md")).toMatch(/hard link/i);
  });
});
