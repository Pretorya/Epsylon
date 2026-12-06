import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** The `package.json` version, from the source tree and from `dist/`. */
export const EPSYLON_VERSION = (require("../package.json") as { version: string }).version;
