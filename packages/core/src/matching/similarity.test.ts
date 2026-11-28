// 似ている食品の提案の規則の固定。提案だけで何も書かないこと、
// 100g あたりに直せない食品は候補から外すこと。
import { expect, test } from "bun:test";
import { emptyMicros } from "../nutrition/micros";
import { relatedFoodSuggestions, type VectorFood } from "./similarity";

function food(over: Partial<VectorFood> & { id: number; name: string }): VectorFood {
  return {
    ...emptyMicros(),
    basisType: "per100g",
    unitGrams: null,
    useCount: 0,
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
const genmai = food({
  id: 2,
  name: "玄米ご飯",
  kcal: 152,
  proteinG: 2.8,
  fatG: 1,
  carbsG: 35.6,
  saltG: 0,
  fiberG: 1.4,
});
const oil = food({
  id: 3,
  name: "調合油",
  kcal: 886,
  proteinG: 0,
  fatG: 100,
  carbsG: 0,
  saltG: 0,
});

test("栄養と名前が近い食品を、似ている順に返す", () => {
  const out = relatedFoodSuggestions([gohan, genmai, oil], [1]);
  expect(out.map((s) => s.food.name)).toEqual(["玄米ご飯"]);
  expect(out[0]?.similarTo).toBe("ご飯");
  // スコアは小数2桁で返る
  expect(out[0]?.score).toBe(Math.round((out[0]?.score ?? 0) * 100) / 100);
  expect(out[0]!.score).toBeGreaterThan(0.35);
});

test("選択済みの食品は候補にしない", () => {
  const out = relatedFoodSuggestions([gohan, genmai, oil], [1, 2]);
  expect(out).toEqual([]);
});

test("100g あたりに直せない食品（1単位のグラム数が無い serving 基準）は飛ばす", () => {
  const nazo = food({
    ...genmai,
    id: 4,
    name: "玄米ご飯（1杯）",
    basisType: "serving",
    unitGrams: null,
  });
  const out = relatedFoodSuggestions([gohan, nazo], [1]);
  expect(out).toEqual([]);
  // 1単位のグラム数があれば 100g あたりに直して比べられる
  const naoru = food({ ...nazo, id: 5, unitGrams: 150 });
  expect(relatedFoodSuggestions([gohan, naoru], [1]).length).toBe(1);
});

test("選択した食品が1件も計算できないときは何も返さない", () => {
  const serving = food({
    id: 9,
    name: "謎の一皿",
    basisType: "serving",
    unitGrams: null,
  });
  expect(relatedFoodSuggestions([serving, gohan, genmai], [9])).toEqual([]);
});

test("同点のときは利用回数の多い食品が先", () => {
  const a = food({ ...genmai, id: 6, name: "玄米ご飯", useCount: 1 });
  const b = food({ ...genmai, id: 7, name: "玄米ご飯", useCount: 9 });
  const out = relatedFoodSuggestions([gohan, a, b], [1]);
  expect(out.map((s) => s.food.id)).toEqual([7, 6]);
});

test("最大10件", () => {
  const many = [gohan];
  for (let i = 0; i < 15; i += 1) {
    many.push(food({ ...genmai, id: 100 + i, name: `玄米ご飯${i}` }));
  }
  expect(relatedFoodSuggestions(many, [1]).length).toBe(10);
});
