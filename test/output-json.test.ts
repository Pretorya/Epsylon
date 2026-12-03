import { describe, expect, it } from "vitest";
import {
  EXIT_ERROR,
  EXIT_NOT_IMPLEMENTED,
  EXIT_SUCCESS,
  exitCodeForStatus,
  JSON_SCHEMA_VERSION,
  serializeJsonEnvelope,
  writeJsonEnvelope,
} from "../src/output/index.js";

describe("JSON envelope", () => {
  it("stamps schema version 1 and writes a single line", () => {
    const line = serializeJsonEnvelope({
      command: "plan",
      status: "not_implemented",
      errors: [],
    });

    expect(JSON_SCHEMA_VERSION).toBe(1);
    expect(line).toBe(
      `${JSON.stringify({
        schemaVersion: 1,
        command: "plan",
        status: "not_implemented",
        errors: [],
      })}\n`,
    );
    expect(line.trim().includes("\n")).toBe(false);
  });

  it("includes data on success and omits errors when absent", () => {
    const parsed = JSON.parse(
      serializeJsonEnvelope({
        command: "init",
        status: "success",
        data: { manifestPath: "epsylon.yaml" },
      }),
    );

    expect(parsed).toEqual({
      schemaVersion: 1,
      command: "init",
      status: "success",
      data: { manifestPath: "epsylon.yaml" },
    });
  });

  it("keeps an optional JSON pointer only when a path is set", () => {
    const parsed = JSON.parse(
      serializeJsonEnvelope({
        command: "init",
        status: "error",
        errors: [
          { code: "MANIFEST_INVALID", message: "version is required", path: "/version" },
          { code: "MANIFEST_INVALID", message: "stack is missing" },
        ],
      }),
    );

    expect(parsed.errors).toEqual([
      { code: "MANIFEST_INVALID", message: "version is required", path: "/version" },
      { code: "MANIFEST_INVALID", message: "stack is missing" },
    ]);
  });

  it("allows data and errors together when the status is partial", () => {
    const parsed = JSON.parse(
      serializeJsonEnvelope({
        command: "check",
        status: "partial",
        data: { manifestPath: "epsylon.yaml" },
        errors: [{ code: "MANIFEST_INVALID", message: "one field failed" }],
      }),
    );

    expect(parsed).toEqual({
      schemaVersion: 1,
      command: "check",
      status: "partial",
      data: { manifestPath: "epsylon.yaml" },
      errors: [{ code: "MANIFEST_INVALID", message: "one field failed" }],
    });
  });

  it("writes through the caller stream", () => {
    let stdout = "";
    writeJsonEnvelope(
      {
        writeOut: (text) => {
          stdout += text;
        },
      },
      { command: "deploy", status: "not_implemented", errors: [] },
    );
    expect(JSON.parse(stdout).command).toBe("deploy");
  });

  it("maps each status to its default exit code", () => {
    expect(exitCodeForStatus("success")).toBe(EXIT_SUCCESS);
    expect(exitCodeForStatus("error")).toBe(EXIT_ERROR);
    expect(exitCodeForStatus("partial")).toBe(EXIT_ERROR);
    expect(exitCodeForStatus("not_implemented")).toBe(EXIT_NOT_IMPLEMENTED);
    expect(EXIT_SUCCESS).toBe(0);
    expect(EXIT_ERROR).toBe(1);
    expect(EXIT_NOT_IMPLEMENTED).toBe(2);
  });
});
