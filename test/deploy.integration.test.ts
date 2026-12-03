import { describe, expect, it } from "vitest";
import { CoolifyClient } from "../src/targets/coolify/index.js";

/**
 * Hits a real Coolify only when a person opts in.
 * Set EPSYLON_COOLIFY_INTEGRATION=1, COOLIFY_URL, and COOLIFY_TOKEN.
 * The test lists projects. It does not create a service.
 */
const token = process.env.COOLIFY_TOKEN;
const apiUrl = process.env.COOLIFY_URL;
const enabled =
  process.env.EPSYLON_COOLIFY_INTEGRATION === "1" &&
  token !== undefined &&
  token !== "" &&
  apiUrl !== undefined &&
  apiUrl !== "";

describe.skipIf(!enabled)("Coolify API integration", () => {
  it("lists projects with the configured token", async () => {
    if (token === undefined || apiUrl === undefined) {
      throw new Error("COOLIFY_TOKEN and COOLIFY_URL are required");
    }
    const client = new CoolifyClient({ apiUrl, token });
    const projects = await client.listProjects();
    expect(Array.isArray(projects)).toBe(true);
  });
});
