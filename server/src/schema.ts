// Drizzle schema for one user's database (the UserDb Durable Object's
// SQLite). Every table here belongs to exactly one user; the DO boundary
// is the tenant boundary, so no table carries a user id column.
// The SQL that creates these tables is in userMigrations.ts — keep the two
// in step.
//
// foods: the foods this user registered (label, ai, manual, blend), ids
//   1 … 999_999. Composition-table foods are not stored here; they come
//   from the shared catalog (catalog.ts, ids from 1_000_000). Nutrient
//   values are stored per basis —
//   basisType 'per100g' → values are per 100 g
//   basisType 'serving' → values are per 1 serving (see basisLabel,
//   e.g. "1食分（200g）あたり")
// meal_logs: one row per logged item (an event). Each row snapshots the
//   computed nutrients at log time, so later food edits never rewrite
//   history; daily totals are derived by summing rows at read time.
// settings: simple key/value store (targets as JSON numbers).

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const foods = sqliteTable("foods", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  basisType: text("basis_type", { enum: ["per100g", "serving"] }).notNull(),
  basisLabel: text("basis_label").notNull(),
  kcal: real("kcal").notNull(),
  proteinG: real("protein_g").notNull(),
  fatG: real("fat_g").notNull(),
  carbsG: real("carbs_g").notNull(),
  saltG: real("salt_g"),
  // Micronutrients （微量栄養素）, per the same basis as the PFC values
  // above. All nullable: unknown stays null, never 0 or a guess.
  fiberG: real("fiber_g"),
  potassiumMg: real("potassium_mg"),
  calciumMg: real("calcium_mg"),
  magnesiumMg: real("magnesium_mg"),
  ironMg: real("iron_mg"),
  vitaminDMcg: real("vitamin_d_mcg"),
  vitaminB1Mg: real("vitamin_b1_mg"),
  vitaminB2Mg: real("vitamin_b2_mg"),
  vitaminB6Mg: real("vitamin_b6_mg"),
  vitaminB12Mcg: real("vitamin_b12_mcg"),
  folateMcg: real("folate_mcg"),
  vitaminCMg: real("vitamin_c_mg"),
  vitaminAMcg: real("vitamin_a_mcg"),
  vitaminEMg: real("vitamin_e_mg"),
  vitaminKMcg: real("vitamin_k_mcg"),
  niacinMg: real("niacin_mg"),
  cholesterolMg: real("cholesterol_mg"),
  zincMg: real("zinc_mg"),
  phosphorusMg: real("phosphorus_mg"),
  copperMg: real("copper_mg"),
  saturatedFatG: real("saturated_fat_g"),
  n3FatG: real("n3_fat_g"),
  // Which of the values above are estimates rather than measured or
  // printed values: a JSON array of nutrient keys (saltG or a micronutrient
  // key). Set for blends whose parts carry estimates; null means none.
  estimatedNutrients: text("estimated_nutrients"),
  source: text("source", {
    enum: ["table", "label", "manual", "ai", "blend"],
  }).notNull(),
  // Calculation basis for source = 'blend' foods （配合計算）: JSON of
  // { note, totalGrams, parts: [{ foodId, foodName, grams, per100:
  // { kcal, proteinG, fatG, carbsG, saltG } }] } — each part's nutrient
  // contribution to 100 g of the blend, snapshotted at save time so the
  // basis stays readable even if a part food is edited later. Null for
  // all other sources.
  blendJson: text("blend_json"),
  // Citation for AI-researched foods (source = 'ai'): the public source the
  // values were taken from. Null for other sources.
  sourceName: text("source_name"),
  sourceUrl: text("source_url"),
  // For source = 'ai' foods: whether the cited page is the manufacturer's
  // official publication ('official') or a similar product used as a
  // fallback ('similar'). Null for other sources and for legacy rows saved
  // before this distinction existed.
  sourceKind: text("source_kind", {
    enum: ["official", "similar"],
  }),
  // Composition-table number （食品番号）. Always null for foods created
  // here; kept for rows carried over from the single-user database.
  tableNo: text("table_no"),
  defaultAmount: real("default_amount").notNull(),
  defaultUnit: text("default_unit").notNull(),
  unitGrams: real("unit_grams"),
  useCount: integer("use_count").notNull().default(0),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Soft delete （論理削除）: set when removed; readers skip these rows.
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
});

