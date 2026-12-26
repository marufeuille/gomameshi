// Food name ↔ food master matching （食品名 ↔ 食品マスタ の照合）.
//
// Ported from the matching core of PR #12 (packages/core/src/matching/
// foodMatch.ts), which moved it out of the original Space app unchanged.
// The normalization, aliases and scoring rules are kept as they were, so
// search quality only changes where the evaluation set says it should.
//
// It takes only the columns matching needs (MatchableFood) and hands back
// the caller's own row type. Ordering beyond the score is the caller's
// concern.

/** 照合に使う食品マスタの列。 */
export interface MatchableFood {
  id: number;
  name: string;
  tableNo: string | null;
}

/**
 * The match key for ingredient↔master matching: the food's identity with
 * all classification noise removed. Composition-table names look like
 * "にわとり ［若どり・主品目］ むね 皮なし 生" or "だいず ［豆腐・油揚げ類］
 * 木綿豆腐" — the ＜群＞・（〜類）tokens and the ［分類］brackets say which
 * shelf the food sits on, not what it is, and they broke naive substring
 * matching (an ingredient "鶏もも肉" never appears verbatim inside them).
 * What remains ("にわとりむね皮なし生", "だいず木綿豆腐") is what recipes
 * actually name.
 */
/** Fold katakana to hiragana (recipes and the table mix the two freely). */
export function foldKana(s: string): string {
  return s.replace(/[ァ-ヶ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0x60),
  );
}

/**
 * Bracket contents in table names are classification noise when they say
 * which shelf/grade the food sits on （［若どり・主品目］, ［豆腐・油揚げ
 * 類］, ［大型種肉］, ［水稲めし］) — but sometimes the bracket IS the
 * food （［ひき肉］, ［小麦粉］). Only the classification forms are
 * dropped; everything else stays as part of the name.
 */
function isClassificationBracket(content: string): boolean {
  return /品目|種肉|種・|水稲めし|陸稲めし/.test(content) || content.endsWith("類");
}

export function coreMatchKey(s: string): string {
  return foldKana(
    s
      .replace(/＜[^＞]*＞/g, "")
      .replace(/［([^］]*)］/g, (_m, c: string) =>
        isClassificationBracket(c) ? "" : c,
      )
      .replace(/\[([^\]]*)\]/g, (_m, c: string) =>
        isClassificationBracket(c) ? "" : c,
      )
      .replace(/（[^）]*類）/g, "")
      .replace(/\([^)]*\)/g, "")
      .toLowerCase(),
  )
    .replace(/[\s　・,、]+/g, "")
    .replace(/[（）()]/g, "");
}

/**
 * Preparation words that make a table entry a different food from the raw
 * ingredient a recipe names. When the ingredient doesn't mention them, a
 * candidate carrying them is probably a cooked/processed variant and is
 * penalized, so 玉ねぎ lands on たまねぎ（生）rather than たまねぎ（ゆで）.
 */
const PREP_MARKERS = [
  "ゆで",
  "焼き",
  "蒸し",
  "揚げ",
  "油いため",
  "素揚げ",
  "水煮",
  "缶詰",
  "塩蔵",
  "干し",
  "乾燥",
  "味付け",
  "加工品",
  "フライ",
  "ロースト",
  "燻製",
  "水さらし",
  "電子レンジ調理",
  "おろし",
  "粉",
  "ソース",
  "ジュース",
  "ペースト",
  "ジャム",
  "ピューレー",
  "漬",
  "ケチャップ",
  "スプレッド",
  "ケーキ",
  "ドレッシング",
  "ドライ",
  "塩ざけ",
  "いくら",
  "すじこ",
  "から揚げ",
];

/**
 * State/part words that may follow the head noun in a table name without
 * changing which food it is: たまねぎ りん茎 生, にわとり もも 皮つき 生.
 * A prefix match only counts as tier 1 when the remainder is built from
 * these; when another noun follows （しろさけ イクラ, トマトケチャップ,
 * バターケーキ) the candidate is a different product and drops to the
 * plain containment tier.
 */
