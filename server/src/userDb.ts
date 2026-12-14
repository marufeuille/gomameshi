// UserDb: one Durable Object per user, holding that user's whole database
// in its own SQLite. The object boundary is the tenant boundary — code in
// here can only ever reach one user's rows, so a missing `WHERE user_id`
// cannot leak data between users.
//
// The Worker resolves who is calling, picks the object by name
// (env.USER_DB.idFromName(name)) and calls one RPC method per request.
// /mcp runs entirely inside the object, so however many queries a tool
// makes, it is one call from the Worker.

import { DurableObject } from "cloudflare:workers";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createUserMcpHandler } from "./mcp";
import * as schema from "./schema";
import {
  diffFingerprints,
  emptyTables,
  fingerprint,
  planLegacyImport,
  readLegacyDump,
  SNAPSHOT_FORMAT,
  type LegacyImportReport,
  type Row,
  type UserSnapshot,
} from "./userData";
import { applyUserMigrations, USER_TABLES, type UserTable } from "./userMigrations";

/** The one object a self-hosted deployment uses for its single user. */
export const SELFHOST_USER = "selfhost";

function isSelfhostObject(id: DurableObjectId, env: Env): boolean {
  return id.name != null
    ? id.name === SELFHOST_USER
    : id.equals(env.USER_DB.idFromName(SELFHOST_USER));
}

export interface ImportSummary {
  rows: Record<UserTable, number>;
}

