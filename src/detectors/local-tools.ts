import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, parse, relative, sep } from "node:path";

/** Ignore relative PATH entries and project binaries, including npm's node_modules/.bin.
 * Never invoke a package manager: even --version can download a pinned release via Corepack. */
export function localExecutable(name: string, root: string): string | null {
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".com"] : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir) || dir.split(sep).includes("node_modules")) continue;
    for (const extension of extensions) {
      const file = join(dir, name + extension);
      try {
        accessSync(file, constants.X_OK);
        if (!statSync(file).isFile()) continue;
        const path = relative(existsSync(root) ? realpathSync(root) : root, realpathSync(file));
        if (path.startsWith(`..${sep}`) || isAbsolute(path)) return file;
      } catch {
        // Missing or inaccessible PATH entry.
      }
    }
  }
  return null;
}

/** Compose v2 is a Docker plugin. Its version command needs neither a daemon nor a project. */
export function hasCompose(docker: string): boolean {
  const { HOME, USERPROFILE, SystemRoot, DOCKER_CONFIG } = process.env;
  try {
    execFileSync(docker, ["compose", "version", "--short"], {
      cwd: parse(process.execPath).root,
      env: { HOME, USERPROFILE, SystemRoot, DOCKER_CONFIG },
      stdio: "ignore",
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}
