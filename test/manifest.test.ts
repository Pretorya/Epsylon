import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { coolifyBlock } from "../src/manifest/host.js";
import type { ManifestV1 } from "../src/manifest/index.js";
import {
  MANIFEST_FILENAME,
  MANIFEST_INVALID,
  MANIFEST_SCHEMA_VERSION,
  ManifestValidationError,
  parseManifestYaml,
  readManifestFile,
  serializeManifestJsonSchema,
  serializeManifestYaml,
  toJsonPointer,
  writeApplicationUuid,
  writeDatabaseUuid,
  writeManifestFile,
} from "../src/manifest/index.js";

const schemaPath = join(
  import.meta.dirname,
  "..",
  "docs",
  "schemas",
  "epsylon.manifest.schema.json",
);

function fullManifest(): ManifestV1 {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    project: { name: "demo", root: "." },
    stack: { framework: "nextjs", nextVersion: "15.0.1", packageManager: "pnpm" },
    database: { postgres: { detected: true, hints: { envVarNames: ["DATABASE_URL"] } } },
    environment: {
      variables: [
        { name: "DATABASE_URL", required: true, secret: true },
        { name: "NEXT_PUBLIC_SITE", required: false, secret: false },
      ],
    },
    compliance: {
      hosting: { region: null },
      backup: { destinationRegion: "DE" },
      logging: { retentionDays: 30 },
    },
    vercel: {
      projectDetected: true,
      crons: [{ path: "/api/cron", schedule: "0 0 * * *" }],
      edge: { edgeRoutes: ["app/og/route.ts"], middleware: true },
      images: { usesNextImage: true },
      cache: { isrSignals: ["app/page.tsx"], unstableCache: false },
      vendorServices: [
        { package: "@vercel/kv", impact: "blocking" },
        { package: "@vercel/analytics", impact: "advisory" },
      ],
      routing: {
        redirects: [{ source: "/old", destination: "/new", permanent: false }],
        headers: [{ source: "/(.*)", headers: [{ key: "X-Frame-Options", value: "DENY" }] }],
      },
    },
    target: {
      coolify: {
        apiUrl: "https://coolify.example.com",
        teamSlug: "platform",
        applicationUuid: "550e8400-e29b-41d4-a716-446655440000",
      },
    },
  };
}

it.each(["../web", "/root", "apps/../web", "apps/web\nRUN anything", "apps/$APP", "apps/web;echo"])(
  "rejects unsafe workspace paths such as %j",
  (root) => {
    const source = serializeManifestYaml(fullManifest()).replace(
      "root: .",
      `root: ${JSON.stringify(root)}`,
    );
    expect(() => parseManifestYaml(source)).toThrow(ManifestValidationError);
  },
);

function emptyManifest(): ManifestV1 {
  return {
    schemaVersion: 1,
    project: { name: "app", root: "." },
    stack: { framework: "nextjs", nextVersion: null, packageManager: "unknown" },
    database: { postgres: { detected: false, hints: { envVarNames: [] } } },
    environment: { variables: [] },
    compliance: { hosting: { region: "US" } },
    vercel: {
      projectDetected: false,
      crons: [],
      edge: { edgeRoutes: [], middleware: false },
      images: { usesNextImage: false },
      cache: { isrSignals: [], unstableCache: false },
      vendorServices: [],
      routing: { redirects: [], headers: [] },
    },
    target: { coolify: { apiUrl: null, teamSlug: null, applicationUuid: null } },
  };
}

const handwritten = `schemaVersion: 1
project:
  name: demo
  root: .
stack:
  framework: nextjs
  nextVersion: 15.0.1
  packageManager: pnpm
database:
  postgres:
    detected: true
    hints:
      envVarNames:
        - DATABASE_URL
environment:
  variables:
    - name: DATABASE_URL
      required: true
      secret: true
    - name: NEXT_PUBLIC_SITE
      required: false
      secret: false
compliance:
  hosting:
    region: null
  backup:
    destinationRegion: DE
  logging:
    retentionDays: 30
vercel:
  projectDetected: true
  crons:
    - path: /api/cron
      schedule: "0 0 * * *"
  edge:
    edgeRoutes:
      - app/og/route.ts
    middleware: true
  images:
    usesNextImage: true
  cache:
    isrSignals:
      - app/page.tsx
    unstableCache: false
  vendorServices:
    - package: "@vercel/kv"
      impact: blocking
    - package: "@vercel/analytics"
      impact: advisory
  routing:
    redirects:
      - source: /old
        destination: /new
        permanent: false
    headers:
      - source: /(.*)
        headers:
          - key: X-Frame-Options
            value: DENY
target:
  coolify:
    apiUrl: https://coolify.example.com
    teamSlug: platform
    applicationUuid: 550e8400-e29b-41d4-a716-446655440000
`;

