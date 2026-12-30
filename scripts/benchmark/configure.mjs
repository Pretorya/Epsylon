import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Read once before any builds so a long replay cannot pick up a changed file.
export function reviewedLock(path) {
  const lock = readFileSync(path);
  if (
    createHash("sha256").update(lock).digest("hex") !==
    "90f5e2857d65f70af5beff5ce4df90f3e32050d14ff46282f5954f682fb1d90e"
  )
    throw Error("Review the ixartz npm lock before replaying the comparison");
  return lock;
}

// Exact edits to the pinned sources. Abort on drift instead of silently omitting a step.
export function configure({ repo }, cwd, manifest, comparison) {
  const adjustments = [];
  const edit = (file, from, to) => {
    const path = join(cwd, file);
    const original = readFileSync(path, "utf8");
    if (original.split(from).length !== 2) throw Error(`Unexpected ${file} in ${repo}`);
    writeFileSync(path, original.replace(from, to));
  };
  const secrets = (...names) => {
    for (const name of names) {
      let variable = manifest.environment.variables.find((v) => v.name === name);
      if (!variable) {
        variable = { name };
        manifest.environment.variables.push(variable);
      }
      Object.assign(variable, { secret: true, build: true, required: true });
    }
    adjustments.push(`Synthetic build inputs: ${names.join(", ")}`);
  };
  const standalone = (file = "next.config.ts", key = "const nextConfig: NextConfig = {") => {
    if (comparison?.applied) return;
    edit(file, key, `${key}\n  output: "standalone",`);
    adjustments.push(`Enable standalone output in ${file}`);
  };
  switch (repo) {
    case "nextjs/saas-starter":
      standalone();
      edit(
        "app/(dashboard)/pricing/page.tsx",
        "export const revalidate = 3600;",
        "export const dynamic = 'force-dynamic';",
      );
      adjustments.push("Fetch Stripe pricing at request time");
      secrets("POSTGRES_URL", "STRIPE_SECRET_KEY");
      break;
    case "vercel/chatbot":
      standalone();
      edit("package.json", "tsx lib/db/migrate && next build", "next build");
      // The pinned Drizzle config uses the same folder and POSTGRES_URL as the conditional wrapper.
      manifest.database.migrations = "drizzle";
      adjustments.push(
        "Replace the conditional build hook with a separate drizzle-kit migrate job",
      );
      break;
    case "ixartz/Next-js-Boilerplate":
      standalone("next.config.ts", "const baseConfig: NextConfig = {");
      edit("package.json", "run-s db:migrate build:next", "next build");
      adjustments.push("Move drizzle-kit migrate to the detected migration job");
      if (comparison) {
        writeFileSync(join(cwd, "package-lock.json"), comparison.lock);
        adjustments.push(
          "Refresh the npm lock for Next 16.5.0 with scripts disabled, keep npm ci",
          "Use synthetic Clerk publishable key and info logging",
        );
        secrets("CLERK_SECRET_KEY", "DATABASE_URL");
      }
      break;
    case "spliit-app/spliit":
      edit("package.json", '"postinstall": "prisma migrate deploy && prisma generate",', "");
      edit("package.json", '"build": "next build"', '"build": "prisma generate && next build"');
      edit(
        "prisma.config.ts",
        "process.env.POSTGRES_PRISMA_URL ??",
        "process.env.POSTGRES_PRISMA_URL ?? process.env.DATABASE_URL ??",
      );
      adjustments.push(
        "Move migrate deploy to the Prisma job with DATABASE_URL fallback and generate the custom client before next build",
      );
      secrets("POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING");
      break;
    case "prisma/nextjs-prisma-postgres-demo":
      standalone();
      if (!comparison?.restricted) {
        edit("package.json", '"build": "next build"', '"build": "NODE_USE_ENV_PROXY=1 next build"');
        adjustments.push("Use the dependency proxy for Node fetch during next build");
      }
      for (const path of ["app/page.tsx", "app/posts/page.tsx"])
        edit(
          path,
          "export default async function",
          "export const dynamic = 'force-dynamic';\nexport default async function",
        );
      adjustments.push("Render / and /posts at request time. Accelerate still required at runtime");
      break;
    case "umami-software/umami":
      edit(
        "package.json",
        "check:env build:db check:db build:tracker",
        "check:env build:db build:tracker",
      );
      adjustments.push(
        "Replace check:db in build with a separate Prisma migrate deploy job. Omit optional GeoLite download",
      );
      secrets("DATABASE_URL", "SKIP_BUILD_GEO");
      break;
    case "boxyhq/saas-starter-kit":
      adjustments.push("Keep the db push blocker pending schema review");
      break;
    case "mickasmt/next-saas-stripe-starter":
      standalone();
      break;
    case "lukevella/rallly":
      edit(
        "next.config.ts",
        "const nextConfig: NextConfig = {",
        'const nextConfig: NextConfig = {\n  outputFileTracingRoot: path.resolve(process.cwd(), "../.."),',
      );
      manifest.database.migrations = [
        "pnpm",
        "--filter",
        "@rallly/database",
        "exec",
        "prisma",
        "migrate",
        "deploy",
      ];
      adjustments.push(
        "Trace from workspace root. Enable self-hosting and use a bare cookie domain. Preserve vercel.json db:deploy as a separate workspace job",
      );
      secrets("DATABASE_URL", "SECRET_PASSWORD", "SUPPORT_EMAIL");
      break;
    case "shadcn-ui/taxonomy":
      standalone("next.config.mjs", "const nextConfig = {");
      secrets(
        ...manifest.environment.variables
          .map((v) => v.name)
          .filter((name) => !name.startsWith("NEXT_PUBLIC_")),
      );
      break;
    default:
      throw Error("Unknown sample");
  }
  return adjustments;
}

export function inputs(app, manifest, mode, comparison) {
  const values = {};
  for (const { name, secret, build } of manifest.environment.variables) {
    if (name.startsWith("NEXT_PUBLIC_") && !secret) values[name] = "https://example.invalid";
    if (build) {
      values.EPSYLON_BUILD_ID = "benchmark";
      if (name.includes("DATABASE_URL") || name.startsWith("POSTGRES_"))
        values[name] =
          app.repo === "shadcn-ui/taxonomy"
            ? "mysql://127.0.0.1/bench"
            : "postgresql://127.0.0.1/bench";
      else if (name === "SUPPORT_EMAIL" || name === "SMTP_FROM")
        values[name] = "bench@example.invalid";
      else if (name === "NEXTAUTH_URL") values[name] = "https://example.invalid";
      else if (name === "SKIP_BUILD_GEO") values[name] = "1";
      else values[name] = randomBytes(24).toString("hex");
    }
  }
  if (mode === "configured" && app.root) {
    values.NEXT_PUBLIC_SELF_HOSTED = "true";
    values.NEXT_PUBLIC_COOKIE_DOMAIN = "example.invalid";
  }
  if (comparison && mode === "configured" && app.repo === "ixartz/Next-js-Boilerplate") {
    values.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from("clerk.example.invalid$").toString("base64")}`;
    values.NEXT_PUBLIC_LOGGING_LEVEL = "info";
  }
  return values;
}
