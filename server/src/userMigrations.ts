// Schema migrations for the per-user SQLite database (UserDb).
//
// There is one SQLite database per user, so `wrangler d1 migrations apply`
// cannot reach them. Instead the SQL ships with the Worker and every UserDb
// applies whatever it has not applied yet when it starts, inside
// blockConcurrencyWhile (no request runs before the schema is current).
//
// Rules for adding a migration:
// - append a new entry; never edit or reorder an entry that has shipped,
// - keep schema.ts in step,
// - statements must be plain SQL that DO SQLite accepts (no BEGIN/COMMIT;
//   the runner wraps each migration in transactionSync).

export interface UserMigration {
  tag: string;
  statements: string[];
}

// The nutrient columns added by 0004. Spelled out (not derived from
// nutrients.ts) so a later change to the nutrient list can never alter a
// migration that has shipped.
const NEW_NUTRIENT_COLUMNS = [
  "vitamin_a_mcg",
  "vitamin_e_mg",
  "vitamin_k_mcg",
  "niacin_mg",
  "cholesterol_mg",
  "zinc_mg",
  "phosphorus_mg",
  "copper_mg",
  "saturated_fat_g",
  "n3_fat_g",
] as const;

export const USER_MIGRATIONS: UserMigration[] = [
  {
    // The single-user D1 schema as of drizzle/0018, minus the tables of the
    // retired web UI (recipe_imports, food_research_jobs, assist_proposals,
    // food_research, ai_metrics), plus catalog_food_usage and user_notes.
    tag: "0001_initial",
    statements: [
      `CREATE TABLE foods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        basis_type TEXT NOT NULL,
        basis_label TEXT NOT NULL,
        kcal REAL NOT NULL,
        protein_g REAL NOT NULL,
        fat_g REAL NOT NULL,
        carbs_g REAL NOT NULL,
        salt_g REAL,
        fiber_g REAL,
        potassium_mg REAL,
        calcium_mg REAL,
        magnesium_mg REAL,
        iron_mg REAL,
        vitamin_d_mcg REAL,
        vitamin_b1_mg REAL,
        vitamin_b2_mg REAL,
        vitamin_b6_mg REAL,
        vitamin_b12_mcg REAL,
        folate_mcg REAL,
        vitamin_c_mg REAL,
        source TEXT NOT NULL,
        blend_json TEXT,
        source_name TEXT,
        source_url TEXT,
        table_no TEXT,
        default_amount REAL NOT NULL,
        default_unit TEXT NOT NULL,
        unit_grams REAL,
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER,
        CHECK (id <= 999999)
      )`,
      `CREATE TABLE meal_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date TEXT NOT NULL,
        slot TEXT NOT NULL,
        food_id INTEGER,
        food_name TEXT NOT NULL,
        quantity REAL NOT NULL,
        unit TEXT NOT NULL,
        kcal REAL NOT NULL,
        protein_g REAL NOT NULL,
        fat_g REAL NOT NULL,
        carbs_g REAL NOT NULL,
        salt_g REAL,
        fiber_g REAL,
        potassium_mg REAL,
        calcium_mg REAL,
        magnesium_mg REAL,
        iron_mg REAL,
        vitamin_d_mcg REAL,
        vitamin_b1_mg REAL,
        vitamin_b2_mg REAL,
        vitamin_b6_mg REAL,
        vitamin_b12_mcg REAL,
        folate_mcg REAL,
        vitamin_c_mg REAL,
        eating_out INTEGER NOT NULL DEFAULT 0,
        assist_note TEXT,
        created_at INTEGER NOT NULL,
        deleted_at INTEGER
      )`,
      `CREATE INDEX meal_logs_date_idx ON meal_logs (date)`,
      `CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE target_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        effective_date TEXT NOT NULL,
        kcal REAL NOT NULL,
        protein_g REAL NOT NULL,
        fat_g REAL NOT NULL,
        carbs_g REAL NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE UNIQUE INDEX target_history_effective_date_unique ON target_history (effective_date)`,
      `CREATE TABLE recipes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        servings REAL,
        servings_label TEXT NOT NULL DEFAULT '',
        source_type TEXT NOT NULL,
        source_url TEXT,
        ingredients_json TEXT NOT NULL,
        totals_kcal REAL NOT NULL DEFAULT 0,
        totals_protein_g REAL NOT NULL DEFAULT 0,
        totals_fat_g REAL NOT NULL DEFAULT 0,
        totals_carbs_g REAL NOT NULL DEFAULT 0,
        totals_salt_g REAL,
        totals_fiber_g REAL,
        totals_potassium_mg REAL,
        totals_calcium_mg REAL,
        totals_magnesium_mg REAL,
        totals_iron_mg REAL,
        totals_vitamin_d_mcg REAL,
        totals_vitamin_b1_mg REAL,
        totals_vitamin_b2_mg REAL,
        totals_vitamin_b6_mg REAL,
        totals_vitamin_b12_mcg REAL,
        totals_folate_mcg REAL,
        totals_vitamin_c_mg REAL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      )`,
      `CREATE TABLE consumption_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        food_ids TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      )`,
      `CREATE TABLE audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        target_type TEXT,
        target_id INTEGER,
        input_json TEXT NOT NULL,
        result_json TEXT,
        ok INTEGER NOT NULL
      )`,
      `CREATE INDEX audit_logs_at_idx ON audit_logs (at)`,
      `CREATE TABLE catalog_food_usage (
        food_id INTEGER PRIMARY KEY,
        use_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER,
        CHECK (food_id >= 1000000)
      )`,
      `CREATE TABLE user_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      )`,
      `CREATE UNIQUE INDEX user_notes_live_key_unique ON user_notes (key) WHERE deleted_at IS NULL`,
      // Bookkeeping about this database itself (e.g. the one-time import
      // from the single-user D1). Not user data: not exported.
      `CREATE TABLE _user_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    ],
  },
  {
    // GOMA-245: saveRecipe used to accept any scheme z.string().url() parses,
    // so a recipe could carry a javascript: / data: source_url that a client
    // might render as <a href>. The schema now rejects those; clear the rows
    // written before it did. foods.source_url gets the same sweep: the column
    // is rendered the same way and legacy rows came in from the old D1 import.
    tag: "0002_clear_non_http_source_urls",
    statements: [
      `UPDATE recipes SET source_url = NULL
       WHERE source_url IS NOT NULL
         AND LOWER(SUBSTR(source_url, 1, 7)) <> 'http://'
         AND LOWER(SUBSTR(source_url, 1, 8)) <> 'https://'`,
      `UPDATE foods SET source_url = NULL
       WHERE source_url IS NOT NULL
         AND LOWER(SUBSTR(source_url, 1, 7)) <> 'http://'
         AND LOWER(SUBSTR(source_url, 1, 8)) <> 'https://'`,
    ],
  },
  {
    // GOMA-271: per-user delivery cursor for release notes (`get_profile.updates`).
    // Kept outside USER_TABLES so new accounts stay import-eligible (`isEmpty()`)
    // and `/account/export` contains only user-owned meal data.
    tag: "0003_release_read_state",
    statements: [
      `CREATE TABLE release_read_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_seen_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    // GOMA-284: ten more nutrients on foods, meal-log snapshots and recipe
    // totals; which food values are estimates; and where each meal-log
    // snapshot came from (including an item's decomposition).
    tag: "0004_more_nutrients_and_sources",
    statements: [
      ...NEW_NUTRIENT_COLUMNS.map((c) => `ALTER TABLE foods ADD COLUMN ${c} REAL`),
      `ALTER TABLE foods ADD COLUMN estimated_nutrients TEXT`,
      ...NEW_NUTRIENT_COLUMNS.map((c) => `ALTER TABLE meal_logs ADD COLUMN ${c} REAL`),
      `ALTER TABLE meal_logs ADD COLUMN nutrient_basis TEXT`,
      ...NEW_NUTRIENT_COLUMNS.map((c) => `ALTER TABLE recipes ADD COLUMN totals_${c} REAL`),
    ],
  },
  {
    // GOMA-287: distinguish whether an AI-researched food's citation is the
    // manufacturer's official page ('official') or a similar product
    // ('similar'), so similar-product values carry lower confidence.
    tag: "0005_food_source_kind",
    statements: [
      `ALTER TABLE foods ADD COLUMN source_kind TEXT`,
    ],
  },
  {
    // GOMA-285: allow partial kcal/PFC targets in target_history (nullable
    // columns, keeping the same column set), add nutrient_targets for dated
    // salt/sugar/micronutrient targets, and add internal target_guide_state
    // (kept outside USER_TABLES so snapshots and isEmpty() stay unaffected).
    tag: "0006_flexible_and_nutrient_targets",
    statements: [
      `CREATE TABLE target_history_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        effective_date TEXT NOT NULL,
        kcal REAL,
        protein_g REAL,
        fat_g REAL,
        carbs_g REAL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `INSERT INTO target_history_new (id, effective_date, kcal, protein_g, fat_g, carbs_g, created_at, updated_at)
       SELECT id, effective_date, kcal, protein_g, fat_g, carbs_g, created_at, updated_at FROM target_history`,
      `DROP TABLE target_history`,
      `ALTER TABLE target_history_new RENAME TO target_history`,
      `CREATE UNIQUE INDEX target_history_effective_date_unique ON target_history (effective_date)`,
      `CREATE TABLE nutrient_targets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nutrient TEXT NOT NULL,
        effective_date TEXT NOT NULL,
        min_value REAL,
        max_value REAL,
        max_exclusive INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE UNIQUE INDEX nutrient_targets_nutrient_date_unique ON nutrient_targets (nutrient, effective_date)`,
      `CREATE INDEX nutrient_targets_date_idx ON nutrient_targets (effective_date)`,
      `CREATE TABLE target_guide_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        shown_at INTEGER NOT NULL
      )`,
    ],
  },
];

/** The tables a user owns, in an order that imports cleanly. */
export const USER_TABLES = [
  "foods",
  "meal_logs",
  "settings",
  "target_history",
  "nutrient_targets",
  "recipes",
  "consumption_groups",
  "audit_logs",
  "catalog_food_usage",
  "user_notes",
] as const;
export type UserTable = (typeof USER_TABLES)[number];

const LEDGER = "_user_migrations";

/**
 * Applies every migration not yet recorded in the ledger, each in its own
 * transaction. Synchronous: call it inside blockConcurrencyWhile.
 * Returns the tags it applied.
 */
export function applyUserMigrations(
  storage: DurableObjectStorage,
  migrations: UserMigration[] = USER_MIGRATIONS,
): string[] {
  const sql = storage.sql;
  sql.exec(
    `CREATE TABLE IF NOT EXISTS ${LEDGER} (tag TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`,
  );
  const done = new Set(
    sql
      .exec<{ tag: string }>(`SELECT tag FROM ${LEDGER}`)
      .toArray()
      .map((r) => r.tag),
  );
  const applied: string[] = [];
  for (const m of migrations) {
    if (done.has(m.tag)) continue;
    storage.transactionSync(() => {
      for (const stmt of m.statements) sql.exec(stmt);
      sql.exec(`INSERT INTO ${LEDGER} (tag, applied_at) VALUES (?, ?)`, m.tag, Date.now());
    });
    applied.push(m.tag);
  }
  return applied;
}
