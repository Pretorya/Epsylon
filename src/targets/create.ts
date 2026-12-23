import { manifestHost } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import type { Clock } from "./clock.js";
import { CoolifyTarget } from "./coolify/index.js";
import { DokployTarget } from "./dokploy/index.js";
import type { Target } from "./target.js";

export interface CreateTargetOptions {
  /** Tests pass a fake one, so they never reach the network. */
  fetch?: typeof fetch | undefined;
  /** For a host that has to be polled during `deploy`. */
  clock?: Clock | undefined;
}

/** The target for the manifest's host. The only place that chooses an implementation (ADR-0012). */
export function createTarget(manifest: ManifestV1, options: CreateTargetOptions = {}): Target {
  const { id } = manifestHost(manifest);
  const fetchOption = options.fetch === undefined ? {} : { fetch: options.fetch };
  switch (id) {
    case "coolify":
      return new CoolifyTarget(fetchOption);
    case "dokploy":
      return new DokployTarget({
        ...fetchOption,
        ...(options.clock === undefined ? {} : { clock: options.clock }),
      });
  }
}