export const mealLogs = sqliteTable("meal_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  date: text("date").notNull(), // YYYY-MM-DD, Asia/Tokyo calendar date
  slot: text("slot", {
    enum: ["breakfast", "lunch", "dinner", "snack"],
  }).notNull(),
  // A user food (< 1_000_000) or a catalog food (>= 1_000_000).
  foodId: integer("food_id"),
  foodName: text("food_name").notNull(),
  quantity: real("quantity").notNull(),
  unit: text("unit").notNull(),
  kcal: real("kcal").notNull(),
  proteinG: real("protein_g").notNull(),
  fatG: real("fat_g").notNull(),
  carbsG: real("carbs_g").notNull(),
  saltG: real("salt_g"),
  // Micronutrient snapshot, same rule as the PFC snapshot above: copied
  // from the food at log time; null when the food's value was unknown.
  // Existing rows (logged before these columns existed) read as null.
  fiberG: real("fiber_g"),
  potassiumMg: real("potassium_mg"),
  calciumMg: real("calcium_mg"),
  magnesiumMg: real("magnesium_mg"),
  ironMg: real("iron_mg"),
  vitaminDMcg: real("vitamin_d_mcg"),
  vitaminB1Mg: real("vitamin_b1_mg"),
  vitaminB2Mg: real("vitamin_b2_mg"),
  vitaminB6Mg: real("vitamin_b6_mg"),
  vitaminB12Mcg: real("vitamin_b12_mcg"),
  folateMcg: real("folate_mcg"),
  vitaminCMg: real("vitamin_c_mg"),
  vitaminAMcg: real("vitamin_a_mcg"),
  vitaminEMg: real("vitamin_e_mg"),
  vitaminKMcg: real("vitamin_k_mcg"),
  niacinMg: real("niacin_mg"),
  cholesterolMg: real("cholesterol_mg"),
  zincMg: real("zinc_mg"),
  phosphorusMg: real("phosphorus_mg"),
  copperMg: real("copper_mg"),
  saturatedFatG: real("saturated_fat_g"),
  n3FatG: real("n3_fat_g"),
  // 外食フラグ： 1 when this entry was eaten out. The flag marks the day as
  // containing an estimated meal (public nutrition labels on chains are
  // close, but the record is still an outside meal) so the dashboard can
  // treat such days separately. Existing rows default to 0 = not eating out.
  eatingOut: integer("eating_out").notNull().default(0),
  // AIアシスト換算メモ (JSON): set only when the entry was logged through
  // the AI-assist conversion flow （基準食品 × 実効グラム）. Holds
  // { originalText, baseFoodName, factor, rationale } — what the user
  // typed, which master food served as the basis, the conversion factor
  // (an estimate, editable before logging) and its rationale. The
  // nutrient snapshot above always comes from the base food's master
  // values; the note only explains the conversion. Null for normal logs.
  assistNote: text("assist_note"),
  // Where the nutrient snapshot came from （値の出どころ）, as JSON:
  // { source, estimated, decomposed, decomposition? } — the basis the entry
  // was logged from (label, table, ai, manual, blend, recipe, dish), which
  // nutrient keys are estimates, which were filled by decomposing the item
  // into composition-table foods, and that decomposition itself (parts,
  // grams, rationale, and the check against the label values). Null for
  // entries logged before this column existed.
  nutrientBasis: text("nutrient_basis"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Soft delete （論理削除）: set when removed; readers skip these rows.
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// target_history: the daily targets as a dated history （目標の履歴）.
// One row = one target set taking effect on `effectiveDate` (YYYY-MM-DD,
// Asia/Tokyo calendar date) until the next row's date. The settings rows
// (target_kcal etc.) remain the "current" cache and always mirror the
// latest history row once history exists: changing the current target
// appends a row dated today, and editing/deleting history rows re-derives
// the settings from the newest remaining row. effectiveDate is unique —
// one target set per start date.
export const targetHistory = sqliteTable("target_history", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  effectiveDate: text("effective_date").notNull().unique(),
  kcal: real("kcal"),
  proteinG: real("protein_g"),
  fatG: real("fat_g"),
  carbsG: real("carbs_g"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// nutrient_targets: dated targets for salt, 糖質 and micronutrients
// （微量栄養素・食塩などの目標の履歴）. Kept separate from target_history
// so the external body-composition dashboard's view of PFC history stays
// unchanged. Each row carries a lower bound (minValue), an upper bound
// (maxValue, exclusive when maxExclusive = 1), or both, plus where the
// number came from.
export const nutrientTargets = sqliteTable("nutrient_targets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  nutrient: text("nutrient").notNull(),
  effectiveDate: text("effective_date").notNull(),
  minValue: real("min_value"),
  maxValue: real("max_value"),
  maxExclusive: integer("max_exclusive").notNull().default(0),
  source: text("source", {
    enum: ["user", "dri_2025_rda", "dri_2025_ai", "dri_2025_dg"],
  }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// recipes: dishes saved as a unit (レシピ単位で保存). A recipe's nutrients
// are the sum of its ingredient lines, stored as JSON so each line keeps
// its own basis: lines matched to a food-master entry carry that food's
// id/name and are recomputed server-side from the master at save time;
// 'manual' lines carry user-entered nutrients; 'unknown' lines have null
// nutrients and are excluded from the totals. Per-serving values are
// derived at read time from the totals and `servings` — never stored.
// The totals_* columns are a snapshot of the summed lines at save time,
// kept so list views and the recipe logger don't need to parse JSON.
export const recipes = sqliteTable("recipes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  servings: real("servings"), // 何人分か (e.g. 2); null when unknown
  servingsLabel: text("servings_label").notNull().default(""), // e.g. "2人分"
  sourceType: text("source_type", {
    enum: ["url", "photo", "manual"],
  }).notNull(),
  sourceUrl: text("source_url"), // the recipe page URL for sourceType 'url'
  ingredientsJson: text("ingredients_json").notNull(),
  totalsKcal: real("totals_kcal").notNull().default(0),
  totalsProteinG: real("totals_protein_g").notNull().default(0),
  totalsFatG: real("totals_fat_g").notNull().default(0),
  totalsCarbsG: real("totals_carbs_g").notNull().default(0),
  totalsSaltG: real("totals_salt_g"), // null when no line carries salt
  // Micronutrient totals, same rule as salt: null when no line carries
  // a value for that nutrient, otherwise the sum of the known lines.
  totalsFiberG: real("totals_fiber_g"),
  totalsPotassiumMg: real("totals_potassium_mg"),
  totalsCalciumMg: real("totals_calcium_mg"),
  totalsMagnesiumMg: real("totals_magnesium_mg"),
  totalsIronMg: real("totals_iron_mg"),
  totalsVitaminDMcg: real("totals_vitamin_d_mcg"),
  totalsVitaminB1Mg: real("totals_vitamin_b1_mg"),
  totalsVitaminB2Mg: real("totals_vitamin_b2_mg"),
  totalsVitaminB6Mg: real("totals_vitamin_b6_mg"),
  totalsVitaminB12Mcg: real("totals_vitamin_b12_mcg"),
  totalsFolateMcg: real("totals_folate_mcg"),
  totalsVitaminCMg: real("totals_vitamin_c_mg"),
  totalsVitaminAMcg: real("totals_vitamin_a_mcg"),
  totalsVitaminEMg: real("totals_vitamin_e_mg"),
  totalsVitaminKMcg: real("totals_vitamin_k_mcg"),
  totalsNiacinMg: real("totals_niacin_mg"),
  totalsCholesterolMg: real("totals_cholesterol_mg"),
  totalsZincMg: real("totals_zinc_mg"),
  totalsPhosphorusMg: real("totals_phosphorus_mg"),
  totalsCopperMg: real("totals_copper_mg"),
  totalsSaturatedFatG: real("totals_saturated_fat_g"),
  totalsN3FatG: real("totals_n3_fat_g"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Soft delete （論理削除）: set when removed; readers skip these rows.
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
});

// consumption_groups: named sets of foods the user wants to total
// together in the 消費ペース view (e.g. 「ソイ系」 = several soy protein
// products bought in parallel, or a replacement candidate set). Only
// the membership is stored — every number in that view is computed at
// read time from meal_logs, so a group never goes stale. foodIds is a
// JSON array of foods.id values; ids whose food was later deleted are
// dropped at read time.
export const consumptionGroups = sqliteTable("consumption_groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  foodIds: text("food_ids").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Soft delete （論理削除）: set when removed; readers skip these rows.
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
});

// audit_logs: one row per MCP write — who (OAuth user and client), which
// tool, the target row, the input as given and the result.
export const auditLogs = sqliteTable("audit_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
  userId: text("user_id").notNull(),
  clientId: text("client_id").notNull(),
  tool: text("tool").notNull(),
  targetType: text("target_type"),
  targetId: integer("target_id"),
  inputJson: text("input_json").notNull(),
  resultJson: text("result_json"),
  ok: integer("ok").notNull(),
});

// catalog_food_usage: this user's use of shared-catalog foods. The catalog
// itself is read-only and shared, so the per-user counters that `foods`
// keeps inline for user foods live here, keyed by catalog id.
export const catalogFoodUsage = sqliteTable("catalog_food_usage", {
  foodId: integer("food_id").primaryKey(),
  useCount: integer("use_count").notNull().default(0),
  lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
});

// user_notes: the user's standing notes for whoever records for them —
// usual portions, staple products, habits (「ご飯はいつも茶碗1杯 150g」).
// One live row per key; removal is a soft delete. Never health data.
export const userNotes = sqliteTable("user_notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  key: text("key").notNull(),
  category: text("category", {
    enum: ["staple", "portion", "habit", "other"],
  }).notNull(),
  content: text("content").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
});

// release_read_state: single-row internal cursor recording the newest
// release-note id delivered to this user via `get_profile.updates`.
// Intentionally excluded from USER_TABLES so it is not exported in
// snapshots and does not block `isEmpty()` for snapshot imports.
export const releaseReadState = sqliteTable("release_read_state", {
  id: integer("id").primaryKey(),
  lastSeenId: text("last_seen_id").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

// target_guide_state: single-row internal flag recording that the one-time
// first-use target guidance (`get_profile.targetGuide`) has been delivered.
// Intentionally excluded from USER_TABLES so it is not exported in
// snapshots and does not block `isEmpty()` for snapshot imports.
export const targetGuideState = sqliteTable("target_guide_state", {
  id: integer("id").primaryKey(),
  shownAt: integer("shown_at", { mode: "timestamp_ms" }).notNull(),
});