const STATE_SUFFIXES = [
  "皮下脂肪なし",
  "淡色辛みそ",
  "脂身つき",
  "脂身なし",
  "赤色辛みそ",
  "皮つき",
  "皮なし",
  "甘みそ",
  "普通酒",
  "根茎",
  "りん茎",
  "塊茎",
  "結球葉",
  "まさば",
  "軟白",
  "果実",
  "全卵",
  "ゆで",
  "焼き",
  "蒸し",
  "生",
  "乾",
  "根",
  "葉",
  "茎",
  "皮",
];

function isStateRemainder(rest: string): boolean {
  // Strip one suffix at a time, always scanning from the top of the
  // list (longest first): "根茎皮なし生" must consume 根茎, then 皮なし,
  // then 生 — never let the shorter 皮 eat the head of 皮なし.
  let r = rest;
  while (r.length > 0) {
    const w = STATE_SUFFIXES.find((s) => r.startsWith(s));
    if (!w) return false;
    r = r.slice(w.length);
  }
  return true;
}

/**
 * Intermediate state and part words that may be sandwiched between the
 * head ingredient and preparation method in a table entry:
 * にわとり もも 皮つき から揚げ.
 */
const INTERMEDIATE_WORDS = [
  "皮下脂肪なし",
  "かたロース",
  "手羽さき",
  "手羽もと",
  "そともも",
  "淡色辛みそ",
  "赤色辛みそ",
  "脂身つき",
  "脂身なし",
  "皮つき",
  "皮なし",
  "骨付き",
  "骨なし",
  "甘みそ",
  "普通酒",
  "結球葉",
  "りん茎",
  "ささみ",
  "ロース",
  "根茎",
  "塊茎",
  "まさば",
  "全卵",
  "軟白",
  "果実",
  "手羽",
  "もも",
  "むね",
  "かた",
  "ばら",
  "ヒレ",
  "ゆで",
  "焼き",
  "蒸し",
  "生",
  "乾",
  "根",
  "葉",
  "茎",
  "皮",
];

function isIntermediateRemainder(rest: string): boolean {
  let r = rest;
  while (r.length > 0) {
    const w = INTERMEDIATE_WORDS.find((s) => r.startsWith(s));
    if (!w) return false;
    r = r.slice(w.length);
  }
  return true;
}

const COOKING_METHODS = [
  "から揚げ",
  "素揚げ",
  "油いため",
  "電子レンジ調理",
  "ロースト",
  "ソテー",
  "フライ",
  "天ぷら",
  "とんかつ",
  "焼き",
  "ゆで",
  "蒸し",
  "揚げ",
  "水煮",
];

