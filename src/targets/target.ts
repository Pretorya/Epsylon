/**
 * Deployment host. Coolify is the only MVP implementation; another host can
 * be added later without rewriting commands (ADR-0001).
 *
 * Inputs and result payloads are defined with `epsylon deploy`.
 */
export interface Target {
  validate(): Promise<void>;
  deploy(): Promise<void>;
  status(): Promise<void>;
}
