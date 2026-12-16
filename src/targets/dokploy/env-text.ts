/**
 * A Dokploy application keeps its variables as one dotenv text. These functions change some
 * entries and leave everything else as it is (ADR-0012). Errors name lines and variables, never a
 * value.
 */

/**
 * The expression of the `dotenv` package, which Dokploy parses the text with: an entry is what
 * this matches, nothing else.
 */
const ENTRY =
  /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|\r?\n)/dgm;

interface Entry {
  name: string;
  value: string;
  /** From the first character of the name to the end of the value. */
  start: number;
  end: number;
}

export class EnvTextError extends Error {}

/** Names and values, as Dokploy reads them: the last entry of a name wins. */
export function readEnvText(text: string): Map<string, string> {
  return new Map(entries(text).map(({ name, value }) => [name, value]));
}

/**
 * `text` with `values` set: existing entries are replaced in place, new ones are added at the end.
 * Comments, order and every other entry stay. Returns `text` itself when nothing changes. Throws
 * {@link EnvTextError} when the text is ambiguous or a value cannot be written.
 */
export function mergeEnvText(text: string, values: ReadonlyMap<string, string>): string {
  const before = entries(text);
  const current = new Map(before.map((entry) => [entry.name, entry]));
  const expected = new Map(before.map(({ name, value }) => [name, value]));
  let next = text;
  const edits: { start: number; end: number; line: string }[] = [];
  const added: string[] = [];
  for (const [name, value] of values) {
    const entry = current.get(name);
    if (entry?.value === value) {
      continue;
    }
    const line = `${name}=${quote(name, value)}`;
    expected.set(name, value);
    if (entry === undefined) {
      added.push(line);
    } else {
      edits.push({ start: entry.start, end: entry.end, line });
    }
  }
  for (const { start, end, line } of edits.sort((a, b) => b.start - a.start)) {
    next = `${next.slice(0, start)}${line}${next.slice(end)}`;
  }
  if (added.length > 0) {
    const separator = next === "" || next.endsWith("\n") ? "" : "\n";
    next = `${next}${separator}${added.join("\n")}\n`;
  }
  // Read the result back: whatever the quoting, each name must hold what is expected.
  const after = readEnvText(next);
  for (const name of new Set([...expected.keys(), ...after.keys()])) {
    if (after.get(name) !== expected.get(name)) {
      throw new EnvTextError(`${name} cannot be written without changing another variable`);
    }
  }
  return next;
}

function entries(text: string): Entry[] {
  const found: Entry[] = [];
  let position = 0;
  for (const match of text.matchAll(ENTRY)) {
    requireOnlyComments(text, position, match.index);
    position = match.index + match[0].length;
    const name = match[1] ?? "";
    const [start, nameEnd] = match.indices?.[1] ?? [match.index, match.index];
    const raw = match[2];
    if (raw !== undefined && isUnclosed(raw.trim())) {
      throw new EnvTextError(`line ${lineOf(text, start)}: a quote is not closed`);
    }
    const end = match.indices?.[2]?.[1] ?? nameEnd + separatorLength(text.slice(nameEnd));
    found.push({ name, value: unquote(raw ?? ""), start, end });
  }
  requireOnlyComments(text, position, text.length);
  return found;
}

/** Dokploy ignores a line it cannot read. Epsylon stops instead: it may be a variable. */
function requireOnlyComments(text: string, from: number, to: number): void {
  let offset = from;
  for (const line of text.slice(from, to).split("\n")) {
    const content = line.trim();
    if (content !== "" && !content.startsWith("#")) {
      throw new EnvTextError(`line ${lineOf(text, offset)}: expected NAME=value`);
    }
    offset += line.length + 1;
  }
}

function lineOf(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length;
}

function separatorLength(rest: string): number {
  return /^\s*[=:]/.exec(rest)?.[0].length ?? 0;
}

function isUnclosed(value: string): boolean {
  const first = value[0];
  return (
    (first === "'" || first === '"' || first === "`") &&
    (value.length < 2 || !value.endsWith(first))
  );
}

/** Same steps as `dotenv`. */
function unquote(raw: string): string {
  const trimmed = raw.trim();
  const value = trimmed.replace(/^(['"`])([\s\S]*)\1$/gm, "$2");
  return trimmed.startsWith('"') ? value.replace(/\\n/g, "\n").replace(/\\r/g, "\r") : value;
}

function quote(name: string, value: string): string {
  const candidates = [
    ...(/^[\w./:@%+,=-]+$/.test(value) ? [value] : []),
    `'${value}'`,
    `\`${value}\``,
    `"${value}"`,
  ];
  for (const candidate of candidates) {
    const [entry, ...others] = tryEntries(`${name}=${candidate}\n`);
    if (entry?.name === name && entry.value === value && others.length === 0) {
      return candidate;
    }
  }
  throw new EnvTextError(`${name} holds quotes that a dotenv text cannot keep together`);
}

function tryEntries(text: string): Entry[] {
  try {
    return entries(text);
  } catch {
    return [];
  }
}
