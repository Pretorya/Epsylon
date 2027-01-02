import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";

const standaloneLines = new Map([
  ["nextjs/saas-starter", 3],
  ["prisma/nextjs-prisma-postgres-demo", 3],
  ["vercel/chatbot", 6],
  ["mickasmt/next-saas-stripe-starter", 4],
]);

const hooks = new Map([
  [
    "ixartz/Next-js-Boilerplate",
    '@@ scripts.build @@\n-"run-s db:migrate build:next"\n+"run-s build:next"\n',
  ],
  [
    "spliit-app/spliit",
    '@@ scripts.build @@\n-"next build"\n+"prisma generate && next build"\n@@ scripts.postinstall @@\n-"prisma migrate deploy && prisma generate"\n',
  ],
]);

export function proposal(repo) {
  // Pin the insertion site per reviewed source.
  const line = standaloneLines.get(repo);
  if (line)
    return {
      file: "next.config.ts",
      diff: `--- a/next.config.ts\n+++ b/next.config.ts\n@@ -${line},0 +${line + 1},1 @@\n+  output: "standalone",\n`,
    };
  if (hooks.has(repo))
    return {
      file: "package.json",
      diff: `--- a/package.json\n+++ b/package.json\n${hooks.get(repo)}`,
    };
}

// Include workspace siblings, modes, links and epsylon.yaml. Only plan output is excluded.
export function snapshot(root, cwd) {
  const files = new Map();
  function visit(dir) {
    files.set(`${relative(root, dir)}/`, lstatSync(dir).mode);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (cwd && path === join(cwd, ".epsylon")) continue;
      if (entry.isDirectory()) visit(path);
      else
        files.set(
          relative(root, path),
          createHash("sha256")
            .update(String(lstatSync(path).mode))
            .update(entry.isSymbolicLink() ? readlinkSync(path) : readFileSync(path))
            .digest("hex"),
        );
    }
  }
  visit(root);
  return files;
}
export function digest(files) {
  return (
    createHash("sha256")
      // Keep the published #275 digest format. Compare directories in memory too.
      .update(JSON.stringify([...files].filter(([key]) => !key.endsWith("/")).sort()))
      .digest("hex")
  );
}

// Reviewed on the #275 pins. Each insertion shifts the following line numbers.
const settings = {
  "nextjs/saas-starter": [
    ["POSTGRES_URL", 25],
    ["STRIPE_SECRET_KEY", 29],
  ],
  "spliit-app/spliit": [
    ["POSTGRES_PRISMA_URL", 62],
    ["POSTGRES_URL_NON_POOLING", 66],
  ],
  "lukevella/rallly": [
    ["DATABASE_URL", 63],
    ["SECRET_PASSWORD", 256],
    ["SUPPORT_EMAIL", 305],
  ],
  "vercel/chatbot": [],
  "umami-software/umami": [],
};
export const followUpRepos = Object.keys(settings);
// Additional offline proposals observed after #292. Each line is the
// insertion point in the manifest after all preceding approvals.
const extraInputs = {
  "ixartz/Next-js-Boilerplate": [
    ["CLERK_SECRET_KEY", 25],
    ["DATABASE_URL", 29],
  ],
  "lukevella/rallly": [["API_BASE_URL", 33]],
  "shadcn-ui/taxonomy": [
    ["DATABASE_URL", 20],
    ["GITHUB_ACCESS_TOKEN", 24],
    ["GITHUB_CLIENT_ID", 28],
    ["GITHUB_CLIENT_SECRET", 32],
    ["NEXTAUTH_SECRET", 36],
    ["POSTMARK_ACTIVATION_TEMPLATE", 46],
    ["POSTMARK_API_TOKEN", 50],
    ["POSTMARK_SIGN_IN_TEMPLATE", 54],
    ["SMTP_FROM", 58],
    ["STRIPE_API_KEY", 62],
    ["STRIPE_PRO_MONTHLY_PLAN_ID", 66],
    ["STRIPE_WEBHOOK_SECRET", 70],
  ],
};
export const candidateRepos = Object.keys(extraInputs);

