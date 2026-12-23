import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { kvUrlNames } from "./generators/docker.js";
import { HOST_CREDENTIAL_VARIABLES } from "./manifest/host.js";
import type { ManifestV1 } from "./manifest/schema.js";
import { DeployPrerequisiteError } from "./targets/errors.js";
import { connectionVariableNames } from "./targets/postgres.js";

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse a dotenv file: `KEY=value`, optional `export `, `#` comments, single quotes (literal),
 * double quotes (`\n`, `\r`, `\t`, `\"`, `\\` escapes), and quoted values over several lines,
 * as `vercel env pull` writes them. A later key wins. Errors name the line, never a value.
 */
export function parseDotenv(text: string, source: string): Map<string, string> {
  const values = new Map<string, string>();
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = (lines[index] ?? "").trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const assignment = line.replace(/^export\s+/, "");
    const equals = assignment.indexOf("=");
    if (equals === -1) {
      throw envFileError(source, lineNumber, "expected KEY=value");
    }
    const key = assignment.slice(0, equals).trim();
    if (!KEY.test(key)) {
      throw envFileError(source, lineNumber, "the name must be letters, digits and _");
    }
    let rest = assignment.slice(equals + 1).trimStart();
    const quote = rest[0];
    if (quote !== '"' && quote !== "'") {
      values.set(key, rest.replace(/\s+#.*$/, "").trim());
      continue;
    }
    // Quoted: read until the closing quote, across lines if needed.
    rest = rest.slice(1);
    let raw = "";
    let closed = false;
    let end = index;
    for (;;) {
      const close = closingQuote(rest, quote);
      if (close !== -1) {
        raw += rest.slice(0, close);
        const after = rest.slice(close + 1).trim();
        if (after !== "" && !after.startsWith("#")) {
          throw envFileError(source, end + 1, "unexpected text after the closing quote");
        }
        closed = true;
        break;
      }
      raw += `${rest}\n`;
      end += 1;
      if (end >= lines.length) {
        break;
      }
      rest = lines[end] ?? "";
    }
    if (!closed) {
      throw envFileError(source, lineNumber, `the ${quote} quote is not closed`);
    }
    values.set(key, quote === '"' ? unescapeDouble(raw) : raw);
    index = end;
  }
  return values;
}

function closingQuote(text: string, quote: string): number {
  for (let i = 0; i < text.length; i += 1) {
    if (quote === '"' && text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === quote) {
      return i;
    }
  }
  return -1;
}

function unescapeDouble(raw: string): string {
  return raw.replace(/\\([nrt"\\$])/g, (_match, char: string) => {
    switch (char) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      default:
        return char;
    }
  });
}

function envFileError(source: string, line: number, reason: string): DeployPrerequisiteError {
  return new DeployPrerequisiteError(`${source}:${line}: ${reason}.`);
}

export interface EnvFileValues {
  /** Values for names `deploy` sends, ready to merge under the process environment. */
  values: Record<string, string>;
  /** Names taken from the file, sorted. */
  used: string[];
  /** Names in the file that `deploy` does not send, sorted. Their values are dropped. */
  ignored: string[];
  /**
   * Connection variables in the file that `deploy` or the generated Compose file set themselves:
   * the standalone Postgres (ADR-0011) and the Valkey service (#141). Sorted; their values (usually
   * the old services') are dropped.
   */
  setByDeploy: string[];
  /** True when git tracks the file, so its values may already be in the repository. */
  trackedByGit: boolean;
}

/**
 * Read `--env-file`. Only the manifest's variables are kept; everything else, the
 * host's own settings included, is ignored. With Postgres, the connection variables are dropped too: a file from
 * `vercel env pull` holds the old database's URL, and `deploy` sets its own (ADR-0011).
 */
export function readEnvFile(
  path: string,
  displayName: string,
  manifest: ManifestV1,
): EnvFileValues {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    throw new DeployPrerequisiteError(`Cannot read --env-file ${displayName} (${code}).`);
  }
  const parsed = parseDotenv(text, displayName);
  const allowed = new Set(
    manifest.environment.variables
      .map((variable) => variable.name)
      .filter((name) => !HOST_CREDENTIAL_VARIABLES.includes(name)),
  );
  const managed = new Set([
    ...(manifest.database.postgres.detected ? connectionVariableNames(manifest) : []),
    // Valkey URLs from the generated Compose file (#141); the file holds Upstash's.
    ...kvUrlNames(manifest),
  ]);
  const values: Record<string, string> = {};
  const used: string[] = [];
  const ignored: string[] = [];
  const setByDeploy: string[] = [];
  for (const [name, value] of parsed) {
    if (managed.has(name)) {
      setByDeploy.push(name);
    } else if (allowed.has(name)) {
      values[name] = value;
      used.push(name);
    } else {
      ignored.push(name);
    }
  }
  return {
    values,
    used: used.sort(),
    ignored: ignored.sort(),
    setByDeploy: setByDeploy.sort(),
    trackedByGit: isTrackedByGit(path),
  };
}

/**
 * Merge file values under the process environment: a non-empty process value wins, and an empty
 * one counts as unset, as it does for required variables.
 */
export function mergeEnv(
  env: NodeJS.ProcessEnv,
  fileValues: Record<string, string>,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env };
  for (const [name, value] of Object.entries(fileValues)) {
    const current = env[name];
    if (current === undefined || current === "") {
      merged[name] = value;
    }
  }
  return merged;
}

function isTrackedByGit(path: string): boolean {
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", "--", basename(path)], {
      cwd: dirname(path),
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}
