// Writes CHANGELOG.md from server/src/releaseNotes.ts, the single source
// of user-facing release notes. test/releaseNotes.test.ts fails when the
// committed file differs from what this script writes.
//
//   bun run gen:changelog

import { renderChangelogMarkdown } from "../server/src/releaseNotes";

const path = new URL("../CHANGELOG.md", import.meta.url);
await Bun.write(path, renderChangelogMarkdown());
console.log(`wrote ${path.pathname}`);