export function reviewedSteps(repo, expanded, candidate = false) {
  const base = proposal(repo);
  const steps = [{ flags: [], expected: base?.file === "next.config.ts" ? base : undefined }];
  if (repo !== "vercel/chatbot")
    steps.push({
      flags: ["--migrations"],
      expected: base?.file === "package.json" ? base : undefined,
    });
  if (!expanded) return steps;
  function apply(flags, file, diff) {
    steps.push({ flags, expected: { file, diff: `--- a/${file}\n+++ b/${file}\n${diff}` } });
  }
  const inputs = [...(settings[repo] ?? []), ...(candidate ? (extraInputs[repo] ?? []) : [])];
  for (const [name, line] of inputs)
    apply(
      ["--build-input", name],
      "epsylon.yaml",
      `@@ -${line},0 +${line + 1},1 @@\n+      build: true\n`,
    );
  if (repo === "vercel/chatbot") {
    apply(
      ["--migrations"],
      "epsylon.yaml",
      '@@ -12,0 +13,1 @@\n+  migrations: ["./node_modules/.bin/tsx","lib/db/migrate.ts"]\n',
    );
    apply(
      ["--migrations"],
      "package.json",
      '@@ scripts.build @@\n-"tsx lib/db/migrate && next build"\n+"next build"\n',
    );
  }
  return steps;
}

// Reconstruct only the two forms of reviewed edits on these pinned files.
function edited(source, { file, diff }) {
  if (file !== "package.json") {
    const [, n, line] = diff.match(/@@ -(\d+),0 .* @@\n\+(.*)\n$/);
    const lines = source.split("\n");
    lines.splice(Number(n), 0, line);
    return lines.join("\n");
  }
  for (const [, key, old, replacement] of diff.matchAll(
    /@@ scripts\.(\w+) @@\n-(.*)\n(?:\+(.*)\n)?/g,
  )) {
    const pair = `"${key}": ${old}`;
    const parts = source.split(pair);
    if (parts.length !== 2) throw Error("Unexpected script");
    source = replacement
      ? parts.join(`"${key}": ${replacement}`)
      : parts[0] + parts[1].replace(/^,\s*/, "");
  }
  return source;
}

function matches(change, expected, flags) {
  return (
    change.file === expected.file &&
    change.diff === expected.diff &&
    (flags[0] !== "--build-input" ||
      (change.environmentInputs?.length === 1 && change.environmentInputs[0].name === flags[1]))
  );
}

export function assist(app, root, cwd, fix, before, expanded = false, candidate = false) {
  const approvals = [];
  for (const { flags, expected } of reviewedSteps(app.repo, expanded, candidate)) {
    // Before plan, even a write under .epsylon is an unauthorized edit.
    const initial = digest(before);
    if (!isDeepStrictEqual(snapshot(root), before)) throw Error("Stale source");
    const preview = fix(...flags);
    const id = preview.previewId;
    if (!isDeepStrictEqual(snapshot(root), before)) throw Error("Unexpected preview edits");
    if (!expected) {
      if (
        id !== undefined ||
        preview.diff !== undefined ||
        !["manual", "unchanged"].includes(preview.action)
      )
        throw Error("Unreviewed proposal");
      continue;
    }
    if (
      preview.action !== "preview" ||
      !matches(preview, expected, flags) ||
      typeof id !== "string" ||
      !/^[0-9a-f]{64}$/.test(id) ||
      approvals.some((a) => a.preview === id)
    )
      throw Error("Unexpected proposal");
    const file = join(cwd, expected.file);
    const path = relative(root, file);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!before.has(path) || !stat?.isFile() || stat.nlink !== 1)
      throw Error("Unexpected source edits");
    const text = edited(readFileSync(file, "utf8"), expected);
    const applied = fix(...flags, "--apply", id);
    if (
      applied.action !== "applied" ||
      applied.previewId !== id ||
      !matches(applied, expected, flags)
    )
      throw Error("Stale approval");
    const after = snapshot(root);
    const updated = lstatSync(file, { throwIfNoEntry: false });
    if (
      after.get(path) === before.get(path) ||
      updated?.mode !== stat.mode ||
      updated.nlink !== 1 ||
      !readFileSync(file).equals(Buffer.from(text))
    )
      throw Error("Unexpected source edits");
    const allowed = new Map(before);
    allowed.set(path, after.get(path));
    if (!isDeepStrictEqual(allowed, after)) throw Error("Unexpected source edits");
    approvals.push({
      file: expected.file,
      preview: id,
      applied: applied.previewId,
      ...(expanded
        ? { flags, path, diff: expected.diff, before: initial, after: digest(after) }
        : {}),
    });
    before = after;
  }
  return approvals;
}

export function followUp(app, root, cwd, fix, before = snapshot(root, cwd), candidate = false) {
  return assist(app, root, cwd, fix, before, true, candidate);
}
