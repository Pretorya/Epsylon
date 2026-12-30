import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  linkSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inspectNextConfig } from "../detectors/next-config.js";
import { detectStack, workspaceApps } from "../detectors/stack.js";
import type { ProgramIO } from "../io.js";
import { EXIT_ERROR, EXIT_SUCCESS, writeJsonEnvelope } from "../output/json.js";

type Inspection = ReturnType<typeof inspectNextConfig>;

export function nextConfigMessage(file: string, finding: Inspection["findings"][number]) {
  const { setting, state, evidence, remedy } = finding;
  return `${file} - ${setting} ${state}. ${evidence} ${remedy}`;
}

// Print only generated text. A compact object can put secrets on the very
// line we split, so represent unchanged source fragments with placeholders.
function edit({ config, findings, up }: Inspection) {
  const { source, file, offset, commonJS } = config;
  const eol = source?.includes("\r\n") ? "\r\n" : "\n";
  const additions: string[] = [];
  let header = "";
  for (const finding of findings) {
    if (finding.state !== "missing") continue;
    if (finding.setting === "output") additions.push('  output: "standalone",');
    else if (finding.setting !== "outputFileTracingRoot") return;
    else if (commonJS)
      additions.push(`  outputFileTracingRoot: require("node:path").resolve(__dirname, "${up}"),`);
    else {
      if (config.directives || (source && /epsylonResolve|^\uFEFF/.test(source))) return;
      header = 'import { resolve as epsylonResolve } from "node:path";';
      const base = file.endsWith(".ts") ? "__dirname" : "import.meta.dirname";
      additions.push(`  outputFileTracingRoot: epsylonResolve(${base}, "${up}"),`);
    }
  }
  if (source === undefined) {
    const lines = [...(header ? [header] : []), "export default {", ...additions, "};"];
    return {
      text: lines.join(eol) + eol,
      diff:
        `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n` +
        lines.map((l) => `+${l}\n`).join(""),
    };
  }
  if (offset === undefined) return;
  const prefix = source.slice(0, offset);
  const suffix = source.slice(offset);
  const line = prefix.split("\n").length;
  const shift = header ? 1 : 0;
  let diff = `--- a/${file}\n+++ b/${file}\n`;
  if (header) diff += `@@ -0,0 +1,1 @@\n+${header}\n`;
  const inserted = additions.map((l) => `+${l}\n`).join("");
  const compact = !suffix.startsWith(eol);
  if (compact) {
    const left = prefix.slice(prefix.lastIndexOf("\n") + 1);
    const right = suffix.split(/\r?\n/, 1)[0] ?? "";
    const before = /^(?:export default|module\.exports\s*=)\s*\{$/.test(left)
      ? left
      : "[unchanged] {";
    const after = /^\s*\};?$/.test(right) ? right : "[unchanged]";
    diff += `@@ -${line},1 +${line + shift},${additions.length + 2} @@\n-${before}${after}\n+${before}\n${inserted}+${after}\n`;
  } else diff += `@@ -${line},0 +${line + shift + 1},${additions.length} @@\n${inserted}`;
  const text =
    (header ? header + eol : "") +
    prefix +
    eol +
    additions.join(eol) +
    (compact ? eol : "") +
    suffix;
  return { text, diff };
}

function preview(cwd: string) {
  if (workspaceApps(cwd).length) throw Error();
  detectStack(cwd, undefined, null);
  return proposeNextConfig(cwd, inspectNextConfig(cwd));
}

export function proposeNextConfig(cwd: string, inspection: Inspection, inputs?: string[]) {
  const { config, findings } = inspection;
  const reason = findings
    .filter((f) => f.state !== "compatible")
    .map((f) => nextConfigMessage(config.file, f))
    .join(" ");
  if (findings.some((f) => f.state === "incompatible" || f.state === "indeterminate"))
    return { kind: "manual" as const, file: config.file, reason };
  if (!reason) return { kind: "unchanged" as const, file: config.file };
  const change = edit(inspection);
  if (!change)
    return {
      kind: "manual" as const,
      file: config.file,
      reason:
        "Review outputFileTracingRoot manually and resolve it to the absolute workspace root.",
    };
  // Preserve the init --fix-next ID contract. A fix approval also covers app selection.
  const state = inputs ? ["fix/v1", cwd, inputs, config, change] : [cwd, config, change.text];
  const id = createHash("sha256")
    .update(JSON.stringify(state))
    .digest("hex")
    .slice(0, inputs ? 64 : 16);
  return { kind: "edit" as const, file: config.file, mode: config.mode, reason, id, ...change };
}

type Proposal = ReturnType<typeof proposeNextConfig>;

export function applyNextConfig(
  cwd: string,
  change: Extract<Proposal, { kind: "edit" }>,
  refresh: () => Proposal,
) {
  const path = join(cwd, change.file);
  const temp = join(cwd, `.epsylon-next-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, change.text);
      if (change.mode !== undefined) fchmodSync(fd, change.mode);
    } finally {
      closeSync(fd);
    }
    const fresh = refresh();
    if (fresh.kind !== "edit" || fresh.id !== change.id) throw Error();
    if (change.mode === undefined) linkSync(temp, path);
    else renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function runNextConfig(
  cwd: string,
  json: boolean,
  applyId: string | undefined,
  io: ProgramIO,
) {
  function fail(message: string) {
    if (json)
      writeJsonEnvelope(io, {
        command: "init",
        status: "error",
        errors: [{ code: "NEXT_CONFIG_FAILED", message }],
      });
    else io.writeErr(`${message}\n`);
    return EXIT_ERROR;
  }
  try {
    const change = preview(cwd);
    if (change.kind === "manual") return fail(change.reason);
    if (change.kind === "edit" && applyId !== undefined) {
      if (change.id !== applyId)
        return fail("Preview mismatch. Review a fresh epsylon init --fix-next diff.");
      applyNextConfig(cwd, change, () => preview(cwd));
    }
    const action =
      change.kind === "unchanged" ? "unchanged" : applyId === undefined ? "preview" : "applied";
    if (json)
      writeJsonEnvelope(io, {
        command: "init",
        status: "success",
        data: {
          file: change.file,
          action,
          ...(change.kind === "edit" ? { diff: change.diff, previewId: change.id } : {}),
        },
      });
    else if (change.kind === "edit" && action === "preview")
      io.writeOut(
        `${change.diff}Review this diff. To apply in the same app directory, repeat with --apply ${change.id}\n`,
      );
    else io.writeOut(`${change.file} ${action}.\n`);
    return EXIT_SUCCESS;
  } catch {
    return fail(
      "Cannot safely prepare or apply this edit. Select a Next.js app with --cwd, check permissions and preview again.",
    );
  }
}
