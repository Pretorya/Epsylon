import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Include new paths and same-content rewrites in the dry-run regression check. */
export function projectFiles(cwd: string) {
  return readdirSync(cwd, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(cwd, name);
      const stat = statSync(path, { bigint: true });
      return [name, stat.mtimeNs, stat.isFile() ? readFileSync(path, "utf8") : null];
    });
}
