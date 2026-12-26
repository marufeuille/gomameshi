import { describe, expect, it } from "vitest";
import skill from "../skills/meal-logging/SKILL.md?raw";
import { INSTRUCTIONS, renderSkillMarkdown } from "../server/src/instructions";

describe("meal-logging rules", () => {
  it("SKILL.md is generated from instructions.ts (run `bun run gen:skill`)", () => {
    expect(skill).toBe(renderSkillMarkdown());
  });

  it("keeps the instructions short, since every MCP session sends them", () => {
    // 1,546 characters before GitHub #22; raised from 900 to 1,050 in GOMA-285
    // for user-chosen target & no-saved-demographics rules, to 1,150 in
    // GOMA-328 for consumption pace & related-food suggestion routing, to
    // 1,200 for label-pending partial immediate logging (S04 / weak-model robustness),
    // and to 1,300 in GOMA-340 for cross-client response rules (no image generation,
    // evidence order, and preserving user premises).
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(1300);
  });

  it("says when to record at once and when to confirm first (GitHub #20)", () => {
    expect(INSTRUCTIONS).toMatch(/すぐ記録: .*exact か close/);
    expect(INSTRUCTIONS).toMatch(/先に内訳を示して確認: 写真からの推定、weak か none/);
  });

  it("tells the AI to relay get_profile notice and updates once per conversation", () => {
    expect(INSTRUCTIONS).toMatch(/notice.*updates.*targetGuide.*その会話で一度だけ/);
  });

  it("never asks for sensitive health information or saves demographics", () => {
    expect(INSTRUCTIONS).toContain("病名・健診や検査の結果・医師などの指導や診療の内容は、どのツールの引数にも書かない");
    expect(INSTRUCTIONS).toContain("年齢・性別・身体活動レベル");
    expect(INSTRUCTIONS).toContain("get_reference_intakes");
  });

  it("prioritizes the composition table and decomposition before official/similar web lookup", () => {
    expect(INSTRUCTIONS).toMatch(/成分表.*分解.*公式.*類似品/);
  });

  it("guides dish decomposition and discourages overriding corrections with another cooking method (GOMA-316)", () => {
    expect(INSTRUCTIONS).toContain("別調理法で押し切らない");
    expect(INSTRUCTIONS).toContain("一般料理は材料へ分解（dish）");
    expect(INSTRUCTIONS).toContain("代用は最終手段");
    expect(INSTRUCTIONS).not.toContain("weak か none の品目（近い食品での代用）");
  });

  it("allows immediate logging for readable labels with explicit quantity", () => {
    expect(INSTRUCTIONS).toMatch(/すぐ記録: .*ラベル読取＋量明示/);
    expect(INSTRUCTIONS).toContain("Web調査の新規登録");
  });

  it("routes consumption pace and related-food replacement queries (GOMA-328)", () => {
    expect(INSTRUCTIONS).toContain("list_consumption_groups / get_consumption");
    expect(INSTRUCTIONS).toContain("suggest_related_foods");
  });

  it("holds label-pending commercial foods while logging confirmed items immediately (S04)", () => {
    expect(INSTRUCTIONS).toContain("ラベル未確認の市販品は保留");
    expect(INSTRUCTIONS).toContain("先に log_meal で記録");
  });

  it("forbids generating images, sets evidence reply order, and preserves user premises (GOMA-340)", () => {
    expect(INSTRUCTIONS).toContain("画像生成で示さない");
    expect(INSTRUCTIONS).toContain("結論 → 食品と数値 → 次の手");
    expect(INSTRUCTIONS).toContain("前提を根拠なく変えない");
  });
});
