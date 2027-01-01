import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Use the repository fixture, not the Accelerate demo's engine-free client.
// Skip install hooks so both generation steps start without downloaded engines.
export function engineControls({ work, out, builder, proxy, run, diagnose }) {
  const fixture = "test/fixtures/next-prisma";
  const cwd = join(work, "prisma-engine");
  mkdirSync(join(cwd, "prisma"), { recursive: true });
  for (const file of ["package.json", "package-lock.json", "prisma/schema.prisma"])
    copyFileSync(join(fixture, file), join(cwd, file));

  const rows = [];
  for (const network of ["none", "approved"]) {
    const path = join(out, `engine-${network}.log`);
    const log = openSync(path, "w");
    let build;
    try {
      const file = `FROM mirror.gcr.io/library/node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY prisma/schema.prisma ./prisma/schema.prisma
RUN ${network === "none" ? "--network=none " : ""}./node_modules/.bin/prisma generate && test -s node_modules/.prisma/client/libquery_engine-*.so.node
`;
      build = run(
        "docker",
        [
          "buildx",
          "build",
          "--builder",
          builder,
          "--progress=plain",
          "--output=type=cacheonly",
          "--build-arg",
          `HTTPS_PROXY=${proxy}`,
          "--build-arg",
          `HTTP_PROXY=${proxy}`,
          "-f",
          "-",
          cwd,
        ],
        { input: file, stdio: ["pipe", log, log], timeout: 300000 },
      ).status;
    } finally {
      closeSync(log);
    }
    const diagnostics = diagnose(cwd, path).map(({ artifact, stage, cause }) => ({
      artifact,
      stage,
      cause,
    }));
    rows.push({ network, build, diagnostics });
  }
  return {
    fixture,
    version: JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).devDependencies.prisma,
    rows,
  };
}
