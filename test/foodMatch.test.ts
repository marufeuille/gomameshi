// Food matching rules (server/src/foodMatch.ts). The small master and its
// expectations come from PR #12, where the rules were checked unchanged
// against the original app. The catalog checks below pin what the shared
// composition table returns for names people type when they log a meal.
import { describe, expect, it } from "vitest";
import { FoodCatalog } from "../server/src/catalog";
import {
  bestFoodMatch,
  coreMatchKey,
  foodCores,
  queryVariants,
  scoreFoodMatches,
  stripPrepTokens,
  topFoodMatches,
  type MatchableFood,
} from "../server/src/foodMatch";

function f(id: number, name: string, tableNo: string | null = null): MatchableFood {
  return { id, name, tableNo };
}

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
  // Foods a user registered (no table number).
  f(21, "鮭（しろざけ・生）"),
  f(22, "鶏むね肉（皮なし）"),
  f(23, "にわとり ［若どり・主品目］ むね 皮つき 生", "11219"),
];
const CORES = MASTER.map((m) => foodCores(m.name));

function best(name: string): string | null {
  return bestFoodMatch(name, MASTER, CORES)?.name ?? null;
}

describe("normalization", () => {
  it("drops only the table's classification noise", () => {
    expect(coreMatchKey("にわとり ［若どり・主品目］ むね 皮なし 生")).toBe("にわとりむね皮なし生");
    expect(coreMatchKey("こむぎ ［小麦粉］ 薄力粉 1等")).toBe("こむぎ小麦粉薄力粉1等");
    expect(coreMatchKey("トマトケチャップ")).toBe("とまとけちゃっぷ");
    expect(coreMatchKey("＜畜肉類＞ ぶた（大型種肉）")).toBe("ぶた大型種肉");
    expect(coreMatchKey("（魚介類） あさり 生")).toBe("あさり生");
  });

  it("makes bracketed aliases findable and drops qualifier-only brackets", () => {
    expect(foodCores("鮭（しろざけ・生）")).toEqual(["鮭しろざけ生", "しろざけ生"]);
    expect(foodCores("さば（まさば・生）")).toEqual(["さばまさば生", "まさば生"]);
    expect(foodCores("ねぎ（葉）")).toEqual(["ねぎ葉"]);
    expect(foodCores("うどん（ゆで）")).toEqual(["うどんゆで"]);
    expect(foodCores("りんご（皮つき）")).toEqual(["りんご皮つき"]);
    expect(foodCores("鶏むね肉（皮なし）")).toEqual(["鶏むね肉皮なし"]);
    expect(foodCores("（その他） 黒蜜")).toEqual(["その他黒蜜"]);
  });

  it("tries alias rewrites first and always keeps the raw form", () => {
    const v = queryVariants("醤油");
    expect(v[0]).toEqual({ text: "しょうゆ", alias: true });
    expect(v.at(-1)).toEqual({ text: "醤油", alias: false });
    expect(v.map((x) => x.text)).toContain("こいくちしょうゆ");
    expect(queryVariants("鶏もも肉").map((x) => x.text)).toContain("にわとりもも");
  });

  it("chains rewrites a real name needs", () => {
    // 鶏 → にわとり and 胸 → むね both have to fire to reach the table's
    // にわとり ... むね, so the cap must sit above a name like this.
    expect(queryVariants("鶏胸肉").map((x) => x.text)).toContain("にわとりむね");
    expect(queryVariants("鶏胸肉").length).toBe(8);
  });

  it("caps the variants one name can produce", () => {
    // Alias rewrites compound: ten one-character sources would be 2^10
    // variants, each scored against every master food (GOMA-241).
    const attack = queryVariants("筍鶏豚牛卵酒塩油米胸");
    expect(attack.length).toBe(16);
    // The cap drops later aliases, never the raw form.
    expect(attack.at(-1)).toEqual({ text: "筍鶏豚牛卵酒塩油米胸", alias: false });

    // Same at the 100-character limit resolve_foods allows per name.
    const long = queryVariants("筍鶏豚牛卵酒塩油米胸".repeat(10));
    expect(long.length).toBe(16);
    expect(long.at(-1)).toEqual({
      text: "筍鶏豚牛卵酒塩油米胸".repeat(10),
      alias: false,
    });
  });
});

