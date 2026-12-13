import { describe, expect, it } from "vitest";
import skill from "../skills/meal-logging/SKILL.md?raw";
import { INSTRUCTIONS, renderSkillMarkdown } from "../server/src/instructions";

describe("meal-logging rules", () => {
  it("SKILL.md is generated from instructions.ts (run `bun run gen:skill`)", () => {
    expect(skill).toBe(renderSkillMarkdown());
  });

  it("keeps the instructions short, since every MCP session sends them", () => {
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(800);
  });

  it("never asks for sensitive health information", () => {
    expect(INSTRUCTIONS).toContain("病名・健診や検査の結果・医師などの指導や診療の内容は、どのツールの引数にも書かない");
  });
});
