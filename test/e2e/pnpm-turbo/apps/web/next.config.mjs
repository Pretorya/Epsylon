import { resolve } from "node:path";

export default {
  transpilePackages: ["@example/database"],
  output: "standalone",
  outputFileTracingRoot: resolve(import.meta.dirname, "../.."),
};
