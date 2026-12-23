import { describe, expect, it } from "vitest";
import { EnvTextError, mergeEnvText, readEnvText } from "../../src/targets/dokploy/env-text.js";

function merge(text: string, values: Record<string, string>): string {
  return mergeEnvText(text, new Map(Object.entries(values)));
}

describe("mergeEnvText (ADR-0012)", () => {
  it("replaces in place, adds at the end and keeps everything else", () => {
    const text = [
      "# set by hand",
      "HAND_ADDED=keep me",
      "",
      "SITE='old' # public",
      'export TOKEN="a\\nb"',
      "LAST=1",
    ].join("\n");
    expect(merge(text, { SITE: "new", EXTRA: "two words" })).toBe(
      [
        "# set by hand",
        "HAND_ADDED=keep me",
        "",
        "SITE=new # public",
        'export TOKEN="a\\nb"',
        "LAST=1",
        "EXTRA='two words'",
        "",
      ].join("\n"),
    );
  });

  it("returns the same text when nothing changes", () => {
    const text = "A='1'\nB = two\n";
    expect(merge(text, { A: "1", B: "two" })).toBe(text);
    expect(merge("", {})).toBe("");
  });

  it.each([
    "plain",
    "",
    "with space",
    "hash # inside",
    "lone$dollar$",
    "single ' quote",
    'double " quote',
    `both ' and "`,
    "back\\slash\\n",
    "ends with \\",
    "a=b=c",
    "postgres://u:p@h:5432/d?sslmode=disable",
    " padded ",
    "-----BEGIN KEY-----\nab$c+/=\n-----END KEY-----",
  ])("reads back %j as it was given", (value) => {
    const text = merge("BEFORE=1\nAFTER='2'\n", { X: value, BEFORE: value });
    const read = readEnvText(text);
    expect(read.get("X")).toBe(value);
    expect(read.get("BEFORE")).toBe(value);
    expect(read.get("AFTER")).toBe("2");
  });

  it("fills an empty entry and changes the last of two", () => {
    expect(merge("A=\nB=1\n", { A: "x" })).toBe("A=x\nB=1\n");
    expect(readEnvText(merge("A=1\nA=2\n", { A: "3" })).get("A")).toBe("3");
  });

  it("stops on a text it cannot read without doubt, naming the line only", () => {
    for (const [text, line] of [
      ["A=1\nsecret garbage\n", 2],
      ["A=1\n\nB='secret\nC=2\n", 3],
    ] as const) {
      const error = failure(() => merge(text, { D: "4" }));
      expect(error).toBeInstanceOf(EnvTextError);
      expect(error.message).toContain(`line ${line}`);
      expect(error.message).not.toContain("secret");
    }
  });

  it("refuses a value that no quoting can hold, naming the variable only", () => {
    const error = failure(() => merge("", { MIX: "hunter2 ' \" ` #" }));
    expect(error).toBeInstanceOf(EnvTextError);
    expect(error.message).toContain("MIX");
    expect(error.message).not.toContain("hunter2");
  });
});

function failure(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
}