describe("evaluation set (PR #12)", () => {
  it("lands on the same foods as the original app", () => {
    expect(best("玉ねぎ")).toBe("たまねぎ りん茎 生");
    expect(best("たまねぎ")).toBe("たまねぎ りん茎 生");
    expect(best("生姜")).toBe("しょうが 根茎 皮なし 生");
    expect(best("鶏もも肉")).toBe("にわとり ［若どり・主品目］ もも 皮つき 生");
    expect(best("醤油")).toBe("こいくちしょうゆ");
    expect(best("塩")).toBe("食塩");
    expect(best("油")).toBe("調合油");
    expect(best("鮭")).toBe("しろさけ 生");
    expect(best("鶏むね肉")).toBe("鶏むね肉（皮なし）");
    expect(best("バター")).toBe("発酵バター 有塩バター");
    expect(best("小麦粉")).toBe("こむぎ ［小麦粉］ 薄力粉 1等");
    expect(best("大根")).toBe("だいこん 根 皮つき 生");
  });

  it("matches one-character names only exactly", () => {
    expect(best("水")).toBe(null);
    expect(best("ごま油")).toBe("ごま油");
    expect(best("クスクス")).toBe(null);
  });

  it("returns the best n, best first, in the caller's row type", () => {
    const top = topFoodMatches("鮭", MASTER, CORES, 3);
    expect(top.length).toBe(3);
    expect(top[0]?.name).toBe("しろさけ 生");
    expect(top.map((t) => t.name)).toContain("鮭（しろざけ・生）");
    const rows = MASTER.map((m) => ({ ...m, mine: true as const }));
    expect(bestFoodMatch("玉ねぎ", rows, CORES)?.mine).toBe(true);
  });
});

