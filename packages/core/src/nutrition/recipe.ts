// レシピの計算: 材料1行ごとの栄養値、合計、1人分、そして材料名の照合。
//
// Space 版（`server/src/actions.ts`）の実装をそのまま移したもので、丸めも
// 「分かっている行だけ足す」規則も同じ。栄養値は必ず「マスタ食品 ×
// グラム」から出す（`nutrientsForGrams`）。グラム数が分からない行、
// マスタが消えた行は basisMode を 'unknown' に落として、数値を持たせない。
//
// 行の形（`Ingredient`）はアクションの zod（`ingredientSchema`）と同じ
// 並びの素の型にしてある。ホストの zod とコアの zod を混ぜないため、
// 検証スキーマは Space 版に残してあり、P3 でイベント型から一本化する。

import {
  bestFoodMatch,
  foodCores,
  type MatchableFood,
} from "../matching/foodMatch";
import {
  emptyMicros,
  microsOf,
  scaleMicros,
  sumMicros,
  type MicroValues,
} from "./micros";
import { nutrientsForGrams, type FoodBasis } from "./foods";
import { round1, round2 } from "./round";

/** レシピの材料1行。数値が null なのは「不明」で、0 ではない。 */
export interface Ingredient extends MicroValues {
  name: string;
  amount: number | null;
  unit: string;
  amountText: string;
  grams: number | null;
  matchedFoodId: number | null;
  matchedFoodName: string | null;
  /** 'food' はマスタ食品 × グラムで計算済み。'unknown' は数値なし。 */
  basisMode: "food" | "manual" | "unknown";
  kcal: number | null;
  proteinG: number | null;
  fatG: number | null;
  carbsG: number | null;
  saltG: number | null;
}

/** レシピ全体（または1人分）の合計。`complete` は全行が計算できたか。 */
export interface RecipeTotals extends MicroValues {
  kcal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  saltG: number | null;
  complete: boolean;
}

/** 照合と計算の両方に使う食品マスタの列。 */
export interface RecipeFood extends FoodBasis, MatchableFood {}

/** 根拠の表示1件（同じ出典はまとめる）。 */
export interface RecipeBasisEntry {
  label: string;
  sourceName: string | null;
  sourceUrl: string | null;
}

/** 根拠の表示に使う食品マスタの列。 */
export interface BasisFood {
  source: string;
  sourceName: string | null;
  sourceUrl: string | null;
}

export function sumIngredients(lines: Ingredient[]): RecipeTotals {
  let kcal = 0,
    p = 0,
    f = 0,
    c = 0,
    salt = 0,
    hasSalt = false,
    complete = true;
  const knownLines: Ingredient[] = [];
  for (const l of lines) {
    if (l.kcal == null || l.proteinG == null || l.fatG == null || l.carbsG == null) {
      complete = false;
      continue;
    }
    knownLines.push(l);
    kcal += l.kcal;
    p += l.proteinG;
    f += l.fatG;
    c += l.carbsG;
    if (l.saltG != null) {
      salt += l.saltG;
      hasSalt = true;
    }
  }
  return {
    kcal: Math.round(kcal),
    proteinG: round1(p),
    fatG: round1(f),
    carbsG: round1(c),
    saltG: hasSalt ? round2(salt) : null,
    // Like salt: sum the lines that carry a value, null when none do.
    ...sumMicros(knownLines.map((l) => microsOf(l))),
    complete,
  };
}

export function perServingOf(
  totals: RecipeTotals,
  servings: number | null,
): RecipeTotals | null {
  if (servings == null || servings <= 0) return null;
  return {
    kcal: Math.round(totals.kcal / servings),
    proteinG: round1(totals.proteinG / servings),
    fatG: round1(totals.fatG / servings),
    carbsG: round1(totals.carbsG / servings),
    saltG: totals.saltG == null ? null : round2(totals.saltG / servings),
    ...scaleMicros(microsOf(totals), 1 / servings),
    complete: totals.complete,
  };
}

