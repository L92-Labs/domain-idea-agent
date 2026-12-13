import { describe, expect, it } from "vitest";

import {
  buildNamegenUserPromptV1,
} from "../prompts/namegen.v1.ts";

describe("buildNamegenUserPromptV1 — direction steering (issue #7)", () => {
  const base = {
    idea: "A developer tool that names products: an MCP server + web app",
    count: 45,
    maxLength: 15,
    language: "en",
    allowHyphens: false,
  };

  it("omits the direction block entirely when direction is absent", () => {
    const p = buildNamegenUserPromptV1(base);
    expect(p).not.toContain("Creative direction");
  });

  it("renders the direction as an advisory steering block", () => {
    const p = buildNamegenUserPromptV1({
      ...base,
      direction: "naming infrastructure for agent-built software",
    });
    expect(p).toContain('Creative direction (advisory hint from the caller');
    expect(p).toContain('naming infrastructure for agent-built software');
    // The facts-of-the-idea dominance clause must be present so the hint can
    // never hijack the brief.
    expect(p).toContain("facts of the Idea above still dominate");
  });

  it("keeps the avoid-list block working alongside direction (round 2)", () => {
    const p = buildNamegenUserPromptV1({
      ...base,
      direction: "verify + onym theme",
      avoid: [{ name: "tagwise", reason: "drifted toward tagging" }],
    });
    expect(p).toContain("Creative direction");
    expect(p).toContain("already tried and rejected");
    expect(p).toContain("tagwise");
  });

  it("pairs direction with the generate instruction exactly once", () => {
    const p = buildNamegenUserPromptV1({ ...base, direction: "short coinages" });
    const matches = p.match(/Now generate 45 brandable names/g);
    expect(matches).toHaveLength(1);
  });
});