describe("the shared composition table", () => {
  const rows = FoodCatalog.list().slice();
  const cores = rows.map((r) => foodCores(r.name));
  const top = (name: string) => {
    const m = scoreFoodMatches(name, rows, cores)[0];
    return m ? { name: m.food.name, strength: m.strength } : null;
  };

  it("absorbs spelling variants of everyday foods", () => {
    expect(top("玉ねぎ")).toEqual({ name: "たまねぎ りん茎 生", strength: "close" });
    expect(top("タマネギ")).toEqual({ name: "たまねぎ りん茎 生", strength: "close" });
    expect(top("醤油")).toEqual({ name: "こいくちしょうゆ", strength: "exact" });
    expect(top("しょうゆ")).toEqual({ name: "こいくちしょうゆ", strength: "exact" });
    expect(top("卵")).toEqual({ name: "鶏卵（全卵）", strength: "exact" });
    expect(top("たまご")).toEqual({ name: "鶏卵（全卵）", strength: "exact" });
    expect(top("オリーブオイル")).toEqual({ name: "オリーブ油", strength: "exact" });
    expect(top("鶏胸肉")?.name).toBe("鶏むね肉（皮なし）");
    expect(top("サバ")).toEqual({ name: "さば（まさば・生）", strength: "exact" });
    expect(top("あじ")).toEqual({ name: "まあじ 皮つき 生", strength: "close" });
    expect(top("アジ")).toEqual({ name: "まあじ 皮つき 生", strength: "close" });
    expect(top("いわし")).toEqual({ name: "まいわし 生", strength: "close" });
    expect(top("イワシ")).toEqual({ name: "まいわし 生", strength: "close" });
    expect(top("さば焼き")).toEqual({ name: "まさば 焼き", strength: "exact" });
    expect(top("オートミール")).toEqual({ name: "えんばく オートミール", strength: "exact" });
    expect(top("おーとみーる")).toEqual({ name: "えんばく オートミール", strength: "exact" });
    expect(top("えんばく オートミール")).toEqual({ name: "えんばく オートミール", strength: "exact" });
    expect(top("乾燥わかめ")).toEqual({ name: "わかめ 乾燥わかめ 素干し", strength: "exact" });
    expect(top("乾燥わかめ 素干し")).toEqual({ name: "わかめ 乾燥わかめ 素干し", strength: "exact" });
    expect(top("乾燥わかめ 水戻し")).toEqual({ name: "わかめ 乾燥わかめ 素干し 水戻し", strength: "exact" });
    expect(top("米みそ")).toEqual({ name: "米みそ 淡色辛みそ", strength: "exact" });
    expect(top("味噌")).toEqual({ name: "米みそ 淡色辛みそ", strength: "exact" });
    expect(top("米みそ 甘みそ")).toEqual({ name: "米みそ 甘みそ", strength: "exact" });
    expect(top("米みそ 赤色辛みそ")).toEqual({ name: "米みそ 赤色辛みそ", strength: "exact" });
    expect(top("米みそ だし入りみそ")).toEqual({ name: "米みそ だし入りみそ", strength: "exact" });
  });

  it("treats a staple's bracketed qualifier as the food itself", () => {
    expect(top("ご飯")).toEqual({ name: "ご飯（精白米）", strength: "exact" });
    expect(top("ごはん")).toEqual({ name: "ご飯（精白米）", strength: "exact" });
    expect(top("納豆")).toEqual({ name: "納豆（糸引き）", strength: "exact" });
    expect(top("牛乳")).toEqual({ name: "牛乳", strength: "exact" });
  });

  it("calls a looser hit weak, so the AI asks first", () => {
    expect(top("トマト")?.strength).toBe("weak");
    expect(top("豆腐")?.strength).toBe("weak");
    expect(top("そば")?.strength).toBe("weak");
    expect(top("オートミールクッキー")?.strength).toBe("weak");
    expect(top("乾燥わかめ 板わかめ")).toEqual({ name: "わかめ 乾燥わかめ 板わかめ", strength: "weak" });
    expect(top("わかめ")?.strength).toBe("weak");
    expect(top("味噌汁")?.strength).toBe("weak");
    expect(top("水")).toBe(null);
  });

  it("resolves karaage variants and intermediate state/part words as weak candidates", () => {
    const scoredKaraage = (name: string) => scoreFoodMatches(name, rows, cores);

    // 鶏から揚げ: 11289 (もも 皮つき から揚げ) is suggested as weak
    const toriKaraage = scoredKaraage("鶏から揚げ");
    expect(toriKaraage.some((m) => m.food.tableNo === "11289" && m.strength === "weak")).toBe(true);

    // 鶏もも唐揚げ: 11289 is suggested as weak and ranks above 18054
    const toriMomoKaraage = scoredKaraage("鶏もも唐揚げ");
    expect(toriMomoKaraage.some((m) => m.food.tableNo === "11289" && m.strength === "weak")).toBe(true);
    const idx11289 = toriMomoKaraage.findIndex((m) => m.food.tableNo === "11289");
    const idx18054 = toriMomoKaraage.findIndex((m) => m.food.tableNo === "18054");
    expect(idx11289).toBeGreaterThanOrEqual(0);
    expect(idx18054 === -1 || idx11289 < idx18054).toBe(true);

    // 鶏ももから揚げ: 11289 is suggested as weak
    const toriMomoHiragana = scoredKaraage("鶏ももから揚げ");
    expect(toriMomoHiragana.some((m) => m.food.tableNo === "11289" && m.strength === "weak")).toBe(true);

    // から揚げ: weak and contains 10392, 11289, 11290, 18054, 01147
    const plainKaraage = scoredKaraage("から揚げ");
    const plainTableNos = plainKaraage.map((m) => m.food.tableNo);
    expect(plainTableNos).toEqual(expect.arrayContaining(["10392", "11289", "11290", "18054", "01147"]));
    expect(plainKaraage.every((m) => m.strength === "weak")).toBe(true);

    // とりから揚げ: 18054 is suggested as weak
    const toriOnly = scoredKaraage("とりから揚げ");
    expect(toriOnly.map((m) => m.food.tableNo)).toEqual(["18054"]);
    expect(toriOnly[0]?.strength).toBe("weak");
  });

  it("handles mid-string meat suffixes, multi-token queries, and missing prep words", () => {
    expect(top("鶏むね肉（皮なし・焼き）")).toEqual({
      name: "にわとり ［若どり・主品目］ むね 皮なし 焼き",
      strength: "exact",
    });
    expect(top("鶏もも肉 皮つき 焼き")).toEqual({
      name: "にわとり ［若どり・主品目］ もも 皮つき 焼き",
      strength: "exact",
    });
    expect(scoreFoodMatches("鶏むね肉 ゆで", rows, cores)).toEqual([]);

    const porkMomo = scoreFoodMatches("豚肉 もも", rows, cores)[0]?.food.name ?? "";
    expect(porkMomo).toContain("ぶた");
    expect(porkMomo).toContain("もも");

    const porkMomoRaw = scoreFoodMatches("豚もも肉 生", rows, cores)[0]?.food.name ?? "";
    expect(porkMomoRaw).toContain("ぶた");
    expect(porkMomoRaw).toContain("もも");
    expect(porkMomoRaw).toContain("生");

    expect(scoreFoodMatches("たまねぎ 生", rows, cores)[0]?.food.name).toBe("たまねぎ りん茎 生");

    const toriBoiled = scoreFoodMatches("鶏 ゆで", rows, cores);
    expect(toriBoiled.some((m) => m.food.name.includes("にわとり") && m.food.name.includes("ゆで"))).toBe(true);
    expect(toriBoiled.some((m) => m.food.name === "うどん（ゆで）")).toBe(false);

    expect(stripPrepTokens("鶏むね肉 ゆで")).toEqual({
      reducedQuery: "鶏むね肉",
      droppedPrepTokens: ["ゆで"],
    });
    expect(stripPrepTokens("鶏むね肉（皮なし・ゆで）")).toEqual({
      reducedQuery: "鶏むね肉 皮なし",
      droppedPrepTokens: ["ゆで"],
    });
    expect(stripPrepTokens("鶏むね肉")).toBe(null);
    expect(stripPrepTokens("ゆで")).toBe(null);
  });
});
