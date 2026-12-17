// Rebuilds server/src/foodTableData.ts from the official MEXT Excel data.
//
//   bun scripts/gen-food-table.ts <本表.xlsx> <脂肪酸成分表 第1表.xlsx>
//
// Inputs (日本食品標準成分表（八訂）増補2023年, https://www.mext.go.jp/a_menu/syokuhinseibun/mext_00001.html):
// - 本表: 第2章データ (the full table, incl. its errata)
// - 脂肪酸成分表編: 第1表 可食部100g当たりの脂肪酸成分表
//
// Columns are found by their INFOODS tag names (the 成分識別子 row of the
// MEXT files), so a reordered sheet still maps correctly. The run fails
// when a tag is missing instead of writing a partial table.
//
// Names, energy, PFC and salt of foods already in the table are kept as
// they are (the names were shaped for display, and the foods' ids and
// matching depend on them); the micronutrients and the estimate marks are
// rebuilt from the Excel. Cell values become:
// - a number                    → that number
// - "(number)" （括弧つき推定値） → that number, marked as an estimate
// - "Tr", "(Tr)", "(0)"          → 0
// - "-" （未測定） or anything else → null (unknown)
// Salt keeps its existing value; only its estimate mark is read here.

import { inflateRawSync } from "node:zlib";
import { readFileSync, writeFileSync } from "node:fs";
import {
  FOOD_TABLE,
  FOOD_TABLE_SOURCE_NAME,
  FOOD_TABLE_SOURCE_URL,
  type FoodTableRow,
} from "../server/src/foodTableData";
import { MICRO_DEFS } from "../server/src/nutrients";

// ------------------------------------------------------------ xlsx reading

/** The entries of a zip archive, by name (stored or deflated only). */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error("not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const lNameLen = buf.readUInt16LE(local + 26);
    const lExtraLen = buf.readUInt16LE(local + 28);
    const data = buf.subarray(local + 30 + lNameLen + lExtraLen, local + 30 + lNameLen + lExtraLen + compSize);
    if (method === 0) out.set(name, Buffer.from(data));
    else if (method === 8) out.set(name, inflateRawSync(data));
    else throw new Error(`unsupported zip method ${method} for ${name}`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function sharedStrings(files: Map<string, Buffer>): string[] {
  const xml = files.get("xl/sharedStrings.xml")?.toString("utf8");
  if (!xml) return [];
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    unescapeXml([...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")),
  );
}

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)![0];
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Every sheet of a workbook as rows of cell texts. */
function readWorkbook(path: string): string[][][] {
  const files = unzip(readFileSync(path));
  const strings = sharedStrings(files);
  const sheets = [...files.keys()]
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)![1]) - Number(/(\d+)\.xml$/.exec(b)![1]));
  return sheets.map((name) => {
    const xml = files.get(name)!.toString("utf8");
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const row: string[] = [];
      for (const c of r[1]!.matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1]!;
        const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1];
        if (!ref) continue;
        const type = /t="([^"]+)"/.exec(attrs)?.[1];
        const body = c[2] ?? "";
        let value = "";
        if (type === "inlineStr") {
          value = unescapeXml([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(""));
        } else {
          const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
          if (v != null) value = type === "s" ? (strings[Number(v)] ?? "") : unescapeXml(v);
        }
        row[colIndex(ref)] = value.trim();
      }
      rows.push(row);
    }
    return rows;
  });
}

// ------------------------------------------------------------ table parsing

interface Cell {
  value: number | null;
  estimated: boolean;
}

/** One cell under the rules in the header comment. */
export function parseCell(raw: string | undefined): Cell {
  const s = (raw ?? "").replace(/\s/g, "");
  if (s === "Tr" || s === "(Tr)" || s === "(0)") return { value: 0, estimated: false };
  const paren = /^\((-?\d+(?:\.\d+)?)\)$/.exec(s);
  if (paren) return { value: Number(paren[1]), estimated: true };
  if (/^-?\d+(?:\.\d+)?(?:[eE]-?\d+)?$/.test(s)) return { value: Number(s), estimated: false };
  return { value: null, estimated: false };
}

/** Rows keyed by 食品番号, with a column lookup by INFOODS tag. */
function indexTable(path: string, label: string) {
  const out = new Map<string, string[]>();
  let tags: Map<string, number> | null = null;
  for (const rows of readWorkbook(path)) {
    let sheetTags: Map<string, number> | null = null;
    let noCol = -1;
    for (const row of rows) {
      // The tag row （成分識別子 / Tagnames） names each column by its INFOODS tag.
      if (!sheetTags && row.some((c) => c === "ENERC_KCAL" || c === "FASAT")) {
        sheetTags = new Map(row.map((c, i) => [c ?? "", i] as [string, number]).filter(([c]) => c));
        continue;
      }
      if (!sheetTags) continue;
      if (noCol < 0) noCol = row.findIndex((c) => /^\d{5}$/.test(c ?? ""));
      const no = noCol >= 0 ? row[noCol] : undefined;
      if (no && /^\d{5}$/.test(no)) out.set(no, row);
    }
    // The first sheet (表全体) holds every food; the per-group sheets that
    // follow repeat them.
    if (sheetTags) {
      tags = sheetTags;
      break;
    }
  }
  if (!tags) throw new Error(`${label}: no Tagnames header row found`);
  const column = (...candidates: string[]): number => {
    for (const t of candidates) {
      const i = tags!.get(t);
      if (i != null) return i;
    }
    throw new Error(`${label}: none of the tags ${candidates.join(" / ")} found (have: ${[...tags!.keys()].join(" ")})`);
  };
  return { rows: out, column };
}

