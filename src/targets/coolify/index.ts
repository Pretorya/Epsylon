/**
 * Coolify API v4 client and `CoolifyTarget` (ADR-0001).
 * The HTTP API is `/api/v1` on a Coolify v4 instance.
 * Source path: `docs/spikes/coolify-build-context.md`.
 */
export { CoolifyClient } from "./client.js";
export { coolifyApiRoot, publicHttpsUrl } from "./inputs.js";
export type { CoolifyTargetOptions } from "./target.js";
export { CoolifyTarget } from "./target.js";
