// 配合食品（自宅で複数の食品を混ぜたもの）の計算。
//
// Space 版（`server/src/actions.ts` の `saveBlendFood`）の計算部分を
// そのまま移したもので、丸めも、出来上がり重量での 100g 換算も、
// 「全部の部品に値があるときだけ塩分・微量栄養素を入れる」規則も同じ。
//
// ここは計算だけで、食品マスタへの書き込みは器に残る（Space 版は
// アクションが行を組み立てて保存する）。
//
// 部品の栄養値は必ず「マスタ食品 × グラム」から出す。部品が送ってきた
// 数値は使わない。

import { CoreError } from "../errors";
import { nutrientsForGrams, type FoodBasis, type NutrientValues } from "./foods";
import {
  microsOf,
  scaleMicros,
  MICRO_KEYS,
  MICRO_ROUND,
  type MicroKey,
  type MicroValues,
} from "./micros";
import { fmtNum, round1, round2 } from "./round";

/** 計算に必要な食品マスタの列。 */
export interface BlendFood extends FoodBasis {
  id: number;
}

/** 部品の指定（どの食品を何グラム）。 */
export interface BlendPartInput {
  foodId: number;
  grams: number;
}

/** 保存される計算の根拠: 部品1件ぶんの 100g あたりの寄与。 */
export interface BlendPartBasis extends MicroValues {
  foodId: number;
  foodName: string;
  grams: number;
  kcal: number;
  proteinG: number;
  fatG: number;
  carbsG: number;
  saltG: number | null;
}

/** 保存される計算の根拠（`blend_json` の中身）。 */
export interface BlendBasis {
  note: string;
  totalGrams: number;
  parts: BlendPartBasis[];
}

export interface BlendResult {
  /** 出来上がり 100g あたりの栄養値。 */
  nutrients: NutrientValues;
  /** 一行の根拠（`source_name` に入れる文言）。 */
  basisLine: string;
  basis: BlendBasis;
}

export interface BlendInput {
  /** 出来上がりの重量。部品の合計と違ってよい（煮詰まる・水を吸う）。 */
  totalGrams: number;
  note?: string;
  parts: BlendPartInput[];
}

/**
 * 配合食品の 100g あたりの栄養値と、その根拠を出す。
 *
 * 塩分と微量栄養素は、部品の**全部**に値があるときだけ値を入れる。
 * 一部だけ足した数は「確かな（小さすぎる）合計」に見えてしまうので、
 * 欠けがあればその栄養素は null（不明）のままにする。
 */
export function computeBlend<F extends BlendFood>(
  args: BlendInput,
  foodById: Map<number, F>,
): BlendResult {
  const total = args.totalGrams;
  let kcal = 0,
    p = 0,
    f = 0,
    c = 0,
    salt = 0,
    saltComplete = true;
  const microSums = {} as Record<MicroKey, number>;
  const microComplete = {} as Record<MicroKey, boolean>;
  for (const key of MICRO_KEYS) {
    microSums[key] = 0;
    microComplete[key] = true;
  }
  const basisParts: BlendPartBasis[] = [];
  for (const part of args.parts) {
    const food = foodById.get(part.foodId);
    if (!food) {
      throw new CoreError(
        "unknown_food",
        "部品の食品がマスタに見つかりませんでした",
        { path: ["parts"] },
      );
    }
    const n = nutrientsForGrams(food, part.grams);
    if (!n) {
      throw new CoreError(
        "basis_mismatch",
        `「${food.name}」はグラム換算できない食品のため部品にできません`,
        { path: ["parts"] },
      );
    }
    kcal += n.kcal;
    p += n.proteinG;
    f += n.fatG;
    c += n.carbsG;
    if (n.saltG == null) saltComplete = false;
    else salt += n.saltG;
    for (const key of MICRO_KEYS) {
      const v = n[key];
      if (v == null) microComplete[key] = false;
      else microSums[key] += v;
    }
    const k = 100 / total;
    basisParts.push({
      foodId: food.id,
      foodName: food.name,
      grams: part.grams,
      kcal: Math.round(n.kcal * k),
      proteinG: round1(n.proteinG * k),
      fatG: round1(n.fatG * k),
      carbsG: round1(n.carbsG * k),
      saltG: n.saltG == null ? null : round2(n.saltG * k),
      ...scaleMicros(microsOf(n), k),
    });
  }
  const k = 100 / total;
  const note = (args.note ?? "").trim();
  const basisLine =
    "配合計算：" +
    basisParts.map((bp) => `${bp.foodName} ${fmtNum(bp.grams)}g`).join(" ＋ ") +
    `（全${fmtNum(total)}g）` +
    (note ? `／${note}` : "");
  const micros = {} as MicroValues;
  for (const key of MICRO_KEYS) {
    micros[key] = microComplete[key]
      ? MICRO_ROUND[key](microSums[key] * k)
      : null;
  }
  return {
    nutrients: {
      kcal: Math.round(kcal * k),
      proteinG: round1(p * k),
      fatG: round1(f * k),
      carbsG: round1(c * k),
      saltG: saltComplete ? round2(salt * k) : null,
      ...micros,
    },
    basisLine,
    basis: { note, totalGrams: total, parts: basisParts },
  };
}