export class UserDb extends DurableObject<Env> {
  private readonly db: DrizzleSqliteDODatabase<typeof schema>;
  private readonly mcp: ReturnType<typeof createUserMcpHandler>;
  /** Set once the data is wiped, so a request already on its way cannot write again. */
  private purged = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { schema });
    this.mcp = createUserMcpHandler(this.db);
    void ctx.blockConcurrencyWhile(async () => {
      applyUserMigrations(ctx.storage);
      if (isSelfhostObject(ctx.id, env)) {
        await this.importLegacyOnce();
        this.anonymizeOwnerAuditOnce();
      }
    });
  }

  /** Serves one /mcp request for this user. */
  async handleMcp(request: Request, authInfo: AuthInfo): Promise<Response> {
    if (this.purged) return Response.json({ error: "invalid_token" }, { status: 401 });
    return this.mcp.fetch(request, { authInfo });
  }

  /** Every row of every user table, for backups and the user's own download. */
  async exportAll(): Promise<UserSnapshot> {
    const tables = emptyTables();
    for (const t of USER_TABLES) tables[t] = this.rowsOf(t);
    const sequences: UserSnapshot["sequences"] = {};
    for (const r of this.ctx.storage.sql
      .exec<{ name: string; seq: number }>("SELECT name, seq FROM sqlite_sequence")
      .toArray()) {
      if ((USER_TABLES as readonly string[]).includes(r.name)) {
        sequences[r.name as UserTable] = r.seq;
      }
    }
    return {
      format: SNAPSHOT_FORMAT,
      version: 1,
      createdAt: new Date().toISOString(),
      tables,
      sequences,
    };
  }

  /**
   * Loads a snapshot into this object. Refuses unless every user table is
   * empty. Runs in one transaction and checks the result against the
   * snapshot (row counts, daily totals, food use); any difference rolls the
   * whole import back.
   */
  async importSnapshot(snapshot: UserSnapshot): Promise<ImportSummary> {
    return this.importSync(snapshot);
  }

  /** Deletes everything this object stores. Do not call it again afterwards. */
  async purgeAll(): Promise<void> {
    this.purged = true;
    await this.ctx.storage.deleteAll();
  }

  // ------------------------------------------------------------------ internals

  private rowsOf(table: UserTable): Row[] {
    return this.ctx.storage.sql
      .exec(`SELECT * FROM "${table}" ORDER BY rowid`)
      .toArray() as Row[];
  }

  private isEmpty(): boolean {
    return USER_TABLES.every(
      (t) =>
        this.ctx.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${t}"`).one().n === 0,
    );
  }

  private meta(key: string): string | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM _user_meta WHERE key = ?", key)
      .toArray()[0];
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO _user_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private importSync(
    snapshot: UserSnapshot,
    record: { key: string; value: unknown } = { key: "snapshot_import", value: {} },
  ): ImportSummary {
    if (snapshot?.format !== SNAPSHOT_FORMAT || snapshot.version !== 1) {
      throw new Error("unsupported snapshot format");
    }
    const sql = this.ctx.storage.sql;
    const tables = { ...emptyTables(), ...snapshot.tables };
    this.ctx.storage.transactionSync(() => {
      if (!this.isEmpty()) throw new Error("UserDb is not empty; refusing to import");
      for (const t of USER_TABLES) {
        const columns = new Set(
          sql.exec<{ name: string }>(`PRAGMA table_info("${t}")`).toArray().map((c) => c.name),
        );
        for (const row of tables[t]) {
          const keys = Object.keys(row);
          const unknown = keys.filter((k) => !columns.has(k));
          if (unknown.length > 0) throw new Error(`${t}: unknown columns ${unknown.join(", ")}`);
          sql.exec(
            `INSERT INTO "${t}" (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`,
            ...keys.map((k) => row[k]),
          );
        }
      }
      for (const [name, seq] of Object.entries(snapshot.sequences ?? {})) {
        if (!(USER_TABLES as readonly string[]).includes(name) || typeof seq !== "number") continue;
        // Inserting explicit ids already raised the counter to the max id;
        // keep the old counter when it is higher (ids of hard-deleted rows).
        sql.exec("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = ?", seq, name);
        sql.exec(
          "INSERT INTO sqlite_sequence (name, seq) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ?)",
          name,
          seq,
          name,
        );
      }
      const actual = emptyTables();
      for (const t of USER_TABLES) actual[t] = this.rowsOf(t);
      const problems = diffFingerprints(fingerprint(tables), fingerprint(actual));
      if (problems.length > 0) {
        throw new Error(`import verification failed: ${problems.slice(0, 5).join("; ")}`);
      }
      // Recorded in the same transaction, so a crash can never leave the
      // data imported but the import unrecorded.
      this.setMeta(
        record.key,
        JSON.stringify({ at: new Date().toISOString(), ...(record.value as object) }),
      );
    });
    return {
      rows: Object.fromEntries(USER_TABLES.map((t) => [t, tables[t].length])) as Record<
        UserTable,
        number
      >,
    };
  }

  /**
   * Self-hosted deployments used to keep everything in one D1 database.
   * The first time the self-host object starts with that database still
   * bound as LEGACY_DB, it copies the data in (composition-table foods
   * become catalog references) and records the outcome, so it never runs
   * twice. The old database is only read, never changed.
   *
   * wrangler.jsonc no longer declares the binding: whoever still has that
   * database adds the block back for one deploy (DEPLOY.md), so the type
   * is written here rather than taken from the generated bindings.
   */
  private async importLegacyOnce(): Promise<void> {
    if (this.meta("legacy_import") != null) return;
    const legacy = (this.env as { LEGACY_DB?: D1Database }).LEGACY_DB;
    if (!legacy) return;
    if (!this.isEmpty()) {
      this.setMeta("legacy_import", JSON.stringify({ skipped: "not empty" }));
      return;
    }
    const dump = await readLegacyDump(legacy);
    if (!dump) {
      this.setMeta("legacy_import", JSON.stringify({ skipped: "no legacy data" }));
      return;
    }
    const { snapshot, report } = planLegacyImport(dump);
    if (report.problems.length > 0) {
      console.error(JSON.stringify({ msg: "legacy import refused", problems: report.problems }));
      throw new Error(`legacy import refused: ${report.problems.join("; ")}`);
    }
    this.importSync(snapshot, { key: "legacy_import", value: { report } });
    this.anonymizeOwnerAudit();
    console.log(JSON.stringify({ msg: "legacy import done", report: summarize(report) }));
  }

  /**
   * Audit rows written before grants carried only a user id named the owner
   * by email. In the self-host object every row is the owner's, so they all
   * become "selfhost". Runs once, after the legacy import (which brings the
   * old rows in), and again after any later legacy import.
   */
  private anonymizeOwnerAuditOnce(): void {
    if (this.meta("audit_owner_anonymized") != null) return;
    this.anonymizeOwnerAudit();
  }

  private anonymizeOwnerAudit(): void {
    this.ctx.storage.transactionSync(() => {
      const changed = this.ctx.storage.sql.exec(
        "UPDATE audit_logs SET user_id = ? WHERE user_id <> ?",
        SELFHOST_USER,
        SELFHOST_USER,
      ).rowsWritten;
      this.setMeta(
        "audit_owner_anonymized",
        JSON.stringify({ at: new Date().toISOString(), rows: changed }),
      );
    });
  }

  /** The recorded outcome of the one-time D1 import, if any. */
  async legacyImportStatus(): Promise<unknown> {
    const raw = this.meta("legacy_import");
    return raw ? (JSON.parse(raw) as unknown) : null;
  }
}

function summarize(report: LegacyImportReport) {
  return {
    remappedFoods: report.remappedFoods,
    keptUserFoods: report.keptUserFoods,
    rewritten: report.rewritten,
    copied: report.copied,
    notCarried: report.notCarried,
  };
}
