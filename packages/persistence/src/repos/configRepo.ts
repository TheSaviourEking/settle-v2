import { CONFIG_READ_SHAPES, CONFIG_SHAPES, ConfigMissingError, type ConfigKind, type ConfigValue, type Versioned } from "@settle/contracts";
import type { ConfigRepo } from "@settle/ports";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import type { Tx } from "../db.js";
import { configVersions } from "../schema/index.js";

export function createConfigRepo(tx: Tx): ConfigRepo {
  return {
    async effective<K extends ConfigKind>(kind: K, at: Date): Promise<Versioned<ConfigValue<K>>> {
      const [row] = await tx
        .select({ version: configVersions.version, value: configVersions.value })
        .from(configVersions)
        .where(and(eq(configVersions.kind, kind), lte(configVersions.effectiveFrom, at)))
        .orderBy(desc(configVersions.version))
        .limit(1);
      if (!row) throw new ConfigMissingError(kind);
      return { version: row.version, value: CONFIG_SHAPES[kind].parse(row.value) as ConfigValue<K> };
    },

    async atVersion<K extends ConfigKind>(kind: K, version: number): Promise<Versioned<ConfigValue<K>>> {
      const [row] = await tx
        .select({ version: configVersions.version, value: configVersions.value })
        .from(configVersions)
        .where(and(eq(configVersions.kind, kind), eq(configVersions.version, version)));
      if (!row) throw new ConfigMissingError(kind);
      // History: a version may predate keys added since (each reads as the default its migration seeded).
      return { version: row.version, value: CONFIG_READ_SHAPES[kind].parse(row.value) as ConfigValue<K> };
    },

    async insert(kind, value, meta) {
      const checked = CONFIG_SHAPES[kind].parse(value);
      const [row] = await tx
        .insert(configVersions)
        .values({
          kind,
          // A concurrent writer picking the same number loses on the primary key.
          version: sql`(select coalesce(max(version), 0) + 1 from config_versions where kind = ${kind})`,
          value: checked,
          effectiveFrom: meta.effectiveFrom,
          actor: meta.actor,
          reason: meta.reason,
          createdAt: meta.now,
        })
        .returning({ version: configVersions.version });
      if (!row) throw new Error("config insert returned no row");
      return { version: row.version };
    },

    async history(kind, limit) {
      return tx
        .select({
          version: configVersions.version,
          value: configVersions.value,
          effectiveFrom: configVersions.effectiveFrom,
          actor: configVersions.actor,
          reason: configVersions.reason,
          createdAt: configVersions.createdAt,
        })
        .from(configVersions)
        .where(eq(configVersions.kind, kind))
        .orderBy(desc(configVersions.version))
        .limit(limit);
    },

    async pendingScheduled(kind, now) {
      const [top] = await tx
        .select({ version: configVersions.version, effectiveFrom: configVersions.effectiveFrom })
        .from(configVersions)
        .where(eq(configVersions.kind, kind))
        .orderBy(desc(configVersions.version))
        .limit(1);
      return top && top.effectiveFrom.getTime() > now.getTime() ? top : null;
    },

    async lockKind(kind) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`config:${kind}`}, 0))`);
    },
  };
}
