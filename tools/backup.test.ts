/* eslint-disable @typescript-eslint/no-explicit-any -- parsed YAML is untyped */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "..");
const read = (p: string): string => readFileSync(resolve(root, p), "utf8");
const yaml = (p: string): any => parse(read(p), { merge: true });

const WALG_NAMES = ["WALG_S3_PREFIX", "AWS_ENDPOINT", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "WALG_LIBSODIUM_KEY", "WALG_COMPRESSION_METHOD"];

describe("postgres archiving (compose)", () => {
  const pg = yaml("deploy/compose.yml").services.postgres;
  const command = (pg.command as string[]).join(" ");

  it("builds the WAL-G image", () => {
    expect(pg.build?.context).toBe("postgres");
    expect(pg.image).toMatch(/^settle-postgres:/);
  });

  it("sets archive_mode, archive_command and archive_timeout", () => {
    expect(command).toContain("archive_mode=on");
    expect(command).toContain("archive_command=wal-g wal-push %p");
    expect(command).toContain("archive_timeout=60");
  });

  it("has a nightly backup job in the tools profile, fed by the owner env file only", () => {
    const base = yaml("deploy/compose.yml").services.backup;
    expect(base.profiles).toContain("tools");
    expect(base.restart).toBe("no");
    expect(JSON.stringify(base.command)).toContain("settle-backup");
    for (const env of ["staging", "production", "local"]) {
      const o = yaml(`deploy/compose.${env}.yml`).services;
      expect(JSON.stringify(o.backup.env_file), env).toMatch(/owner/);
    }
  });
});

describe("WAL-G secrets", () => {
  const examples = readdirSync(resolve(root, "deploy/env")).filter((n) => n.endsWith(".example"));

  it("appear (names only) in the owner example files", () => {
    for (const f of examples.filter((n) => n.includes(".owner."))) {
      for (const k of WALG_NAMES) expect(read(`deploy/env/${f}`), `${f} ${k}`).toMatch(new RegExp(`^${k}=$`, "m"));
    }
  });

  it("never appear in the api/worker example env files", () => {
    for (const f of examples.filter((n) => !n.includes(".owner."))) {
      const t = read(`deploy/env/${f}`);
      expect(t, f).not.toMatch(/^(WALG_|AWS_)/m);
    }
  });

  it("no committed file under deploy/ carries a WAL-G secret value", () => {
    const walk = (d: string): string[] =>
      readdirSync(resolve(root, d)).flatMap((n) => {
        const p = `${d}/${n}`;
        return statSync(resolve(root, p)).isDirectory() ? walk(p) : [p];
      });
    for (const f of walk("deploy")) {
      for (const line of read(f).split("\n").filter((l) => !/sha256/i.test(l))) {
        expect(line, `${f}: ${line}`).not.toMatch(/^\s*(WALG_LIBSODIUM_KEY|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID)\s*[=:]\s*["']?[A-Za-z0-9/+]{8,}/);
        expect(line, `${f}: ${line}`).not.toMatch(/\b[0-9a-f]{64}\b/i); // a bare 32-byte hex key
      }
    }
  });
});

describe("postgres image", () => {
  const df = (): string => read("deploy/postgres/Dockerfile");

  it("is postgres:17 plus a pinned, checksum-verified WAL-G", () => {
    expect(df()).toMatch(/^FROM postgres:17(\.\d+)?/m);
    expect(df()).toMatch(/WALG_VERSION=v\d+\.\d+/);
    expect(df()).toMatch(/sha256sum -c/);
    expect(df()).not.toMatch(/latest/);
  });

  it("never ships a placeholder checksum", () => {
    expect(df()).not.toMatch(/PLACEHOLDER|CHECKSUM_UNSET/);
    expect(df()).toMatch(/WALG_SHA256_AMD64=[0-9a-f]{64}/);
    expect(df()).toMatch(/WALG_SHA256_ARM64=[0-9a-f]{64}/);
  });
});

describe("backup scripts", () => {
  const scripts = ["deploy/postgres/backup.sh", "deploy/postgres/restore-drill.sh"];

  it.each(scripts)("%s is strict-mode bash", (f) => {
    expect(existsSync(resolve(root, f))).toBe(true);
    expect(read(f)).toMatch(/^#!\/usr\/bin\/env bash/);
    expect(read(f)).toMatch(/^set -euo pipefail$/m);
  });

  it("backup.sh pushes, retains 14 FULL, and checks in to Sentry as pg-backup-{environment}", () => {
    const t = read("deploy/postgres/backup.sh");
    expect(t).toContain("wal-g backup-push");
    expect(t).toMatch(/wal-g delete retain FULL 14 --confirm/);
    expect(t).toContain("pg-backup-");
    expect(t).toMatch(/SENTRY_DSN:-/); // optional
  });

  it("restore-drill.sh uses a throwaway container, network and volume, removed by a trap, and runs the check", () => {
    const t = read("deploy/postgres/restore-drill.sh");
    expect(t).toMatch(/^trap .*EXIT/m);
    expect(t).toContain("docker network create");
    expect(t).toContain("docker volume create");
    expect(t).toContain("wal-g backup-fetch");
    expect(t).toContain("LATEST");
    expect(t).toContain("balance-check.sql");
    expect(t).toMatch(/journal_entries/);
    expect(t).not.toMatch(/pgdata|settle-(staging|production)_/);
  });

  it("wires pnpm backup:e2e", () => {
    expect(JSON.parse(read("package.json")).scripts["backup:e2e"]).toContain("e2e");
  });
});
