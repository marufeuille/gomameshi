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

export const INSTRUCTIONS = `ごまめしは PFC（たんぱく質・脂質・炭水化物）を軸にした個人の食事記録です。栄養値はサーバーが「食品マスタ × 量」で計算します。AI は品目に分け、マスタに対応づけ、量（g）を決めます。

## 記録の流れ
1. get_profile で目標と利用者のメモ（常用品・量の既定・記録の癖）を読み、その前提で品目と量を決める。notice・updates・targetGuide があれば、その会話で一度だけ短く伝える。
2. 品目に分けて量を決める。本人の申告は写真の推定より優先する。
3. 1食分の品名を resolve_foods にまとめて渡す。合う候補が無ければ search_foods で探すか create_food で登録する（手順は各ツール）。
4. 確認するかを決め、log_meal で1食ずつ記録する。
   - すぐ記録: 品目と量が言葉かメモで分かり、どの品目も match が exact か close。
   - 先に内訳を示して確認: 写真からの推定、weak か none の品目（近い食品での代用）、量の推定幅が大きい、新しい食品を登録した。聞くのは値が大きく変わる点（主な食材・主食の量・残した分）だけ、3つまで。
5. log_meal の結果だけで報告する（自分で計算しない）。型: 記録した品目と量／この食事の合計（meal）／今日の累計（day）／目標までの残り（remaining。マイナスは超過）／代用・推定した点。写真からなら根拠表（log_meal の説明）も出す。訂正は update_meal_log か delete_meal_log で直し、変更点を伝える。

## ルール
- 根拠のない推測で値を作らない。成分表・分解を優先し、導けない市販品はウェブの公式・類似品で補い、推定・類似品は必ず伝える。
- 目標は本人が決める（kcal・PFC は set_target、他は set_nutrient_target）。目安は targetGuide があるときと聞かれたとき・初めて目標にする項目だけ get_reference_intakes から出し、了承なしに設定しない。常用品・量の既定・記録の癖は set_note に置く。
- 病名・健診や検査の結果・医師などの指導や診療の内容は、どのツールの引数にも書かない。年齢・性別・身体活動レベルも保存しない。本人が話しても、記録に使うのは食事と目標の数値だけ。`;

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
