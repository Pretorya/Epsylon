import { describe, expect, it } from "vitest";
import { closingIssueNumbers } from "../.github/scripts/closing-keywords.mjs";

const repository = "Pretorya/Epsylon";

describe("closing keywords", () => {
  it("reads the nine GitHub keywords, a colon, and any case", () => {
    expect(closingIssueNumbers("Fixes #18", repository)).toEqual([18]);
    expect(closingIssueNumbers("fixes: #18", repository)).toEqual([18]);
    expect(closingIssueNumbers("FIXED #2", repository)).toEqual([2]);
    expect(closingIssueNumbers("Closes #1", repository)).toEqual([1]);
    expect(closingIssueNumbers("closed #5", repository)).toEqual([5]);
    expect(closingIssueNumbers("Resolves #15", repository)).toEqual([15]);
    expect(closingIssueNumbers("resolved: #4", repository)).toEqual([4]);
  });

  it("requires the keyword on every issue", () => {
    expect(closingIssueNumbers("Closes #10, resolves #12", repository)).toEqual([10, 12]);
    expect(closingIssueNumbers("Fixes #10, #12", repository)).toEqual([10]);
    expect(closingIssueNumbers("See #18", repository)).toEqual([]);
    expect(closingIssueNumbers("fixing #1", repository)).toEqual([]);
  });

  it("keeps a keyword that the sentence negates, as GitHub does", () => {
    expect(closingIssueNumbers("This does not fix #3", repository)).toEqual([3]);
  });

  it("accepts this repository and skips another", () => {
    expect(closingIssueNumbers("Resolves Pretorya/Epsylon#15", repository)).toEqual([15]);
    expect(closingIssueNumbers("FIXES pretorya/epsylon#7", repository)).toEqual([7]);
    expect(closingIssueNumbers("Fixes octo-org/octo-repo#100", repository)).toEqual([]);
  });

  it("ignores keywords written as code", () => {
    const fenced = ["```", "Fixes #9", "```", "", "Fixes #8"].join("\n");
    expect(closingIssueNumbers(fenced, repository)).toEqual([8]);
    expect(closingIssueNumbers("The form `Fixes #4` is an example. Fixes #5", repository)).toEqual([
      5,
    ]);
  });

  it("reads a keyword on its own line in a commit message", () => {
    expect(closingIssueNumbers("feat: deploy\n\nFixes #16", repository)).toEqual([16]);
  });
});
