import { describe, expect, it } from "vitest";
import skill from "../skills/meal-logging/SKILL.md?raw";
import { INSTRUCTIONS, renderSkillMarkdown } from "../server/src/instructions";

describe("meal-logging rules", () => {
  it("SKILL.md is generated from instructions.ts (run `bun run gen:skill`)", () => {
    expect(skill).toBe(renderSkillMarkdown());
  });

  it("keeps the instructions short, since every MCP session sends them", () => {
    // 1,546 characters before GitHub #22; tool-specific steps live in the
    // tool descriptions instead.
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(900);
  });

  it("says when to record at once and when to confirm first (GitHub #20)", () => {
    expect(INSTRUCTIONS).toMatch(/すぐ記録: .*exact か close/);
    expect(INSTRUCTIONS).toMatch(/先に内訳を示して確認: 写真からの推定、weak か none/);
  });

  it("tells the AI to relay get_profile notice and updates once per conversation", () => {
    expect(INSTRUCTIONS).toMatch(/notice.*updates.*その会話で一度だけ/);
  });

  it("never asks for sensitive health information", () => {
    expect(INSTRUCTIONS).toContain("病名・健診や検査の結果・医師などの指導や診療の内容は、どのツールの引数にも書かない");
  });

  it("prioritizes the composition table and decomposition before official/similar web lookup", () => {
    expect(INSTRUCTIONS).toMatch(/成分表.*分解.*公式.*類似品/);
  });
});
