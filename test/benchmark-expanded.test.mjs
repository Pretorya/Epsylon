import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import evidence from "../docs/spikes/assisted-0.9.1.json" with { type: "json" };
import candidates from "../docs/spikes/assisted-candidates-0.9.1.json" with { type: "json" };
import { followUp, reviewedSteps, snapshot } from "../scripts/benchmark/assisted.mjs";
import { expanded } from "../scripts/benchmark/expanded.mjs";

it("keeps candidate approvals and scores outside the original ten-pin run", () => {
  const { rows, cliRevision } = candidates;
  expect(expanded(rows, cliRevision, true)).toEqual(candidates);
  expect(candidates.observed.images).toBe(0);
  expect(rows.map((r) => [r.repo, r.approvals.length, r.plan, r.build])).toEqual([
    ["ixartz/Next-js-Boilerplate", 3, 0, 1],
    ["lukevella/rallly", 4, 0, 1],
    ["shadcn-ui/taxonomy", 12, 0, 1],
  ]);
  expect(() => expanded(rows, cliRevision)).toThrow();
  expect(() => expanded(evidence.rows, cliRevision, true)).toThrow();
  expect(() =>
    replay((original) => {
      original[2] = rows[0];
    }),
  ).toThrow();
});

it("requires the same reviewed tree, exact extra approvals and unchanged defaults", () => {
  for (const change of [
    (rows) => rows[0].approvals.pop(),
    (rows) => rows[1].approvals.reverse(),
    (rows) => rows[2].approvals[0].flags.push("--allow-network"),
    (rows) => rows[2].adjustments.push("manual standalone"),
    (rows) => Object.assign(rows[0], { automatic: ["standalone"] }),
    (rows) => Object.assign(rows[1], { values: { NEXT_PUBLIC_SELF_HOSTED: "true" } }),
    (rows) => {
      rows[1].approvals[2].after = "f".repeat(64);
      rows[1].approvals[3].before = rows[1].approvals[2].after;
    },
  ]) {
    const rows = structuredClone(candidates.rows);
    change(rows);
    expect(() => expanded(rows, candidates.cliRevision, true)).toThrow();
  }
});

function replay(change = () => {}) {
  const rows = structuredClone(evidence.rows);
  change(rows);
  return expanded(rows, evidence.cliRevision);
}

it("recomputes the expanded score independently from historical images and database controls", () => {
  expect(replay()).toEqual(evidence);
  expect(evidence.observed).toMatchObject({
    images: 3,
    offline200: 2,
    guestRedirects: 1,
    postgres: "not-run",
  });
  expect(evidence.rows.filter((r) => r.counted).map((r) => r.repo)).toEqual([
    "vercel/chatbot",
    "spliit-app/spliit",
    "mickasmt/next-saas-stripe-starter",
  ]);
});

it("requires the guest redirect and command separately from image evidence", () => {
  for (const patch of [{ guestRedirect: false }, { startup: 200 }]) {
    const row = replay((rows) => Object.assign(rows[1], patch)).rows[1];
    expect(row.counted).toBe(true);
    expect(row.http).toBe(false);
  }
  for (const patch of [
    { migration: ["next", "build"] },
    { conditional: false },
    { skippedMigration: true },
    { build: 1 },
  ]) {
    const row = replay((rows) => Object.assign(rows[1], patch)).rows[1];
    expect(row.counted || row.http).toBe(false);
  }
  const noOp = replay((rows) => Object.assign(rows[9], { build: 0, startup: 200 })).rows[9];
  expect(noOp.approvals).toHaveLength(0);
  expect(noOp.counted || noOp.http).toBe(false);
});

it("rejects manual changes, missing guards, special inputs and stale or partial evidence", () => {
  for (const patch of [
    (rows) => rows.pop(),
    (rows) => rows[3].approvals.pop(),
    (rows) => rows[3].approvals.reverse(),
    (rows) => rows[0].adjustments.push("manual"),
    (rows) => Object.assign(rows[8], { values: { NEXT_PUBLIC_SELF_HOSTED: "true" } }),
    (rows) => Object.assign(rows[4], { allowNetwork: true }),
    (rows) => Object.assign(rows[5], { risks: [], plan: 0 }),
    (rows) => Object.assign(rows[1], { source: rows[1].initial }),
    (rows) => Object.assign(rows[1].approvals[2], { before: rows[1].initial }),
    (rows) => Object.assign(rows[8].approvals[1], { path: "epsylon.yaml" }),
    (rows) => Object.assign(rows[3].approvals[2], { flags: ["--build-input", "OTHER"] }),
    (rows) => Object.assign(rows[1].approvals[1], { diff: "wrong" }),
    (rows) => Object.assign(rows[0].approvals[1], { applied: rows[0].approvals[0].preview }),
  ])
    expect(() => replay(patch)).toThrow();
});

it.each([
  "stale",
  "preview edit",
  "side edit",
  "empty directory",
  "early plan",
  "extra bytes",
  "wrong diff",
  "id reused",
  "wrong applied id",
  "wrong input",
  "no-op",
])("rejects %s during a sequence of reviewed inputs", (fault) => {
  const root = mkdtempSync(join(tmpdir(), "epsylon-approval-"));
  try {
    const app = { repo: "lukevella/rallly" };
    const file = join(root, "epsylon.yaml");
    writeFileSync(file, "line\n".repeat(320));
    const before = snapshot(root, root);
    if (fault === "stale") writeFileSync(join(root, "extra"), "change");
    const steps = reviewedSteps(app.repo, true).filter((s) => s.expected);
    const fix = (...flags) => {
      if (flags[0] !== "--build-input") return { action: "unchanged" };
      const i = steps.findIndex((s) => s.flags[1] === flags[1]);
      const last = i === 2;
      const broken = (kind) => last && kind === fault;
      const expected = steps[i].expected;
      const apply = flags.includes("--apply");
      const previewId = String(broken("id reused") ? 1 : i + 1).repeat(64);
      if (!apply && broken("preview edit")) writeFileSync(join(root, "extra"), "change");
      if (apply) {
        expect(flags.at(-1)).toBe(previewId);
        const lines = readFileSync(file, "utf8").split("\n");
        lines.splice([63, 256, 305][i], 0, "      build: true");
        if (broken("extra bytes")) lines.push("unexpected");
        if (!broken("no-op")) writeFileSync(file, lines.join("\n"));
        if (broken("side edit")) writeFileSync(join(root, "extra"), "change");
        if (broken("early plan")) mkdirSync(join(root, ".epsylon"));
        if (broken("empty directory")) mkdirSync(join(root, "extra"));
      }
      return {
        ...expected,
        action: apply ? "applied" : "preview",
        previewId: apply && broken("wrong applied id") ? "f".repeat(64) : previewId,
        diff: broken("wrong diff") ? "other" : expected.diff,
        environmentInputs: [{ name: broken("wrong input") ? "UNRELATED" : flags[1] }],
      };
    };
    expect(() => followUp(app, root, root, fix, before)).toThrow(/Stale|Unexpected/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
