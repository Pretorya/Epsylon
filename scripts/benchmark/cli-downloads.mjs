import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { digest, snapshot } from "./assisted.mjs";
import { configure } from "./configure.mjs";

// Select the isolated builder and the benchmark's explicit base image mirror.
// Capture the temporary Dockerfile before --auto removes it. Leave stdin,
// mounts, target and tags intact. Only artifact controls force a cold cache.
export function driver(work, builder, proxy, log, restricted, capture) {
  const bin = join(work, "bin");
  mkdirSync(bin, { recursive: true });
  const real = process.env.PATH;
  const file = join(bin, "docker");
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    file,
    `#!/bin/bash
export PATH=${quote(real)}
if [ "$1" != build ]; then exec docker "$@"; fi
shift
${
  capture
    ? `set -e
args=("$@")
for i in "\${!args[@]}"; do
  if [[ \${args[i]} == --file ]]; then
    file=\${args[i+1]}
    cp -- "$file" ${quote(capture)}
    base=$(awk '/^FROM node:[0-9]+-alpine AS base$/ {print $2}' "$file")
    [[ $base =~ ^node:[0-9]+-alpine$ ]]
  elif [[ \${args[i]} == --tag ]]; then
    printf '%s\\n' "\${args[i+1]}" >> ${quote(join(work, "automatic-tags"))}
  fi
done
[[ -n $base ]]`
    : "base=node:22-alpine"
}
${restricted ? `export HTTP_PROXY=${quote(proxy)} HTTPS_PROXY=${quote(proxy)}` : ""}
exec docker buildx build --builder ${quote(builder)} --load \\
 --build-context "$base=docker-image://mirror.gcr.io/library/$base" \\
 ${restricted && !capture ? "--no-cache" : ""} ${restricted ? "--build-arg HTTP_PROXY --build-arg HTTPS_PROXY" : ""} "$@" 2> >(tee ${quote(log)} >&2)
`,
    { mode: 0o700 },
  );
  return `${bin}:${real}`;
}

export function cliDownloads({ apps, work, out, proxy, builder, env, checkout, run }) {
  const app = apps.find((a) => a.repo === "prisma/nextjs-prisma-postgres-demo");
  if (app?.sha !== "46c82a2d42053ca6d65608263bd3f9b6a06b9f3b") throw Error("Review demo pin");
  const rows = [];
  for (const artifact of ["swc", "prisma-engine"]) {
    const cwd = join(work, artifact);
    if (artifact === "swc") checkout(app, cwd);
    else {
      mkdirSync(cwd);
      for (const path of ["package.json", "package-lock.json", "app", "prisma", "next.config.mjs"])
        cpSync(join("test/fixtures/next-prisma", path), join(cwd, path), { recursive: true });
    }
    const original = snapshot(cwd, cwd);
    function cli(command, extra = {}, args = []) {
      const step = run(
        process.execPath,
        [resolve("dist/cli.js"), command, "--cwd", cwd, "--json", ...args],
        { env: { ...env, ...extra }, timeout: 1000000 },
      );
      const result = JSON.parse(step.stdout);
      if (
        ![0, 1].includes(step.status) ||
        result.command !== command ||
        (!result.data && command !== "build")
      )
        throw Error("Unexpected CLI output");
      return result;
    }
    cli("init");
    // Match the existing demo control. Isolate SWC from live Accelerate reads.
    if (artifact === "swc") configure(app, cwd, {}, { restricted: true });
    cli("plan");
    const prepared = snapshot(cwd, cwd);
    for (const file of ["package.json", "package-lock.json"])
      if (!original.has(file) || original.get(file) !== prepared.get(file))
        throw Error("Changed install input");
    const dockerfile = join(cwd, ".epsylon/Dockerfile");
    const planned = readFileSync(dockerfile, "utf8");
    for (const variant of [
      "restricted",
      "approved",
      ...(artifact === "swc" ? ["unavailable"] : []),
    ]) {
      const log = join(out, `${artifact}-${variant}.log`);
      const restricted = variant === "restricted";
      const address = variant === "unavailable" ? "http://127.0.0.1:1" : proxy;
      const path = driver(
        work,
        builder,
        artifact === "swc" ? proxy : proxy.replace(/:3128$/, ":3129"),
        log,
        restricted,
      );
      const engineRequests = () => {
        const marker = restricted ? "engine-denied" : "engine-connect";
        return run("docker", ["logs", `${builder}-proxy`])
          .stdout.split("\n")
          .filter((line) => line === marker).length;
      };
      const before = artifact === "prisma-engine" ? engineRequests() : 0;
      process.stdout.write(`${artifact} ${variant}\n`);
      const result = cli(
        "build",
        { PATH: path, ...(restricted ? {} : { EPSYLON_ARTIFACT_PROXY: address }) },
        ["--timeout", "900", ...(restricted ? [] : ["--artifact-proxy"])],
      );
      const tag = result.data?.image?.tag;
      try {
        const output = readFileSync(log, "utf8");
        const findings = (result.data?.artifactDiagnostics ?? []).map(
          ({ artifact, stage, cause }) => ({ artifact, stage, cause }),
        );
        const requested =
          artifact === "swc"
            ? /downloading (?:@next\/)?swc/i.test(output)
            : /prisma generate/i.test(output) && engineRequests() > before;
        const row = {
          artifact,
          variant,
          status: result.status,
          requested,
          findings,
          error: result.errors?.[0]?.code,
        };
        if (tag) {
          for (const args of [
            ["image", "inspect", "--format", "{{json .Config.Env}}", tag],
            ["history", "--no-trunc", tag],
          ]) {
            const check = run("docker", args);
            if (
              check.status !== 0 ||
              check.stdout.includes(address) ||
              check.stdout.includes("NODE_USE_ENV_PROXY=1")
            )
              throw Error("Unexpected runtime proxy");
          }
        }
        if (
          (!restricted && output.includes(address)) ||
          JSON.stringify(result).includes(address) ||
          digest(snapshot(cwd, cwd)) !== digest(prepared) ||
          planned !== readFileSync(dockerfile, "utf8")
        )
          throw Error("Unexpected output or source change");
        rows.push(row);
        writeFileSync(
          join(out, "cli-downloads.json"),
          JSON.stringify({ sha: app.sha, rows }, null, 2),
        );
        if (
          variant === "approved"
            ? !tag || result.status !== "success" || !requested
            : result.status !== "error" ||
              row.error !== "BUILD_FAILED" ||
              (restricted
                ? !requested ||
                  !findings.some((d) => d.artifact === artifact && d.cause === "network")
                : !result.errors[0].message.includes("proxy is reachable"))
        )
          process.exitCode = 1;
      } finally {
        if (
          tag &&
          /^epsylon-[a-f0-9-]+:runner$/.test(tag) &&
          run("docker", ["image", "rm", tag], { timeout: 60000 }).status !== 0
        )
          process.exitCode = 1;
      }
    }
  }
}
