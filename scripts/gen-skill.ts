// Writes skills/meal-logging/SKILL.md from server/src/instructions.ts, the
// single source of the meal-logging rules. test/instructions.test.ts fails
// when the committed file differs from what this script writes.
//
//   bun run gen:skill

import { renderSkillMarkdown } from "../server/src/instructions";

const path = new URL("../skills/meal-logging/SKILL.md", import.meta.url);
await Bun.write(path, renderSkillMarkdown());
console.log(`wrote ${path.pathname}`);
