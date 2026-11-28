// 似ている食品の提案（消費ペースの選択に足す候補）。
//
// Space 版（`server/src/actions.ts` の `suggestRelatedFoods`）の計算を
// そのまま移したもので、重み（栄養 0.7 ＋ 名前 0.3）、しきい値 0.35、
// 件数 10、並び順（スコア → 利用回数）も同じ。提案だけで、何も書かない
// 純粋な関数。

import type { NutrientValues } from "../nutrition/foods";
import { coreMatchKey } from "./foodMatch";

/** 似ている度の計算に必要な食品マスタの列。 */
export interface VectorFood extends NutrientValues {
  id: number;
  name: string;
  basisType: "per100g" | "serving";
  unitGrams: number | null;
  /** 同点のときの並び順にだけ使う。 */
  useCount: number;
}

export interface RelatedFoodSuggestion<F> {
  food: F;
  score: number;
  similarTo: string;
}

/** Per-100 g nutrient vector for similarity; null when not derivable. */
function nutrientVector(food: VectorFood): number[] | null {
  let k = 1;
  if (food.basisType === "serving") {
    if (food.unitGrams == null || food.unitGrams <= 0) return null;
    k = 100 / food.unitGrams;
  }
  return [
    food.proteinG * k,
    food.fatG * k,
    food.carbsG * k,
    (food.kcal * k) / 10,
    (food.saltG ?? 0) * k * 10,
    (food.fiberG ?? 0) * k,
  ];
}

/** Character bigrams of the folded core name, for name similarity. */
function nameBigrams(name: string): Set<string> {
  const core = coreMatchKey(name);
  const out = new Set<string>();
  for (let i = 0; i + 1 < core.length; i += 1) out.add(core.slice(i, i + 2));
  if (core.length === 1) out.add(core);
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** 栄養プロファイルの余弦類似度。どちらかが零ベクトルなら 0。 */
function cosine(a: number[], b: number[]): number {
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/**
 * 選択中の食品に似ている食品を、似ている度の高い順に最大10件。
 * 選択済みの食品と、100g あたりに直せない食品（serving 基準で1単位の
 * グラム数が無いもの）は候補から外す。
 */
export function relatedFoodSuggestions<F extends VectorFood>(
  foods: F[],
  selectedIds: number[],
): Array<RelatedFoodSuggestion<F>> {
  const selected = new Set(selectedIds);
  const byId = new Map(foods.map((f) => [f.id, f]));
  const bases = selectedIds
    .map((id) => byId.get(id))
    .filter((f): f is F => f != null)
    .map((f) => ({
      name: f.name,
      vec: nutrientVector(f),
      grams: nameBigrams(f.name),
    }))
    .filter(
      (b): b is { name: string; vec: number[]; grams: Set<string> } =>
        b.vec != null,
    );
  if (bases.length === 0) return [];
  const scored: Array<RelatedFoodSuggestion<F>> = [];
  for (const cand of foods) {
    if (selected.has(cand.id)) continue;
    const vec = nutrientVector(cand);
    if (vec == null) continue;
    const candGrams = nameBigrams(cand.name);
    let best = 0;
    let bestName = "";
    for (const base of bases) {
      const score =
        cosine(vec, base.vec) * 0.7 + jaccard(candGrams, base.grams) * 0.3;
      if (score > best) {
        best = score;
        bestName = base.name;
      }
    }
    if (best >= 0.35) {
      scored.push({ food: cand, score: best, similarTo: bestName });
    }
  }
  scored.sort((a, b) => b.score - a.score || b.food.useCount - a.food.useCount);
  return scored.slice(0, 10).map((s) => ({
    ...s,
    score: Math.round(s.score * 100) / 100,
  }));
}