/**
 * Recompute one line from its matched master food. A 'food' line whose
 * food vanished or whose grams are unknown degrades to 'unknown' rather
 * than keeping numbers nobody can stand behind.
 */
export function recomputeLine<F extends FoodBasis>(
  line: Ingredient,
  foodById: Map<number, F>,
): Ingredient {
  if (line.basisMode !== "food") return line;
  const food = line.matchedFoodId != null ? foodById.get(line.matchedFoodId) : undefined;
  if (!food || line.grams == null) {
    return {
      ...line,
      basisMode: "unknown",
      kcal: null,
      proteinG: null,
      fatG: null,
      carbsG: null,
      saltG: null,
      ...emptyMicros(),
    };
  }
  const n = nutrientsForGrams(food, line.grams);
  if (!n) {
    return {
      ...line,
      basisMode: "unknown",
      kcal: null,
      proteinG: null,
      fatG: null,
      carbsG: null,
      saltG: null,
      ...emptyMicros(),
    };
  }
  return { ...line, matchedFoodName: food.name, ...n };
}

export function recomputeLines<F extends FoodBasis>(
  lines: Ingredient[],
  foodById: Map<number, F>,
): Ingredient[] {
  return lines.map((l) => recomputeLine(l, foodById));
}

/**
 * Match raw extracted ingredients (name + printed amount + gram estimate)
 * against the food master. A name match with a known gram amount becomes
 * a 'food' line with real master nutrients; anything else stays
 * 'unknown' for the user to resolve in the editor — values are never
 * guessed. The master is the full composition table (~2,500 foods), so
 * matching runs on core names with recipe/table alias rewrites (see
 * coreMatchKey / INGREDIENT_ALIASES) instead of raw substring equality.
 */
export function matchIngredients<F extends RecipeFood>(
  raw: Array<{ name: string; amountText?: string; grams?: number | null }>,
  foods: F[],
): Ingredient[] {
  const cores = foods.map((f) => foodCores(f.name));
  return raw.map((r) => {
    const name = r.name.trim();
    const grams = r.grams != null && r.grams > 0 ? r.grams : null;
    const best = bestFoodMatch(name, foods, cores);
    const base: Ingredient = {
      name,
      amount: grams,
      unit: grams != null ? "g" : "",
      amountText: (r.amountText ?? "").slice(0, 60),
      grams,
      matchedFoodId: best?.id ?? null,
      matchedFoodName: best?.name ?? null,
      basisMode: "unknown",
      kcal: null,
      proteinG: null,
      fatG: null,
      carbsG: null,
      saltG: null,
      ...emptyMicros(),
    };
    if (best && grams != null) {
      return recomputeLine({ ...base, basisMode: "food" }, new Map([[best.id, best]]));
    }
    return base;
  });
}

/** The distinct estimation bases behind a recipe, for display. */
export function recipeBasis<F extends BasisFood>(
  lines: Ingredient[],
  foodById: Map<number, F>,
): RecipeBasisEntry[] {
  const seen = new Map<string, RecipeBasisEntry>();
  for (const l of lines) {
    if (l.basisMode !== "food" || l.matchedFoodId == null) continue;
    const food = foodById.get(l.matchedFoodId);
    if (!food) continue;
    const label =
      food.source === "table"
        ? "日本食品標準成分表"
        : food.source === "ai"
          ? "AI調査（食品マスタ）"
          : food.source === "label"
            ? "栄養成分表示の写真（食品マスタ）"
            : "食品マスタ（手入力）";
    const key = `${label}:${food.sourceUrl ?? ""}`;
    if (seen.has(key)) continue;
    seen.set(key, {
      label,
      sourceName: food.sourceName,
      sourceUrl: food.sourceUrl,
    });
  }
  return [...seen.values()];
}
