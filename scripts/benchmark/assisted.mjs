import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";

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
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (path === join(cwd, ".epsylon")) continue;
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
  return createHash("sha256")
    .update(JSON.stringify([...files].sort()))
    .digest("hex");
}

export function assist(app, root, cwd, fix, before) {
  const expected = proposal(app.repo);
  const approvals = [];
  for (const flags of [[], ["--migrations"]]) {
    // Keep the #275 approval set frozen. The conditional job has its own replay.
    if (app.repo === "vercel/chatbot" && flags.length) continue;
    const preview = fix(...flags);
    if (["manual", "unchanged"].includes(preview.action)) continue;
    if (!expected || approvals.length) throw Error("Unreviewed proposal");
    approvals.push(approve(root, cwd, fix, before, flags, expected, preview));
  }
  if (Boolean(expected) !== Boolean(approvals.length)) throw Error("Missing reviewed proposal");
  return approvals;
}

function approve(root, cwd, fix, before, flags, expected, preview = fix(...flags)) {
  if (
    preview.action !== "preview" ||
    (flags[0] === "--build-input" &&
      (preview.environmentInputs?.length !== 1 ||
        preview.environmentInputs[0].name !== flags[1])) ||
    preview.file !== expected.file ||
    preview.diff !== expected.diff ||
    !/^[0-9a-f]{64}$/.test(preview.previewId)
  )
    throw Error("Unexpected proposal");
  const applied = fix(...flags, "--apply", preview.previewId);
  if (
    applied.action !== "applied" ||
    applied.previewId !== preview.previewId ||
    applied.file !== preview.file ||
    applied.diff !== preview.diff
  )
    throw Error("Stale approval");
  const after = snapshot(root, cwd);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
    (k) => before.get(k) !== after.get(k),
  );
  if (changed.length !== 1 || changed[0] !== relative(root, join(cwd, expected.file)))
    throw Error("Unexpected source edits");
  return { file: preview.file, preview: preview.previewId, applied: applied.previewId };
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
export function followUp(app, root, cwd, fix) {
  const approvals = assist(app, root, cwd, fix, snapshot(root, cwd));
  function apply(flags, file, diff) {
    approvals.push(
      approve(root, cwd, fix, snapshot(root, cwd), flags, {
        file,
        diff: `--- a/${file}\n+++ b/${file}\n${diff}`,
      }),
    );
  }
  for (const [name, line] of settings[app.repo])
    apply(
      ["--build-input", name],
      "epsylon.yaml",
      `@@ -${line},0 +${line + 1},1 @@\n+      build: true\n`,
    );
  if (app.repo === "vercel/chatbot") {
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
  return approvals;
}