// INFOODS tags of each micronutrient, first match wins.
const MAIN_TAGS: Record<string, string[]> = {
  fiberG: ["FIB-", "FIBTG", "FIB"],
  potassiumMg: ["K"],
  calciumMg: ["CA"],
  magnesiumMg: ["MG"],
  ironMg: ["FE"],
  vitaminDMcg: ["VITD"],
  vitaminB1Mg: ["THIA"],
  vitaminB2Mg: ["RIBF"],
  vitaminB6Mg: ["VITB6A", "VITB6"],
  vitaminB12Mcg: ["VITB12"],
  folateMcg: ["FOL"],
  vitaminCMg: ["VITC"],
  vitaminAMcg: ["VITA_RAE"],
  vitaminEMg: ["TOCPHA"],
  vitaminKMcg: ["VITK"],
  niacinMg: ["NE"],
  cholesterolMg: ["CHOLE"],
  zincMg: ["ZN"],
  phosphorusMg: ["P"],
  copperMg: ["CU"],
};
const FATTY_TAGS: Record<string, string[]> = {
  saturatedFatG: ["FASAT"],
  n3FatG: ["FAPUN3"],
};

function main() {
  const [mainPath, fattyPath] = process.argv.slice(2);
  if (!mainPath || !fattyPath) {
    console.error("usage: bun scripts/gen-food-table.ts <本表.xlsx> <脂肪酸成分表 第1表.xlsx>");
    process.exit(1);
  }
  const main = indexTable(mainPath, "本表");
  const fatty = indexTable(fattyPath, "脂肪酸成分表");
  const saltCol = main.column("NACL_EQ");
  const keys = MICRO_DEFS.map((d) => d.key);
  const cols = keys.map((k) =>
    MAIN_TAGS[k] ? { table: main, col: main.column(...MAIN_TAGS[k]!) } : { table: fatty, col: fatty.column(...FATTY_TAGS[k]!) },
  );

  const missingInExcel: string[] = [];
  const newRows: FoodTableRow[] = FOOD_TABLE.map((row) => {
    const [no, name, kcal, proteinG, fatG, carbsG, saltG] = row;
    const mainRow = main.rows.get(no);
    if (!mainRow) missingInExcel.push(no);
    let mask = 0;
    if (mainRow && parseCell(mainRow[saltCol]).estimated && saltG != null) mask |= 1;
    const micros = cols.map(({ table, col }, i) => {
      const src = table.rows.get(no);
      const cell = parseCell(src?.[col]);
      if (cell.value != null && cell.estimated) mask |= 1 << (i + 1);
      return cell.value;
    });
    return [no, name, kcal, proteinG, fatG, carbsG, saltG, mask, ...micros];
  });
  if (missingInExcel.length > 0) {
    throw new Error(`本表 lacks foods present in the current table: ${missingInExcel.slice(0, 20).join(" ")}`);
  }
  const extra = [...main.rows.keys()].filter((no) => !FOOD_TABLE.some((r) => r[0] === no));
  if (extra.length > 0) console.warn(`not added (no display name yet): ${extra.join(" ")}`);

  const base = (p: string) => p.split(/[\\/]/).pop()!;
  const header = [
    "// 日本食品標準成分表（八訂）増補2023年 — the full composition table,",
    "// bundled at build time from the official MEXT Excel data",
    "// (https://www.mext.go.jp/a_menu/syokuhinseibun/mext_00001.html):",
    `// 本表 ${base(mainPath)}, 脂肪酸成分表編 第1表 ${base(fattyPath)}.`,
    "// Generated by scripts/gen-food-table.ts — do not edit by hand.",
    "// All values are per 100 g of edible portion. For kcal/PFC/salt, values",
    "// in parentheses in the source (推定値) are plain numbers, Tr (微量) is 0,",
    "// and \"-\" (未測定) is 0 for PFC/kcal and null for salt. For the",
    "// micronutrients: a printed number is kept; a value in parentheses （成分表",
    "// 自身の推定値） is kept and marked as an estimate; Tr, (Tr) and (0) are 0;",
    "// \"-\" and anything else are null (unknown).",
  ].join("\n");
  const body = [
    header,
    "",
    "// Order of the micronutrient values at the end of each row.",
    "export const FOOD_TABLE_MICRO_COLUMNS = [",
    ...keys.map((k) => `  ${JSON.stringify(k)},`),
    "] as const;",
    "",
    "// [食品番号, 食品名, kcal, たんぱく質g, 脂質g, 炭水化物g, 食塩相当量g|null,",
    "//  推定値の印（bit 0 = 食塩、bit 1+i = FOOD_TABLE_MICRO_COLUMNS[i]）,",
    "//  ...微量栄養素（FOOD_TABLE_MICRO_COLUMNS の順）]",
    "export type FoodTableRow = [",
    "  no: string,",
    "  name: string,",
    "  kcal: number,",
    "  proteinG: number,",
    "  fatG: number,",
    "  carbsG: number,",
    "  saltG: number | null,",
    "  estimatedMask: number,",
    "  ...micros: (number | null)[],",
    "];",
    "",
    "export const FOOD_TABLE_SOURCE_NAME =",
    `  ${JSON.stringify(FOOD_TABLE_SOURCE_NAME)};`,
    "export const FOOD_TABLE_SOURCE_URL =",
    `  ${JSON.stringify(FOOD_TABLE_SOURCE_URL)};`,
    "",
    "export const FOOD_TABLE: FoodTableRow[] = [",
    ...newRows.map((r) => `  [${r.map((v) => JSON.stringify(v)).join(", ")}],`),
    "];",
    "",
  ].join("\n");
  writeFileSync(new URL("../server/src/foodTableData.ts", import.meta.url), body);
  console.log(`wrote ${newRows.length} foods × ${keys.length} micronutrients`);
}

if (import.meta.main) main();
