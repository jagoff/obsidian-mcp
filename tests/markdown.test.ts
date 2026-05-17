import { describe, expect, it } from "vitest";
import { extractAllTags, extractHeadings, extractTasks, extractWikiLinks, patchSection, replaceTaskLine } from "../src/markdown.js";
import { parseFrontmatter } from "../src/frontmatter.js";

describe("markdown utilities", () => {
  it("parses frontmatter, tags, headings, wikilinks and tasks", () => {
    const md = `---
title: Alpha
tags: [project/test]
---
# Alpha
Body #inline/tag with [[Beta#Part|B]] and ![[image.png]]
- [ ] follow up #todo due:: 2026-05-18
`;
    expect(parseFrontmatter(md).data).toMatchObject({ title: "Alpha" });
    expect(extractAllTags(md)).toContain("project/test");
    expect(extractAllTags(md)).toContain("inline/tag");
    expect(extractHeadings(md)).toMatchObject([{ level: 1, title: "Alpha", line: 5 }]);
    expect(extractWikiLinks(md)[0]).toMatchObject({ target: "Beta", heading: "Part", display: "B" });
    expect(extractTasks(md, "Alpha.md")[0]).toMatchObject({ path: "Alpha.md", checked: false, due: "2026-05-18" });
  });

  it("patches heading sections and task lines", () => {
    const md = "# One\nold\n## Child\nkid\n# Two\nnext\n";
    const patched = patchSection(md, { type: "heading", heading: "One" }, "append", "new");
    expect(patched).toContain("kid\nnew\n# Two");
    const tasked = replaceTaskLine("- [ ] todo\n", 1, { checked: true, text: "done" });
    expect(tasked).toBe("- [x] done\n");
  });
});
