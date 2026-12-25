import { resolve } from "node:path";

export default {
  output: "standalone",
  outputFileTracingRoot: resolve(import.meta.dirname, "../.."),
};
