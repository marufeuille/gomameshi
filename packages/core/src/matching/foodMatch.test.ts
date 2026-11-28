// 照合の規則の固定。Space 版からそのまま移したので、ここで固定するのは
// 「移す前と同じ結果になる」ことと、スコアの効き方（下処理の違い・菓子類・
// 1文字クエリ・別名の書き換え）。
import { expect, test } from "bun:test";
import {
  bestFoodMatch,
  coreMatchKey,
  foodCores,
  queryVariants,
  topFoodMatches,
  type MatchableFood,
} from "./foodMatch";

function f(id: number, name: string, tableNo: string | null = null): MatchableFood {
  return { id, name, tableNo };
}

// 成分表に近い形の小さなマスタ（評価セット）。
const MASTER: MatchableFood[] = [
  f(1, "たまねぎ りん茎 生", "06153"),
  f(2, "たまねぎ りん茎 ゆで", "06154"),
  f(3, "しょうが 根茎 皮なし 生", "06103"),
  f(4, "にわとり ［若どり・主品目］ もも 皮つき 生", "11221"),
  f(5, "にわとり ［親・主品目］ もも 皮つき 生", "11217"),
  f(6, "こいくちしょうゆ", "17007"),
  f(7, "魚醤油 いかなごしょうゆ", "17133"),
  f(8, "しろさけ 生", "10134"),
  f(9, "しろさけ 焼き", "10135"),
  f(10, "しろさけ イクラ", "10140"),
  f(11, "発酵バター 有塩バター", "14019"),
  f(12, "バタースコッチ", "15111"),
  f(13, "水あめ", "03024"),
  f(14, "こむぎ ［小麦粉］ 薄力粉 1等", "01015"),
  f(15, "小麦粉あられ", "15101"),
  f(16, "だいこん 根 皮つき 生", "06132"),
  f(17, "だいこん 葉 生", "06130"),
  f(18, "食塩", "17012"),
  f(19, "調合油", "14006"),
  f(20, "ごま油", "14002"),
  // 利用者が自分で登録した食品（tableNo は無い）
  f(21, "鮭（しろざけ・生）"),
  f(22, "鶏むね肉（皮なし）"),
  f(23, "にわとり ［若どり・主品目］ むね 皮つき 生", "11219"),
];
const CORES = MASTER.map((m) => foodCores(m.name));

function best(name: string): string | null {
  return bestFoodMatch(name, MASTER, CORES)?.name ?? null;
}

test("coreMatchKey: 分類の雑音だけを落として、食品そのものの名前を残す", () => {
  // ［若どり・主品目］は棚の名前なので落ちる
  expect(coreMatchKey("にわとり ［若どり・主品目］ むね 皮なし 生")).toBe(
    "にわとりむね皮なし生",
  );
  // ［小麦粉］は分類ではなく食品そのものなので残る
  expect(coreMatchKey("こむぎ ［小麦粉］ 薄力粉 1等")).toBe(
    "こむぎ小麦粉薄力粉1等",
  );
  // カタカナはひらがなに畳む
  expect(coreMatchKey("トマトケチャップ")).toBe("とまとけちゃっぷ");
  // ＜群＞・（〜類）・半角括弧は落ちる
  expect(coreMatchKey("＜畜肉類＞ ぶた（大型種肉）")).toBe("ぶた大型種肉");
  expect(coreMatchKey("（魚介類） あさり 生")).toBe("あさり生");
});

test("foodCores: 括弧の中の別名でも引けるようにする", () => {
  expect(foodCores("鮭（しろざけ・生）")).toEqual(["鮭しろざけ生", "しろざけ生"]);
  // 1文字の別名は採らない
  expect(foodCores("ねぎ（葉）")).toEqual(["ねぎ葉"]);
});

test("queryVariants: 別名の書き換えが先、素のままの形も必ず残る", () => {
  const v = queryVariants("醤油");
  // 「醤調合油」は 油→調合油 の書き換えが重なった形。別名は候補を増やす
  // だけで減らさないので、こういう形が混ざっても結果は変わらない。
  expect(v.map((x) => x.text)).toEqual([
    "しょうゆ",
    "こいくちしょうゆ",
    "醤調合油",
    "醤油",
  ]);
  expect(v.filter((x) => x.alias).length).toBe(3);
  // レシピの「鶏もも肉」は、にわとり＋もも の形と、末尾の「肉」を外した形も試す
  expect(queryVariants("鶏もも肉").map((x) => x.text)).toContain("にわとりもも");
});

test("評価セット: 下処理・分類・別名をまたいで現行と同じ食品に当たる", () => {
  // 下処理の罰は1段ぶんより小さいので、生とゆでの差だけが出る
  expect(best("玉ねぎ")).toBe("たまねぎ りん茎 生");
  expect(best("たまねぎ")).toBe("たまねぎ りん茎 生");
  // 状態語だけが続く前方一致（しょうが → しょうが 根茎 皮なし 生）
  expect(best("生姜")).toBe("しょうが 根茎 皮なし 生");
  // 若どりが親より優先される
  expect(best("鶏もも肉")).toBe("にわとり ［若どり・主品目］ もも 皮つき 生");
  // 別名の書き換えが、素の文字が偶然入っている食品より強い
  expect(best("醤油")).toBe("こいくちしょうゆ");
  expect(best("塩")).toBe("食塩");
  expect(best("油")).toBe("調合油");
  // 1文字の「鮭」は別名（さけ・しろさけ・しろざけ）の書き換えで引くので、
  // 表の「しろさけ 生」に当たる（焼き・イクラではない）
  expect(best("鮭")).toBe("しろさけ 生");
  // 2文字以上のクエリでは、そのまま前方一致する食品が優先されるので、
  // 利用者が自分で登録した食品が表の形より先に来る
  expect(best("鶏むね肉")).toBe("鶏むね肉（皮なし）");
  // 菓子類（15群）は主食・調味料の名前では拾わない
  expect(best("バター")).toBe("発酵バター 有塩バター");
  expect(best("小麦粉")).toBe("こむぎ ［小麦粉］ 薄力粉 1等");
  // 部位の罰（だいこん 葉 より 根）
  expect(best("大根")).toBe("だいこん 根 皮つき 生");
});

test("1文字のクエリは完全一致だけ（水 は 水あめ に当たらない）", () => {
  expect(best("水")).toBe(null);
  expect(best("ごま油")).toBe("ごま油");
});

test("照合できない名前は undefined", () => {
  expect(best("クスクス")).toBe(null);
});

test("topFoodMatches: スコア順に最大 n 件（並べ替えは呼び出し側の関心）", () => {
  const top = topFoodMatches("鮭", MASTER, CORES, 3);
  expect(top.length).toBe(3);
  expect(top[0]?.name).toBe("しろさけ 生");
  expect(top.map((t) => t.name)).toContain("鮭（しろざけ・生）");
  // 当たらない名前では空
  expect(topFoodMatches("クスクス", MASTER, CORES, 5)).toEqual([]);
});

test("渡した行の型そのままで返る（器の行を知らない）", () => {
  const rows = MASTER.map((m) => ({ ...m, useCount: 0, mine: true as const }));
  const hit = bestFoodMatch("玉ねぎ", rows, CORES);
  expect(hit?.mine).toBe(true);
});