describe("JSON pointer", () => {
  it("escapes ~ and /", () => {
    expect(toJsonPointer(["a/b", "c~d", 0])).toBe("/a~1b/c~0d/0");
    expect(toJsonPointer([])).toBe("");
  });
});

describe("manifest v1", () => {
  it("parses the ADR document, including impact and a null region", () => {
    expect(parseManifestYaml(handwritten)).toEqual(fullManifest());
  });

  it("round-trips a full manifest and an empty one through YAML", () => {
    for (const manifest of [fullManifest(), emptyManifest()]) {
      const yaml = serializeManifestYaml(manifest);
      expect(parseManifestYaml(yaml)).toEqual(manifest);
      expect(serializeManifestYaml(parseManifestYaml(yaml))).toBe(yaml);
    }
  });

  it("reads and writes epsylon.yaml", () => {
    const directory = mkdtempSync(join(tmpdir(), "epsylon-manifest-"));
    const filePath = join(directory, MANIFEST_FILENAME);

    writeManifestFile(filePath, fullManifest());
    expect(readManifestFile(filePath)).toEqual(fullManifest());
    expect(readFileSync(filePath, "utf8").startsWith("schemaVersion: 1\n")).toBe(true);
  });

  it("replaces only the applicationUuid line", () => {
    const directory = mkdtempSync(join(tmpdir(), "epsylon-manifest-"));
    const filePath = join(directory, MANIFEST_FILENAME);
    const source = `# project note\n${handwritten.replace(
      "applicationUuid: 550e8400-e29b-41d4-a716-446655440000",
      "applicationUuid: null # filled by deploy",
    )}`;
    writeFileSync(filePath, source);
    const uuid = "123e4567-e89b-12d3-a456-426614174000";

    writeApplicationUuid(filePath, uuid);

    const next = readFileSync(filePath, "utf8");
    expect(next).toBe(source.replace("applicationUuid: null", `applicationUuid: ${uuid}`));
    expect(next.startsWith("# project note\n")).toBe(true);
    expect(next).toContain(`applicationUuid: ${uuid} # filled by deploy`);
    expect(coolifyBlock(readManifestFile(filePath)).applicationUuid).toBe(uuid);
  });

  it("writes a Coolify alphanumeric application id", () => {
    const directory = mkdtempSync(join(tmpdir(), "epsylon-manifest-"));
    const filePath = join(directory, MANIFEST_FILENAME);
    writeFileSync(filePath, handwritten);

    writeApplicationUuid(filePath, "ndrsba3nwxlorqdryd1vqu10");
    expect(readFileSync(filePath, "utf8")).toContain("applicationUuid: ndrsba3nwxlorqdryd1vqu10");
  });

  it("does not write an invalid applicationUuid", () => {
    const directory = mkdtempSync(join(tmpdir(), "epsylon-manifest-"));
    const filePath = join(directory, MANIFEST_FILENAME);
    writeFileSync(filePath, handwritten);

    expect(() => writeApplicationUuid(filePath, "short")).toThrow(ManifestValidationError);
    expect(readFileSync(filePath, "utf8")).toBe(handwritten);
  });

  it("does not write a file when validation fails", () => {
    const directory = mkdtempSync(join(tmpdir(), "epsylon-manifest-"));
    const filePath = join(directory, MANIFEST_FILENAME);
    const invalid = { ...fullManifest(), schemaVersion: 2 } as unknown as ManifestV1;

    expect(() => writeManifestFile(filePath, invalid)).toThrow(ManifestValidationError);
    expect(existsSync(filePath)).toBe(false);
  });

  it("reports MANIFEST_INVALID with a JSON pointer", () => {
    const invalid = parseFailure(handwritten.replace("impact: blocking", "impact: hard"));
    expect(invalid.errors).toContainEqual({
      code: MANIFEST_INVALID,
      message: "impact must be blocking or advisory",
      path: "/vercel/vendorServices/0/impact",
    });
  });

  it.each([
    ["packageManagerVersion: 10", "/stack/packageManagerVersion", "must be a quoted version"],
    ['packageManagerVersion: "10 && id"', "/stack/packageManagerVersion", "must be a quoted"],
    ['nodeVersion: "latest"', "/stack/nodeVersion", "nodeVersion must be a quoted version"],
    ["installFiles: [../secrets]", "/stack/installFiles/0", "must be paths inside the repository"],
    ["installFiles: [a/../../b]", "/stack/installFiles/0", "must be paths inside the repository"],
    ["installFiles: [/etc/passwd]", "/stack/installFiles/0", "must be paths inside the repository"],
    ['installFiles: ["a b"]', "/stack/installFiles/0", "must be paths inside the repository"],
  ])("rejects %s, which would end up in the Dockerfile (#193)", (line, path, message) => {
    const invalid = parseFailure(
      handwritten.replace("packageManager: pnpm\n", `packageManager: pnpm\n  ${line}\n`),
    );
    expect(invalid.errors).toEqual([
      { code: MANIFEST_INVALID, message: expect.stringContaining(message), path },
    ]);
  });

  it("rejects a secret value stored on a variable", () => {
    const invalid = parseFailure(
      handwritten.replace(
        "    - name: DATABASE_URL\n      required: true\n      secret: true",
        "    - name: DATABASE_URL\n      required: true\n      secret: true\n      value: super-secret",
      ),
    );
    expect(invalid.errors).toContainEqual({
      code: MANIFEST_INVALID,
      message: 'Unrecognized key: "value"',
      path: "/environment/variables/0/value",
    });
  });

  it("rejects an unknown top-level key and a bad schemaVersion", () => {
    const extra = parseFailure(`extra: true\n${handwritten}`);
    expect(extra.errors).toContainEqual({
      code: MANIFEST_INVALID,
      message: 'Unrecognized key: "extra"',
      path: "/extra",
    });

    const version = parseFailure(handwritten.replace("schemaVersion: 1", "schemaVersion: 2"));
    expect(version.errors).toContainEqual({
      code: MANIFEST_INVALID,
      message: "schemaVersion must be 1",
      path: "/schemaVersion",
    });
  });

  it("rejects a lowercase region and credentials in the Coolify URL", () => {
    const region = parseFailure(handwritten.replace("region: null", "region: fr"));
    expect(region.errors).toContainEqual({
      code: MANIFEST_INVALID,
      message: "region must be an ISO 3166-1 alpha-2 code",
      path: "/compliance/hosting/region",
    });

    const url = parseFailure(
      handwritten.replace(
        "apiUrl: https://coolify.example.com",
        "apiUrl: https://user:token@coolify.example.com",
      ),
    );
    expect(url.errors).toContainEqual({
      code: MANIFEST_INVALID,
      message: "apiUrl must not include credentials",
      path: "/target/coolify/apiUrl",
    });
  });

  it("accepts a local Coolify URL and a non-EU region code", () => {
    const manifest = emptyManifest();
    coolifyBlock(manifest).apiUrl = "http://localhost:8000";
    manifest.compliance.hosting.region = "US";
    expect(parseManifestYaml(serializeManifestYaml(manifest))).toEqual(manifest);
  });

  it("reads compliance.encryption.atRest and rejects an unknown method (ADR-0008)", () => {
    const withBlock = handwritten.replace(
      "  logging:\n    retentionDays: 30\n",
      "  logging:\n    retentionDays: 30\n  encryption:\n    atRest: provider\n",
    );
    expect(withBlock).not.toBe(handwritten);
    const manifest = parseManifestYaml(withBlock);
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.compliance.encryption).toEqual({ atRest: "provider" });
    expect(parseManifestYaml(serializeManifestYaml(manifest))).toEqual(manifest);

    expect(
      parseManifestYaml(withBlock.replace("atRest: provider", "atRest: null")).compliance
        .encryption,
    ).toEqual({ atRest: null });

    const invalid = parseFailure(withBlock.replace("atRest: provider", "atRest: yes-please"));
    expect(invalid.errors).toContainEqual({
      code: MANIFEST_INVALID,
      message: "atRest must be provider, host, application, none, or null",
      path: "/compliance/encryption/atRest",
    });
  });

  it("takes one host block, coolify or dokploy (ADR-0012)", () => {
    const manifest = emptyManifest();
    const dokploy = { apiUrl: null, composeId: null };
    manifest.target = {
      dokploy: {
        ...dokploy,
        postgresId: "-aB_3",
        backup: { destinationId: "x1", schedule: "0 3 * * *", keepLast: 7 },
      },
    };
    expect(parseManifestYaml(serializeManifestYaml(manifest))).toEqual(manifest);

    const { coolify } = emptyManifest().target;
    for (const target of [{}, { coolify, dokploy }]) {
      expect(() => serializeManifestYaml({ ...manifest, target } as ManifestV1)).toThrow(
        "target must have one block, coolify or dokploy",
      );
    }
    const typo = { dokploy: { ...dokploy, compseId: "x" } };
    expect(() => serializeManifestYaml({ ...manifest, target: typo } as ManifestV1)).toThrow(
      'Unrecognized key: "compseId"',
    );
  });

  it("accepts only optional nullable Dokploy server IDs in the Dokploy block (#213)", () => {
    const manifest = emptyManifest();
    const yaml = serializeManifestYaml({
      ...manifest,
      target: { dokploy: { apiUrl: null, composeId: null } },
    });
    for (const serverId of [null, "12e5", "server-01_eu", "x".repeat(64)]) {
      const selected = {
        ...manifest,
        target: { dokploy: { apiUrl: null, composeId: null, serverId } },
      };
      expect(parseManifestYaml(serializeManifestYaml(selected))).toEqual(selected);
    }
    for (const raw of ["12e5", "true", '""', '"a/b"', '"foo bar"', "x".repeat(65)]) {
      expect(() =>
        parseManifestYaml(yaml.replace("composeId: null", `composeId: null\n    serverId: ${raw}`)),
      ).toThrow(ManifestValidationError);
    }
    const coolify = serializeManifestYaml(manifest);
    expect(() =>
      parseManifestYaml(coolify.replace("coolify:", 'coolify:\n    serverId: "abc"')),
    ).toThrow('Unrecognized key: "serverId"');
  });

  it("saves Dokploy ids in quotes and keeps the other lines", () => {
    const directory = mkdtempSync(join(tmpdir(), "epsylon-manifest-"));
    const filePath = join(directory, "epsylon.yaml");
    const manifest = emptyManifest();
    manifest.target = { dokploy: { apiUrl: null, composeId: null } };
    const source = serializeManifestYaml(manifest).replace(
      "composeId: null",
      "composeId: null # the app",
    );
    writeFileSync(filePath, source);
    writeApplicationUuid(filePath, "0x1f");
    writeDatabaseUuid(filePath, "12e5");
    expect(readFileSync(filePath, "utf8")).toBe(
      source.replace(
        "    composeId: null # the app",
        '    composeId: "0x1f" # the app\n    postgresId: "12e5"',
      ),
    );
    expect(readManifestFile(filePath).target.dokploy).toMatchObject({
      composeId: "0x1f",
      postgresId: "12e5",
    });
    expect(() => writeApplicationUuid(filePath, "not an id")).toThrow("must be a Dokploy id");
  });

  it("rejects YAML that is not a mapping", () => {
    expect(parseFailure("[]").errors).toEqual([
      { code: MANIFEST_INVALID, message: "manifest must be a YAML mapping", path: "" },
    ]);
    expect(parseFailure("schemaVersion: [\n").errors[0]?.code).toBe(MANIFEST_INVALID);
  });

  it("matches the committed JSON Schema export", () => {
    const exported = readFileSync(schemaPath, "utf8");
    expect(exported).toBe(serializeManifestJsonSchema());
    expect(exported).toContain('"blocking"');
    expect(exported).toContain('"advisory"');
  });
});

function parseFailure(source: string): ManifestValidationError {
  try {
    parseManifestYaml(source);
  } catch (error) {
    expect(error).toBeInstanceOf(ManifestValidationError);
    return error as ManifestValidationError;
  }
  throw new Error("expected manifest validation to fail");
}
