import { randomUUID } from "node:crypto";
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

export function applyReviewedEdit(
  cwd: string,
  change: { file: string; id: string; text: string; mode: number | undefined },
  refresh: () => { kind: "edit"; id: string } | { kind: "manual" | "unchanged" },
) {
  const path = join(cwd, change.file);
  const temp = join(cwd, `.epsylon-fix-${randomUUID()}.tmp`);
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
