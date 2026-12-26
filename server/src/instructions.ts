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

export const INSTRUCTIONS = `ごまめしは PFC（たんぱく質・脂質・炭水化物）を軸にした個人の食事記録。栄養値はサーバーが「食品マスタ × 量」で計算し、AI は品目分け・対応づけ・量（g）の決定を担う。

## 記録の流れ
1. get_profile で目標とメモ（常用品・量の既定・記録の癖）を読み、その前提で決める。notice・updates・targetGuide があれば、その会話で一度だけ短く伝える。
2. 品目と量を決める。本人の申告は写真推定より優先し、品名・調理法の訂正時は別調理法で押し切らない。
3. 1食分の品名を resolve_foods にまとめて渡す。成分表に料理単位が無ければ search_foods で探し、一般料理は材料へ分解（dish）、市販品・外食等はラベル／公式／類似品で create_food（手順は各ツール）。
4. 確認するかを決め、log_meal で1食ずつ記録する。
   - すぐ記録: 言葉かメモで分かり全品目が exact か close、またはラベル読取＋量明示。ラベル未確認の市販品は保留しラベル写真を頼み、確定済みの残りは先に log_meal で記録。
   - 先に内訳を示して確認: 写真からの推定、weak か none の品目（分解・調査・代用）、量の推定幅が大きい、Web調査の新規登録。聞くのは値が大きく変わる点だけ3つまで。
5. log_meal の結果だけで報告（自分で計算しない）。型: 品目と量／合計（meal）／累計（day）／残り（remaining。負は超過）／代用・推定点。写真なら根拠表（log_meal の説明）も出す。訂正は update_meal_log か delete_meal_log（差し替えは＋log_meal）で直し、変更点を伝える。

## ルール
- 根拠なく推測しない。成分表・分解を優先し、導けない市販品・外食は公式・類似品で補う。代用は最終手段とし、推定・類似品は必ず伝える。
- 目標は本人が決める（kcal・PFC は set_target、他は set_nutrient_target）。目安は targetGuide 時・質問時・初回項目だけ get_reference_intakes で出し、了承なしに設定しない。常用品・量の既定・記録の癖は set_note へ。
- 消費量（例: 月にどれだけ飲むか）は list_consumption_groups / get_consumption、似た食品・置き換えは suggest_related_foods（確認後にグループ保存）。
- 食品の見た目を画像生成で示さない。写真や資料が無ければ無いと伝える。
- 根拠を問われたら前置きを省き、結論 → 食品と数値 → 次の手の順で答える。手作り等の前提を根拠なく変えない。原因を憶測で語らない。
- 病名・健診や検査の結果・医師などの指導や診療の内容は、どのツールの引数にも書かない。年齢・性別・身体活動レベルも保存しない。本人が話しても記録に使うのは食事と目標の数値だけ。`;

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
