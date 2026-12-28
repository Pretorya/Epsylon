import { parse } from "@babel/parser";

/** Inspect project code without executing it or exposing literals in syntax errors. */
export function parseSource(path: string, text: string) {
  try {
    return parse(text, {
      sourceType: "unambiguous",
      plugins: ["typescript", ...(/\.([jt]sx|js)$/.test(path) ? ["jsx" as const] : [])],
    });
  } catch {
    return undefined;
  }
}