function isSandwichedMatch(v: string, foodCore: string): boolean {
  for (const method of COOKING_METHODS) {
    if (v.length > method.length + 1 && v.endsWith(method)) {
      const head = v.slice(0, v.length - method.length);
      if (
        head.length >= 2 &&
        foodCore.length > v.length &&
        foodCore.startsWith(head) &&
        foodCore.endsWith(method)
      ) {
        const middle = foodCore.slice(head.length, foodCore.length - method.length);
        if (middle.length > 0 && isIntermediateRemainder(middle)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Part words that signal a secondary part of the plant/animal. Only a
 * soft penalty: 大根 should land on the root, not だいこん葉 — but when
 * every candidate carries the part （ねぎ 葉）, the penalty is uniform
 * and changes nothing.
 */
const PART_MARKERS = ["葉"];

/**
 * How recipes write ingredients vs how the composition table names them.
 * Each entry maps a common written form to the table's form; both the
 * original and the rewritten query are tried, so an alias can only add
 * matches, never remove them.
 */
const INGREDIENT_ALIASES: Array<[string, string]> = [
  ["玉ねぎ", "たまねぎ"],
  ["玉葱", "たまねぎ"],
  ["人参", "にんじん"],
  ["生姜", "しょうが"],
  ["大根", "だいこん"],
  ["白菜", "はくさい"],
  ["茄子", "なす"],
  ["胡瓜", "きゅうり"],
  ["牛蒡", "ごぼう"],
  ["蓮根", "れんこん"],
  ["筍", "たけのこ"],
  ["椎茸", "しいたけ"],
  ["鶏", "にわとり"],
  ["豚", "ぶた"],
  ["牛", "うし"],
  ["卵", "鶏卵"],
  ["醤油", "しょうゆ"],
  ["醤油", "こいくちしょうゆ"],
  ["味噌", "みそ"],
  ["味噌", "米みそ"],
  ["鮭", "さけ"],
  ["鮭", "しろさけ"],
  ["鮭", "しろざけ"],
  ["ねぎ", "根深ねぎ"],
  ["酒", "清酒"],
  ["小麦粉", "薄力粉"],
  ["砂糖", "上白糖"],
  ["塩", "食塩"],
  ["油", "調合油"],
  ["ごはん", "ご飯"],
  ["米", "こめ"],
  ["片栗粉", "じゃがいもでん粉"],
  // Added with resolve_foods （GitHub #19), from what people type when
  // they log a meal rather than write a recipe. Katakana is folded to
  // hiragana before aliases apply, so katakana sources are written folded.
  ["しょうゆ", "こいくちしょうゆ"],
  ["たまご", "鶏卵"],
  ["玉子", "鶏卵"],
  ["胸", "むね"],
  ["おいる", "油"],
  ["おーとみーる", "えんばくおーとみーる"],
  ["乾燥わかめ素干し", "わかめ乾燥わかめ素干し"],
  ["乾燥わかめ", "わかめ乾燥わかめ素干し"],
  ["米みそ", "米みそ淡色辛みそ"],
  // Common fish names for dish decomposition (katakana is folded beforehand).
  ["あじ", "まあじ"],
  ["さば", "まさば"],
  ["いわし", "まいわし"],
  // Common cooking styles for resolve_foods
  ["唐揚げ", "から揚げ"],
  ["空揚げ", "から揚げ"],
];

/**
 * How many variants one name may produce. Rewrites compound — each alias
 * whose source appears is applied to every variant found so far, so a
 * name holding n of them would otherwise yield 2^n: 筍鶏豚牛卵酒塩油米胸
 * is ten one-character sources and 1024 variants, and a 100-character
 * name （the request limit） reaches millions. Every variant is then
 * scored against every row of the master, 30 names to a resolve_foods
 * call, inside one Durable Object isolate. Real names stay far below the
 * cap: a single ingredient needing the most rewrites （鶏胸肉, which
 * chains 鶏 → にわとり and 胸 → むね） comes to eight.
 */
const MAX_QUERY_VARIANTS = 16;

/**
 * Query variants for matching: alias rewrites first, then the raw query.
 * A deliberate rewrite （醤油 → しょうゆ, 塩 → 食塩） should outrank the
 * raw form, whose characters can coincidentally appear inside an
 * unrelated food （醤油 inside 魚醤油）. The raw form still gets its
 * chance — an alias can only add matches, never remove them. Each
 * variant is flagged: a hit through an alias rewrite earns a bonus in
 * scoring, because the rewrite states what the recipe actually means.
 *
 * At most MAX_QUERY_VARIANTS are returned. Once the cap is reached the
 * remaining aliases are dropped, keeping the raw form: variants only
 * approximate recipe spelling against table spelling, so a name that
 * wants more rewrites than this loses little by not getting them.
 */
export function queryVariants(
  rawName: string,
): Array<{ text: string; alias: boolean }> {
  const base = coreMatchKey(rawName);
  const pool = new Set<string>();
  if (base) pool.add(base);
  outer: for (const [from, to] of INGREDIENT_ALIASES) {
    for (const v of [...pool]) {
      if (v.includes(from)) pool.add(v.replaceAll(from, to));
      if (pool.size >= MAX_QUERY_VARIANTS) break outer;
    }
  }
  const rewritten = [...pool].filter((v) => v !== base);
  const ordered: Array<{ text: string; alias: boolean }> = [
    ...rewritten.map((text) => ({ text, alias: true })),
    ...(base ? [{ text: base, alias: false }] : []),
  ];
  // Recipe style "鶏もも肉" / "鶏むね肉（皮なし・焼き）" / "豚肉 もも" vs
  // table style "にわとり もも": packaging 肉 is not identity.
  for (const v of [...ordered]) {
    const stripped = v.text.replace(MEAT_PACKAGING_RE, "$1");
    if (stripped !== v.text && stripped.length >= 2) {
      ordered.push({ text: stripped, alias: v.alias });
    } else if (v.text.length > 2 && v.text.endsWith("肉")) {
      ordered.push({ text: v.text.slice(0, -1), alias: v.alias });
    }
  }
  const seen = new Set<string>();
  // The raw form sits at the end of `ordered` before the 肉 entries, so
  // the cap never cuts it: `pool` holds at most MAX_QUERY_VARIANTS.
  return ordered
    .filter((v) => {
      if (seen.has(v.text)) return false;
      seen.add(v.text);
      return true;
    })
    .slice(0, MAX_QUERY_VARIANTS);
}

const MEAT_PACKAGING_RE =
  /(にわとり|ぶた|うし|鶏|豚|牛|とり|もも|むね|胸|ばら|ろーす|ひれ|かた|ささみ)肉/g;

/**
 * Pure state, cooking, or shelf qualifiers that sometimes appear in
 * brackets （うどん（ゆで）, 鶏むね肉（皮なし）, （その他）黒蜜).
 * They must not become standalone match cores or queries like
 * "鶏むね肉 ゆで" would hit うどん（ゆで）.
 */
const BRACKET_QUALIFIER_WORDS = [
  "皮下脂肪なし",
  "電子れんじ調理",
  "油いため",
  "水さらし",
  "脂身つき",
  "脂身なし",
  "皮つき",
  "皮なし",
  "素揚げ",
  "その他",
  "ゆで",
  "焼き",
  "蒸し",
  "揚げ",
  "水煮",
  "缶詰",
  "塩蔵",
  "干し",
  "乾燥",
  "冷凍",
  "生",
  "乾",
];

function isBracketQualifierOnly(alt: string): boolean {
  let r = alt;
  while (r.length > 0) {
    const w = BRACKET_QUALIFIER_WORDS.find((s) => r.startsWith(s));
    if (!w) return false;
    r = r.slice(w.length);
  }
  return true;
}

const PREP_SEARCH_TOKENS = new Set([
  "ゆで",
  "焼き",
  "蒸し",
  "揚げ",
  "油いため",
  "素揚げ",
  "水煮",
  "缶詰",
  "塩蔵",
  "干し",
  "乾燥",
  "冷凍",
  "電子れんじ調理",
  "水さらし",
  "生",
  "乾",
]);

/** Split a free-text food query into non-empty tokens. */
export function splitQueryTokens(rawQuery: string): string[] {
  return rawQuery
    .split(/[\s　・,、（）()]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

/**
 * Drop pure cooking/state tokens from a multi-token search query so callers
 * like `search_foods` can fall back to the base ingredient when the asked-for
 * preparation is absent from the catalog (e.g. "鶏むね肉 ゆで" -> "鶏むね肉").
 */
export function stripPrepTokens(
  rawQuery: string,
): { reducedQuery: string; droppedPrepTokens: string[] } | null {
  const tokens = splitQueryTokens(rawQuery);
  if (tokens.length < 2) return null;
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const t of tokens) {
    const key = coreMatchKey(t);
    if (PREP_SEARCH_TOKENS.has(key)) {
      dropped.push(key);
    } else {
      kept.push(t);
    }
  }
  if (dropped.length === 0 || kept.length === 0) return null;
  const reducedQuery = kept.join(" ");
  if (coreMatchKey(reducedQuery).length < 2) return null;
  return { reducedQuery, droppedPrepTokens: dropped };
}

/**
 * All match cores for a food name: the full core plus each bracketed
 * alias spelled out in the name — 鮭（しろざけ・生）must be findable as
 * しろざけ, not only as 鮭しろざけ生.
 */
export function foodCores(name: string): string[] {
  const cores = [coreMatchKey(name)];
  for (const m of name.matchAll(/[（(]([^）)]+)[）)]/g)) {
    const alt = coreMatchKey(m[1] ?? "");
    if (alt.length >= 2 && !isBracketQualifierOnly(alt) && !cores.includes(alt)) {
      cores.push(alt);
    }
  }
  return cores;
}

/**
 * Score one master food against an ingredient's query variants; lower is
 * better, null is no match. Tiers: exact core equality; a prefix hit
 * whose remainder is only state words （しょうが → しょうが 根茎 皮なし
 * 生, but not しろさけ イクラ）; plain containment either way. A
 * cooked/processed variant the recipe didn't ask for （ゆで・缶詰・粉・
 * ソース…) costs half a tier, so 玉ねぎ lands on たまねぎ（生）rather
 * than たまねぎ（ゆで）without ever outweighing a tier difference.
 * Alias hits earn a small bonus — an exact alias hit （油 → 調合油）
 * must beat a loose substring hit on the raw query （ごま油）.
 * One-character queries match only on exact equality: 水 must not land
 * on 水あめ. When cores tie exactly （にわとり もも 皮つき 生 exists for
 * both 若どり and 親）, the everyday 若どり wins over the specialty 親.
 */
/** A score plus what produced it: the tier, and whether the food was
 * penalized as something the query did not ask for (a cooked or processed
 * variant, or a sweet for a staple name). */
export interface MatchDetail {
  score: number;
  tier: 0 | 1 | 2 | 3;
  penalized: boolean;
}

/** Per-query values scoring needs, computed once per name instead of once
 * per food and core (the results are the same). */
interface PreparedQuery {
  variants: Array<{ text: string; alias: boolean }>;
  tokenVariants: string[][];
  rawQuery: string;
  rawFolded: string;
  rawCore: string;
}

const PREP_MARKERS_FOLDED = PREP_MARKERS.map(foldKana);
const PART_MARKERS_FOLDED = PART_MARKERS.map(foldKana);

function prepareQuery(rawQuery: string): PreparedQuery {
  const tokens = splitQueryTokens(rawQuery);
  let tokenVariants: string[][] = [];
  if (tokens.length >= 2 && tokens.length <= 6) {
    const mapped = tokens.map((t) => queryVariants(t).map((v) => v.text));
    if (
      mapped.every((tvs) => tvs.length > 0) &&
      mapped.some((tvs) => tvs.some((tv) => tv.length >= 2))
    ) {
      tokenVariants = mapped;
    }
  }
  return {
    variants: queryVariants(rawQuery),
    tokenVariants,
    rawQuery,
    rawFolded: foldKana(rawQuery),
    rawCore: coreMatchKey(rawQuery),
  };
}

function scoreForCore(
  q: PreparedQuery,
  foodName: string,
  foodCore: string,
  tableNo: string | null,
  isPrimaryCore: boolean,
): MatchDetail | null {
  const { variants, rawQuery } = q;
  let best: MatchDetail | null = null;
  for (const { text: v, alias } of variants) {
    if (!v || !foodCore) continue;
    let tier: 0 | 1 | 2 | 3 | null = null;
    if (foodCore === v) tier = 0;
    else if (
      v.length >= 2 &&
      foodCore.startsWith(v) &&
      isStateRemainder(foodCore.slice(v.length))
    )
      tier = 1;
    else if (v.length >= 2 && foodCore.includes(v)) tier = 2;
    else if (v.length >= 4 && isSandwichedMatch(v, foodCore)) tier = 2;
    else if (v.length >= 2 && v.includes(foodCore) && foodCore.length >= 2)
      tier = 3;
    if (tier == null) continue;
    // The prep penalty separates raw from cooked forms of the same food
    // （たまねぎ 生 vs ゆで — both tier 1), so it must stay smaller than
    // a whole tier: a tier-1 hit with a prep word （うどん ゆで, the
    // canonical form) still beats a tier-2 hit without one.
    const prepPenalty = PREP_MARKERS_FOLDED.some(
      (fm) =>
        foodCore.includes(fm) &&
        !q.rawFolded.includes(fm) &&
        !v.includes(fm),
    )
      ? 500
      : 0;
    const partPenalty = PART_MARKERS_FOLDED.some(
      (fm) => foodCore.includes(fm) && !q.rawFolded.includes(fm),
    )
      ? 50
      : 0;
    // Sweets （菓子類， group 15) are almost never what a recipe means by
    // a staple name: バター must not land on バタースコッチ and 小麦粉
    // must not land on 小麦粉あられ. A query that itself names a sweet
    // is exempt.
    const sweetsPenalty =
      tableNo != null &&
      tableNo.startsWith("15") &&
      !/ケーキ|クッキー|チョコ|あめ|飴|菓子|せんべい|あられ|ビスケット|プリン|ゼリー|アイス/.test(
        rawQuery,
      )
        ? 1500
        : 0;
    const specialtyPenalty = foodName.includes("［親") ? 50 : 0;
    // A hit through an alias rewrite （塩 → 食塩） states the recipe's
    // intent; a raw-form hit can be a coincidence inside a longer name
    // （砂糖 inside 黒砂糖, さけ inside しろさけ めふん's rivals). The
    // bonus is small — it only breaks near-ties.
    const aliasBonus = alias ? -30 : 0;
    // A food whose name literally starts with the ingredient as written
    // is the canonical entry for it （鮭（しろざけ・生）for 鮭, the user's
    // own 鶏むね肉（皮なし）for 鶏むね肉）. When that form carries no
    // preparation word the bonus is large — it must outrank a cooked
    // table form （しろさけ 焼き）; when it does carry one （うどん ゆで)
    // the bonus stays small, and products like トマトケチャップ (which
    // carry a marker) never earn the large form.
    const rawCore = q.rawCore;
    let rawPrefixBonus = 0;
    if (
      isPrimaryCore &&
      rawCore.length >= 2 &&
      foodCore.startsWith(rawCore)
    ) {
      rawPrefixBonus = prepPenalty > 0 ? -50 : -600;
    }
    const score =
      tier * 1000 +
      prepPenalty +
      partPenalty +
      sweetsPenalty +
      specialtyPenalty +
      aliasBonus +
      rawPrefixBonus +
      foodCore.length;
    if (best == null || score < best.score) {
      best = { score, tier, penalized: prepPenalty > 0 || sweetsPenalty > 0 };
    }
  }
  if (
    best == null &&
    isPrimaryCore &&
    q.tokenVariants.length >= 2 &&
    q.tokenVariants.every((tvs) => tvs.some((tv) => foodCore.includes(tv)))
  ) {
    const prepPenalty = PREP_MARKERS_FOLDED.some(
      (fm) => foodCore.includes(fm) && !q.rawFolded.includes(fm),
    )
      ? 500
      : 0;
    const partPenalty = PART_MARKERS_FOLDED.some(
      (fm) => foodCore.includes(fm) && !q.rawFolded.includes(fm),
    )
      ? 50
      : 0;
    const sweetsPenalty =
      tableNo != null &&
      tableNo.startsWith("15") &&
      !/ケーキ|クッキー|チョコ|あめ|飴|菓子|せんべい|あられ|ビスケット|プリン|ゼリー|アイス/.test(
        rawQuery,
      )
        ? 1500
        : 0;
    const specialtyPenalty = foodName.includes("［親") ? 50 : 0;
    const score =
      3 * 1000 +
      prepPenalty +
      partPenalty +
      sweetsPenalty +
      specialtyPenalty +
      foodCore.length;
    best = { score, tier: 3, penalized: prepPenalty > 0 || sweetsPenalty > 0 };
  }
  return best;
}

/** Best score across all of a food's cores (full name + bracket aliases).
 * Bracket aliases cost a little: （しろざけ・生）must make 鮭 findable,
 * but （砂糖入り）on きな粉 must not outrank the real 砂糖. */
function matchScore(
  q: PreparedQuery,
  foodName: string,
  cores: string[],
  tableNo: string | null,
): MatchDetail | null {
  let best: MatchDetail | null = null;
  for (let i = 0; i < cores.length; i++) {
    const core = cores[i];
    if (core == null) continue;
    const s = scoreForCore(q, foodName, core, tableNo, i === 0);
    if (s == null) continue;
    const total = s.score + (i === 0 ? 0 : 100);
    if (best == null || total < best.score) best = { ...s, score: total };
  }
  return best;
}

/** Every food that matches `name`, best (lowest score) first. `cores` is
 * foodCores per food, aligned with `foods`. Ties keep the input order. */
export function scoreFoodMatches<F extends MatchableFood>(
  name: string,
  foods: readonly F[],
  cores: readonly string[][],
): Array<{ food: F; strength: MatchStrength } & MatchDetail> {
  const q = prepareQuery(name);
  const scored: Array<{ food: F; strength: MatchStrength } & MatchDetail> = [];
  for (let i = 0; i < foods.length; i++) {
    const food = foods[i];
    const foodCoreList = cores[i];
    if (!food || foodCoreList == null) continue;
    const d = matchScore(q, food.name, foodCoreList, food.tableNo);
    if (d != null) scored.push({ food, ...d, strength: strengthOf(q, food.name, d) });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored;
}

/** The single best master food for a free-text ingredient name, or
 * undefined when nothing scores. */
export function bestFoodMatch<F extends MatchableFood>(
  name: string,
  foods: readonly F[],
  cores: readonly string[][],
): F | undefined {
  return scoreFoodMatches(name, foods, cores)[0]?.food;
}

/** The best-scoring master foods for a free-text name, best first (at
 * most `n`). */
export function topFoodMatches<F extends MatchableFood>(
  name: string,
  foods: readonly F[],
  cores: readonly string[][],
  n: number,
): F[] {
  return scoreFoodMatches(name, foods, cores)
    .slice(0, n)
    .map((s) => s.food);
}

/**
 * How firmly a candidate matches, for deciding whether to record without
 * asking first:
 * - exact: the name is the food（「牛乳」→ 牛乳, 「ご飯」→ ご飯（精白米）:
 *   a qualifier in brackets is the food's usual form, not another food）
 * - close: the food is the name plus state words only（「玉ねぎ」→ たまねぎ
 *   りん茎 生）, with no cooked or processed form the name did not ask for
 * - weak: anything looser — a containment hit, a cooked or processed
 *   variant, or a sweet standing in for a staple
 */
export type MatchStrength = "exact" | "close" | "weak";

/** The food's name without bracketed qualifiers, as a match core. */
function headCore(name: string): string {
  return coreMatchKey(name.replace(/[（(][^）)]*[）)]/g, ""));
}

function strengthOf(
  q: PreparedQuery,
  foodName: string,
  d: MatchDetail,
): MatchStrength {
  const head = headCore(foodName);
  const texts = q.variants.map((v) => v.text);
  if (d.tier === 0 || (head.length > 0 && texts.includes(head))) return "exact";
  if (d.penalized) return "weak";
  if (d.tier === 1) return "close";
  const stateOnly = texts.some(
    (v) =>
      v.length >= 2 &&
      head.length > v.length &&
      head.startsWith(v) &&
      isStateRemainder(head.slice(v.length)),
  );
  return stateOnly ? "close" : "weak";
}
