// レシピの計算の規則の固定。
// - 数値は「マスタ食品 × グラム」からだけ出す
// - 分からない行は数値を持たせず、合計も「分かっている行だけ」で出す
// - 不明な栄養素は null のまま（0 で埋めない）
import { expect, test } from "bun:test";
import { emptyMicros } from "./micros";
import {
  matchIngredients,
  perServingOf,
  recipeBasis,
  recomputeLine,
  recomputeLines,
  sumIngredients,
  type Ingredient,
  type RecipeFood,
} from "./recipe";

function food(over: Partial<RecipeFood> & { id: number; name: string }): RecipeFood {
  return {
    ...emptyMicros(),
    basisType: "per100g",
    unitGrams: null,
    defaultUnit: "g",
    tableNo: null,
    kcal: 0,
    proteinG: 0,
    fatG: 0,
    carbsG: 0,
    saltG: null,
    ...over,
  };
}

const tamanegi = food({
  id: 1,
  name: "たまねぎ りん茎 生",
  tableNo: "06153",
  kcal: 33,
  proteinG: 1,
  fatG: 0.1,
  carbsG: 8.4,
  saltG: 0,
  fiberG: 1.5,
});
const buta = food({
  id: 2,
  name: "ぶた ［大型種肉］ ばら 脂身つき 生",
  tableNo: "11129",
  kcal: 366,
  proteinG: 14.4,
  fatG: 35.4,
  carbsG: 0.1,
  saltG: 0.1,
});

function line(over: Partial<Ingredient> = {}): Ingredient {
  return {
    ...emptyMicros(),
    name: "たまねぎ",
    amount: 100,
    unit: "g",
    amountText: "1個",
    grams: 100,
    matchedFoodId: null,
    matchedFoodName: null,
    basisMode: "unknown",
    kcal: null,
    proteinG: null,
    fatG: null,
    carbsG: null,
    saltG: null,
    ...over,
  };
}

test("マスタ食品 × グラム で1行を計算する", () => {
  const l = recomputeLine(
    line({ basisMode: "food", matchedFoodId: 1, grams: 200 }),
    new Map([[1, tamanegi]]),
  );
  expect(l.kcal).toBe(66);
  expect(l.proteinG).toBe(2);
  expect(l.carbsG).toBe(16.8);
  expect(l.saltG).toBe(0);
  expect(l.fiberG).toBe(3);
  expect(l.matchedFoodName).toBe("たまねぎ りん茎 生");
  // 食品に値が無い微量栄養素は null のまま
  expect(l.ironMg).toBe(null);
});

test("マスタが消えた行・グラム数が分からない行は数値を持たない", () => {
  const gone = recomputeLine(
    line({ basisMode: "food", matchedFoodId: 999, grams: 100 }),
    new Map([[1, tamanegi]]),
  );
  expect(gone.basisMode).toBe("unknown");
  expect(gone.kcal).toBe(null);
  const noGrams = recomputeLine(
    line({ basisMode: "food", matchedFoodId: 1, grams: null }),
    new Map([[1, tamanegi]]),
  );
  expect(noGrams.basisMode).toBe("unknown");
  expect(noGrams.fiberG).toBe(null);
  // グラム換算できない食品（1単位のグラム数が無い serving 基準）も同じ
  const serving = food({ id: 3, name: "謎の一皿", basisType: "serving", unitGrams: null });
  const cannot = recomputeLine(
    line({ basisMode: "food", matchedFoodId: 3, grams: 100 }),
    new Map([[3, serving]]),
  );
  expect(cannot.basisMode).toBe("unknown");
  // 手入力の行（manual）はそのまま通す
  const manual = line({ basisMode: "manual", kcal: 120, proteinG: 1, fatG: 2, carbsG: 3 });
  expect(recomputeLine(manual, new Map([[1, tamanegi]]))).toEqual(manual);
});

test("合計は分かっている行だけを足し、1行でも欠ければ complete=false", () => {
  const lines = recomputeLines(
    [
      line({ basisMode: "food", matchedFoodId: 1, grams: 100 }),
      line({ name: "塩少々", grams: null }),
    ],
    new Map([[1, tamanegi]]),
  );
  const t = sumIngredients(lines);
  expect(t.kcal).toBe(33);
  expect(t.complete).toBe(false);
  expect(t.saltG).toBe(0);
  expect(t.fiberG).toBe(1.5);
  // 全部そろえば complete=true
  const ok = sumIngredients([
    recomputeLine(line({ basisMode: "food", matchedFoodId: 1, grams: 100 }), new Map([[1, tamanegi]])),
    recomputeLine(line({ basisMode: "food", matchedFoodId: 2, grams: 50 }), new Map([[2, buta]])),
  ]);
  expect(ok.complete).toBe(true);
  expect(ok.kcal).toBe(216); // 33 + 183
  expect(ok.saltG).toBe(0.05);
});

test("塩分と微量栄養素は、持っている行が無ければ null（0 ではない）", () => {
  const t = sumIngredients([
    line({ basisMode: "manual", kcal: 100, proteinG: 1, fatG: 2, carbsG: 3 }),
  ]);
  expect(t.kcal).toBe(100);
  expect(t.saltG).toBe(null);
  expect(t.fiberG).toBe(null);
  expect(t.complete).toBe(true);
});

test("1人分は人数で割る（人数が無ければ null）", () => {
  const t = sumIngredients([
    recomputeLine(line({ basisMode: "food", matchedFoodId: 1, grams: 200 }), new Map([[1, tamanegi]])),
  ]);
  const per = perServingOf(t, 2);
  expect(per?.kcal).toBe(33);
  expect(per?.fiberG).toBe(1.5);
  expect(perServingOf(t, null)).toBe(null);
  expect(perServingOf(t, 0)).toBe(null);
});

test("材料名の照合: グラム数が分かる行だけ food になる", () => {
  const lines = matchIngredients(
    [
      { name: "玉ねぎ", amountText: "1個", grams: 200 },
      { name: "豚バラ肉", amountText: "少し", grams: null },
      { name: "クスクス", amountText: "適量", grams: 50 },
    ],
    [tamanegi, buta],
  );
  expect(lines[0]?.basisMode).toBe("food");
  expect(lines[0]?.matchedFoodName).toBe("たまねぎ りん茎 生");
  expect(lines[0]?.kcal).toBe(66);
  // 照合はできてもグラム数が無ければ数値を入れない
  expect(lines[1]?.matchedFoodId).toBe(2);
  expect(lines[1]?.basisMode).toBe("unknown");
  expect(lines[1]?.kcal).toBe(null);
  // 照合できない名前は食品も付かない
  expect(lines[2]?.matchedFoodId).toBe(null);
  expect(lines[2]?.basisMode).toBe("unknown");
});

test("根拠は出典ごとにまとめる", () => {
  const foods = new Map([
    [1, { source: "table", sourceName: "日本食品標準成分表（八訂）", sourceUrl: "https://x" }],
    [2, { source: "table", sourceName: "日本食品標準成分表（八訂）", sourceUrl: "https://x" }],
    [3, { source: "label", sourceName: "パッケージ", sourceUrl: null }],
  ]);
  const basis = recipeBasis(
    [
      line({ basisMode: "food", matchedFoodId: 1 }),
      line({ basisMode: "food", matchedFoodId: 2 }),
      line({ basisMode: "food", matchedFoodId: 3 }),
      line({ basisMode: "unknown", matchedFoodId: 1 }),
    ],
    foods,
  );
  expect(basis.map((b) => b.label)).toEqual([
    "日本食品標準成分表",
    "栄養成分表示の写真（食品マスタ）",
  ]);
});
