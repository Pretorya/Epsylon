import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NpmImageError, runNpm } from "../src/local/npm-repair.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: spawn }));

const inputs = { pkg: "private-manifest", lock: "private-lock", node: "24", npm: "11.21.3" };
const socket = { status: 0, stdout: "unix:///var/run/docker.sock\n" };

beforeEach(() => {
  spawn.mockReset();
  vi.stubEnv("DOCKER_CONTEXT", "test");
  vi.stubEnv("DOCKER_HOST", undefined);
  vi.stubEnv("EPSYLON_NPM_IMAGE", undefined);
  vi.stubEnv("NPM_TOKEN", "private-token");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

it.each(["resolve", "verify"] as const)(
  "isolates %s from the checkout, credentials and other npm runs",
  (stage) => {
    const result = { version: inputs.npm, lock: "candidate" };
    spawn
      .mockReturnValueOnce(socket)
      .mockReturnValueOnce({ status: 0, stdout: JSON.stringify(result) });
    expect(runNpm(inputs, stage)).toEqual(result);
    const [cmd, args, options] = spawn.mock.calls[1] ?? [];
    expect(cmd).toBe("docker");
    expect(args).toEqual(
      expect.arrayContaining([
        "run",
        "--rm",
        "--pull=never",
        "--read-only",
        "--tmpfs",
        "--cap-drop=ALL",
        "node:24-alpine",
        "-i",
      ]),
    );
    expect(args.join(" ")).not.toMatch(/private-|--volume|--mount/);
    expect(args.at(-1)).toContain("--ignore-scripts");
    expect(JSON.parse(options.input)).toEqual({
      pkg: inputs.pkg,
      lock: inputs.lock,
      node: inputs.node,
      stage,
      version: inputs.npm,
    });
    expect(options.env.DOCKER_HOST).toBe(socket.stdout.trim());
    expect(options.env.DOCKER_CONTEXT).toBeUndefined();
    expect(options.env.NPM_TOKEN).toBeUndefined();
  },
);

it("refuses a remote socket or unsafe image reference before sending any files", () => {
  spawn.mockReturnValueOnce({ status: 0, stdout: "ssh://remote" });
  expect(() => runNpm(inputs, "resolve")).toThrow(NpmImageError);
  vi.stubEnv("EPSYLON_NPM_IMAGE", "--privileged/node");
  expect(() => runNpm(inputs, "resolve")).toThrow(NpmImageError);
  vi.stubEnv("EPSYLON_NPM_IMAGE", "node:24");
  vi.stubEnv("DOCKER_HOST", "tcp://remote");
  expect(() => runNpm(inputs, "resolve")).toThrow(NpmImageError);
  expect(spawn).toHaveBeenCalledTimes(1);
});

it.each([0, 2, 3, 125])("rejects tool drift or container failure (%i)", (status) => {
  spawn.mockReturnValueOnce(socket).mockReturnValueOnce({
    status,
    stdout: JSON.stringify({ version: "10.5.0", lock: "private-lock" }),
    stderr: "private-output",
  });
  expect(() => runNpm(inputs, "verify")).toThrow(status === 3 ? Error : NpmImageError);
});
