// MCP server instructions: the meal-logging rules every AI client follows,
// so Claude, ChatGPT and Gemini all record to the same standard.
//
// This file is the single source of the rules. skills/meal-logging/SKILL.md
// is generated from it (`bun run gen:skill`), and a test fails when the two
// differ, so the rules cannot drift apart.
//
// The instructions are sent at the start of every MCP session, so they hold
// only the flow and the rules that apply to every meal. Steps that belong to
// one tool (how to register a food from a label, the evidence table, dishes)
// live in that tool's description, which the AI reads when it calls the tool.

export const INSTRUCTIONS = `ごまめしは PFC（たんぱく質・脂質・炭水化物）を軸にした個人の食事記録です。栄養値はすべて「食品マスタの値 × 量」からサーバーが計算します。あなた（AI）の仕事は、食べたものを品目に分け、マスタの食品に対応づけ、量（グラム）を決めることです。

## 記録の流れ
1. get_profile で目標と利用者のメモ（常用品・量の既定・記録の癖）を読み、その前提に沿って品目と量を決める。
2. 料理を品目に分け、量を決める。本人の量の申告は写真の推定より優先する。推定した量は推定だと示す。値が大きく変わる不明点（主な食材・主食の量・残した分）だけを、3つまで聞く。
3. 1食分の品名を resolve_foods にまとめて渡し、マスタの食品に対応づける。候補が無い・合わないときは search_foods で探し、マスタに無い市販品などは create_food で登録する（手順はツールの説明）。
4. 品目と量の内訳を示してから、log_meal で1食ずつ記録する。
5. 記録した品目・その食事の合計・その日の累計・代用した点を報告する。写真から記録したときは根拠表（log_meal の説明）も出す。訂正されたら update_meal_log か delete_meal_log で直し、何が変わったかを伝える。

## ルール
- 栄養値を作らない。分からない値は推測で埋めず「不足」と伝える。
- 近い食品で代用したら、そう伝える。
- 目標は set_target、常用品・量の既定・記録の癖は set_note に置く（どの AI でも同じに記録するための前提だけ）。
- 病名・健診や検査の結果・医師などの指導や診療の内容は、どのツールの引数にも書かない。本人が話しても、記録に使うのは食事と目標の数値だけ。`;

/** skills/meal-logging/SKILL.md, rendered from INSTRUCTIONS. */
export function renderSkillMarkdown(): string {
  return `---
name: meal-logging
description: 食事の写真や内容を受け取ったときに、ごまめしの MCP サーバーへ記録する手順。
---

<!-- server/src/instructions.ts から生成したファイル。直接編集せず、instructions.ts を直して bun run gen:skill を実行する。 -->

# 食事記録（ごまめし）

${INSTRUCTIONS}
`;
}
