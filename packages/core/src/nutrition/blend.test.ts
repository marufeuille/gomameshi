// 配合食品の計算の規則の固定。
// - 出来上がり重量での 100g 換算（部品の合計と違ってよい）
// - 塩分・微量栄養素は、部品の全部に値があるときだけ入れる
// - 部品の栄養値はマスタからだけ出す
import { expect, test } from "bun:test";
import { CoreError } from "../errors";
import { computeBlend, type BlendFood } from "./blend";
import { emptyMicros } from "./micros";

function food(over: Partial<BlendFood> & { id: number; name: string }): BlendFood {
  return {
    ...emptyMicros(),
    basisType: "per100g",
    unitGrams: null,
    defaultUnit: "g",
    kcal: 0,
    proteinG: 0,
    fatG: 0,
    carbsG: 0,
    saltG: null,
    ...over,
  };
}

const gohan = food({
  id: 1,
  name: "ご飯",
  kcal: 156,
  proteinG: 2.5,
  fatG: 0.3,
  carbsG: 37.1,
  saltG: 0,
  fiberG: 1.5,
});
const mochimugi = food({
  id: 2,
  name: "もち麦",
  kcal: 340,
  proteinG: 9.5,
  fatG: 2.1,
  carbsG: 72,
  saltG: 0,
  fiberG: 12.9,
});
const master = new Map([
  [1, gohan],
  [2, mochimugi],
]);

test("出来上がり 100g あたりに直す（部品の合計と違ってよい）", () => {
  const r = computeBlend(
    { totalGrams: 200, parts: [{ foodId: 1, grams: 100 }, { foodId: 2, grams: 100 }] },
    master,
  );
  expect(r.nutrients.kcal).toBe(248); // (156+340)/2
  expect(r.nutrients.proteinG).toBe(6);
  expect(r.nutrients.carbsG).toBe(54.6);
  expect(r.nutrients.saltG).toBe(0);
  expect(r.nutrients.fiberG).toBe(7.2);
  // 炊き上がりで重くなる（水を吸う）ぶんは totalGrams で効く
  const heavier = computeBlend(
    { totalGrams: 400, parts: [{ foodId: 1, grams: 100 }, { foodId: 2, grams: 100 }] },
    master,
  );
  expect(heavier.nutrients.kcal).toBe(124);
});

test("根拠には部品ごとの 100g あたりの寄与が残る", () => {
  const r = computeBlend(
    {
      totalGrams: 200,
      note: " 炊き上がり重量での割合 ",
      parts: [{ foodId: 1, grams: 150 }, { foodId: 2, grams: 50 }],
    },
    master,
  );
  expect(r.basis.totalGrams).toBe(200);
  expect(r.basis.note).toBe("炊き上がり重量での割合");
  expect(r.basis.parts.map((p) => [p.foodName, p.grams, p.kcal])).toEqual([
    ["ご飯", 150, 117], // 156×1.5 ÷ 2
    ["もち麦", 50, 85], // 340×0.5 ÷ 2
  ]);
  expect(r.basisLine).toBe(
    "配合計算：ご飯 150g ＋ もち麦 50g（全200g）／炊き上がり重量での割合",
  );
  // メモが無ければ付かない
  const noNote = computeBlend(
    { totalGrams: 200, parts: [{ foodId: 1, grams: 100 }, { foodId: 2, grams: 100 }] },
    master,
  );
  expect(noNote.basisLine).toBe("配合計算：ご飯 100g ＋ もち麦 100g（全200g）");
});

test("1つでも不明な部品があれば、その栄養素は null（部分的な合計を確定値にしない）", () => {
  const nazo = food({ id: 3, name: "謎の粉", kcal: 100, proteinG: 1, fatG: 1, carbsG: 20 });
  const r = computeBlend(
    { totalGrams: 200, parts: [{ foodId: 1, grams: 100 }, { foodId: 3, grams: 100 }] },
    new Map([[1, gohan], [3, nazo]]),
  );
  expect(r.nutrients.kcal).toBe(128);
  expect(r.nutrients.saltG).toBe(null); // 謎の粉の塩分が不明
  expect(r.nutrients.fiberG).toBe(null); // 食物繊維も不明
});

test("マスタに無い部品は unknown_food で断る", () => {
  try {
    computeBlend({ totalGrams: 200, parts: [{ foodId: 99, grams: 100 }] }, master);
    throw new Error("should throw");
  } catch (e) {
    expect(e).toBeInstanceOf(CoreError);
    expect((e as CoreError).code).toBe("unknown_food");
    expect((e as CoreError).message).toBe("部品の食品がマスタに見つかりませんでした");
  }
});

test("グラム換算できない食品は部品にできない", () => {
  const serving = food({ id: 4, name: "謎の一皿", basisType: "serving", unitGrams: null });
  try {
    computeBlend(
      { totalGrams: 200, parts: [{ foodId: 4, grams: 100 }] },
      new Map([[4, serving]]),
    );
    throw new Error("should throw");
  } catch (e) {
    expect(e).toBeInstanceOf(CoreError);
    expect((e as CoreError).code).toBe("basis_mismatch");
    expect((e as CoreError).message).toBe(
      "「謎の一皿」はグラム換算できない食品のため部品にできません",
    );
  }
});
