import * as z from "zod";
import { isPlatformVariable } from "./environment.js";
import { HOST_CREDENTIAL_VARIABLES } from "./host.js";

/**
 * Manifest v1 for `epsylon.yaml` (ADR-0002, ADR-0004, ADR-0006).
 * `check` decides whether a region is in the EU; this schema only checks shape.
 * Non-EU codes stay valid so that rule can fail them.
 */

/** Manifest format version. Independent of the npm package and the CLI envelope. */
export const MANIFEST_SCHEMA_VERSION = 1 as const;

const iso3166Alpha2 = z
  .string()
  .regex(/^[A-Z]{2}$/, { error: "region must be an ISO 3166-1 alpha-2 code" });

const envVarName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, { error: "environment variable name is invalid" });

/** JSON object, used for vercel.json redirects, headers and rewrites copied verbatim. */
const jsonObject = z.record(z.string(), z.json());

/** API base URL of a host. No token and no userinfo. */
const hostApiUrl = z.url().refine(
  (value) => {
    const url = new URL(value);
    return url.username === "" && url.password === "";
  },
  { error: "apiUrl must not include credentials" },
);

const projectSchema = z.strictObject({
  name: z.string().min(1),
  root: z
    .string()
    .regex(/^(?:\.|\w[\w.@-]*(?:\/[\w@-][\w.@-]*)*)$/, {
      error: "project.root must be . or a workspace-relative app path such as apps/web",
    })
    .meta({
      description: "Application directory relative to the build context. Single apps use .",
    }),
});

/** Goes into the generated Dockerfile. YAML reads an unquoted 10 as a number, and 9.10 as 9.1. */
const toolVersion = (field: string) => {
  const error = `${field} must be a quoted version, such as "24" or "9.15.9"`;
  return z.string({ error }).regex(/^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?$/, { error });
};

/** Path inside the repository, copied by the Dockerfile. */
const installFile = z.string().regex(/^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))[\w.@/-]+$/, {
  error: "installFiles entries must be paths inside the repository, such as patches",
});

/** Node.js major of the image when `stack.nodeVersion` is absent. */
export const DEFAULT_NODE_MAJOR = 22;

const stackSchema = z.strictObject({
  framework: z.literal("nextjs", { error: "framework must be nextjs" }),
  nextVersion: z.string().min(1).nullable(),
  packageManager: z.enum(["npm", "pnpm", "yarn", "bun", "unknown"], {
    error: "packageManager must be npm, pnpm, yarn, bun, or unknown",
  }),
  /** The three fields below were added in 0.6 (#193). Older manifests do not have them. */
  packageManagerVersion: toolVersion("packageManagerVersion").optional().meta({
    description:
      "Version of the package manager in the image: a major such as 10 for its latest release, or an exact version. Absent: the default of the image.",
  }),
  nodeVersion: toolVersion("nodeVersion")
    .optional()
    .meta({
      description: `Node.js version of the image, such as 24. Absent: ${DEFAULT_NODE_MAJOR}.`,
    }),
  installFiles: z.array(installFile).optional().meta({
    description:
      "Files and directories the install needs besides package.json and the lockfile, such as pnpm-workspace.yaml.",
  }),
  prismaGenerators: z
    .array(z.string().regex(/^\w[\w.@-]*(?:\/[\w@-][\w.@-]*)*$/))
    .optional()
    .meta({
      description: "Workspace package directories that need prisma generate after installation.",
    }),
});

const databaseSchema = z
  .strictObject({
    migrations: z
      .union([
        z.enum(["prisma", "drizzle"]),
        z
          .array(
            z
              .string()
              .min(1)
              .regex(/^[^\p{Cc}]+$/u),
          )
          .min(1),
      ])
      .nullable()
      .optional()
      .meta({
        description:
          "Migration tool or executable and arguments, without credentials. Null disables migrations.",
      }),
    prismaAccelerate: z.boolean().optional().meta({
      description: "Prisma Accelerate was detected. Switch to a direct client before deploying.",
    }),
    postgres: z.strictObject({
      detected: z.boolean(),
      major: z.int().min(15).max(19).optional().meta({
        description:
          "Major version of the official Postgres Alpine image for new databases. Defaults to 16. Existing databases are never upgraded.",
      }),
      hints: z.strictObject({
        envVarNames: z.array(envVarName),
      }),
    }),
  })
  .refine((m) => m.migrations == null || m.postgres.detected, {
    message: "database.migrations requires managed Postgres",
    path: ["migrations"],
  });

const environmentSchema = z
  .strictObject({
    vercelVariables: z
      .array(z.string().regex(/^VERCEL_[A-Za-z0-9_]+$/))
      .optional()
      .meta({
        description: "Vercel platform names read in source, for the migration guide only.",
      }),
    variables: z.array(
      z.strictObject({
        name: envVarName,
        required: z.boolean(),
        build: z.boolean().optional().meta({
          description:
            "Require this server variable and mount it as a secret for the build script.",
        }),
        secret: z.boolean().meta({
          description:
            "True when the value must stay out of the repo. The value itself is never stored.",
        }),
      }),
    ),
  })
  .refine(
    ({ variables }) =>
      variables.every(
        ({ name, build }) =>
          !build ||
          (!isPlatformVariable(name) &&
            !HOST_CREDENTIAL_VARIABLES.includes(name) &&
            !name.startsWith("NEXT_PUBLIC_") &&
            !name.startsWith("EPSYLON_") &&
            variables.filter((v) => v.name === name).length === 1),
      ),
    { message: "build requires a unique server variable name", path: ["variables"] },
  );

/** Declared encryption-at-rest methods (ADR-0008). */
export const ENCRYPTION_AT_REST_METHODS = ["provider", "host", "application", "none"] as const;

const complianceSchema = z.strictObject({
  hosting: z.strictObject({
    region: iso3166Alpha2.nullable().meta({
      description:
        "ISO 3166-1 alpha-2 country code, or null until the user sets it. A non-EU code is valid here.",
    }),
  }),
  backup: z
    .strictObject({
      destinationRegion: z.string().min(1).nullable(),
    })
    .optional(),
  logging: z
    .strictObject({
      retentionDays: z.number().int().nonnegative().nullable(),
    })
    .optional(),
  /** Where the S3 bucket that replaces `@vercel/blob` is (#142). Added in 0.4. */
  objectStorage: z
    .strictObject({
      region: z.string().min(1).nullable().meta({
        description:
          "Region of the bucket: an EU country code such as FR, or a provider region such as eu-west-3 or fr-par. null until the user sets it.",
      }),
    })
    .optional(),
  encryption: z
    .strictObject({
      atRest: z
        .enum(ENCRYPTION_AT_REST_METHODS, {
          error: `atRest must be ${ENCRYPTION_AT_REST_METHODS.join(", ")}, or null`,
        })
        .nullable()
        .meta({
          description:
            "How volumes holding application data are encrypted at rest (ADR-0008). provider: the hosting provider encrypts them; host: the server encrypts its disks; application: data is encrypted before it is written; none: not encrypted; null: not declared.",
        }),
    })
    .optional(),
});

const cronSchema = z.strictObject({
  path: z.string().min(1),
  schedule: z.string().min(1),
});

const vendorServiceSchema = z.strictObject({
  package: z.string().min(1),
  impact: z
    .enum(["blocking", "advisory"], {
      error: "impact must be blocking or advisory",
    })
    .meta({
      description:
        "blocking means the migration cannot finish without a replacement. advisory is runbook-only.",
    }),
});

/** Both file conventions share the original vercel.edge.middleware flag. */
export const MIDDLEWARE_FILE = /^(?:src\/)?(?:middleware|proxy)\.(?:ts|tsx|js|mjs)$/;

const vercelSchema = z.strictObject({
  projectDetected: z.boolean(),
  crons: z.array(cronSchema),
  edge: z.strictObject({
    edgeRoutes: z.array(z.string().min(1)),
    middleware: z
      .boolean()
      .meta({ description: "A Next.js middleware or proxy file was detected." }),
    middlewareFiles: z.array(z.string().regex(MIDDLEWARE_FILE)).optional().meta({
      description:
        "Repository-relative paths for middleware and Next.js 16 proxy files. Optional for older manifests.",
    }),
  }),
  images: z.strictObject({
    usesNextImage: z.boolean(),
  }),
  cache: z.strictObject({
    isrSignals: z.array(z.string().min(1)),
    unstableCache: z.boolean(),
  }),
  vendorServices: z.array(vendorServiceSchema),
  routing: z.strictObject({
    redirects: z.array(jsonObject),
    headers: z.array(jsonObject),
    /** Added in 0.3; optional so a 0.1 or 0.2 manifest stays valid with `schemaVersion` 1. */
    rewrites: z.array(jsonObject).optional(),
  }),
});

/** Coolify v4 often returns a lowercase alphanumeric id; some instances use an RFC UUID. */
export const coolifyApplicationUuidSchema = z
  .string()
  .min(8)
  .max(64)
  .regex(/^[a-z0-9-]+$/i, "applicationUuid must be a Coolify application id");

const coolifySchema = z.strictObject({
  apiUrl: hostApiUrl.nullable().meta({
    description: "Coolify API base URL. No token and no userinfo.",
  }),
  teamSlug: z.string().min(1).nullable(),
  applicationUuid: coolifyApplicationUuidSchema.nullable(),
  migrationUuid: coolifyApplicationUuidSchema.nullable().optional(),
  /**
   * Standalone Coolify Postgres kept by `deploy` (ADR-0011). Added in 0.4 and written by
   * `deploy`; optional so earlier manifests stay valid with `schemaVersion` 1.
   */
  databaseUuid: coolifyApplicationUuidSchema.nullable().optional().meta({
    description: "Coolify database uuid saved by deploy after it creates the Postgres database.",
  }),
  /** Backup schedule `deploy` keeps on the Coolify Postgres (ADR-0011). Added in 0.4. */
  backup: z
    .strictObject({
      storage: z.string().min(1).meta({
        description:
          "A Coolify S3 storage, by name or uuid. Create it in Coolify; Epsylon never sees its secret.",
      }),
      schedule: z.string().min(1).meta({
        description: "Five-field cron expression, in the Coolify server's time zone.",
      }),
      retentionDays: z.number().int().meta({
        description: "How many days Coolify keeps the dumps in S3.",
      }),
    })
    .optional(),
});

/** Dokploy ids are nanoids: letters, digits, `-` and `_`. */
export const dokployIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "must be a Dokploy id");

/** Added in 0.5 (ADR-0012). */
const dokploySchema = z.strictObject({
  apiUrl: hostApiUrl.nullable().meta({
    description: "Dokploy URL. No API key and no userinfo.",
  }),
  serverId: dokployIdSchema.nullable().optional().meta({
    description:
      "Existing Dokploy deployment server ID. Omit or set to null for local deployment where allowed. Quote the ID in YAML.",
  }),
  composeId: dokployIdSchema.nullable().meta({
    description: "Compose application saved by deploy after it creates it. Keep the quotes.",
  }),
  migrationId: dokployIdSchema.nullable().optional(),
  postgresId: dokployIdSchema.nullable().optional().meta({
    description: "Postgres database saved by deploy after it creates it. Keep the quotes.",
  }),
  backup: z
    .strictObject({
      destinationId: dokployIdSchema.meta({
        description: "A Dokploy S3 destination, by id. Create it in Dokploy.",
      }),
      schedule: z.string().min(1).meta({
        description: "Five-field cron expression, in the Dokploy server's time zone.",
      }),
      keepLast: z.number().int().meta({
        description: "How many dumps Dokploy keeps in S3.",
      }),
    })
    .optional(),
});

/** Exactly one block: its name is the choice of host (ADR-0012). */
const targetSchema = z
  .strictObject({
    coolify: coolifySchema.optional(),
    dokploy: dokploySchema.optional(),
  })
  .refine((target) => (target.coolify === undefined) !== (target.dokploy === undefined), {
    error: "target must have one block, coolify or dokploy: keep the one of your host",
  })
  .refine(
    ({ coolify, dokploy }) =>
      !(
        (coolify?.migrationUuid && coolify.migrationUuid === coolify.applicationUuid) ||
        (dokploy?.migrationId && dokploy.migrationId === dokploy.composeId)
      ),
    {
      message: "The migration application must be separate from the web application",
    },
  )
  .meta({ minProperties: 1, maxProperties: 1 });

export const manifestV1Schema = z
  .strictObject({
    schemaVersion: z.literal(MANIFEST_SCHEMA_VERSION, { error: "schemaVersion must be 1" }).meta({
      description: "Manifest format version. Independent of the npm package version.",
    }),
    project: projectSchema,
    stack: stackSchema,
    database: databaseSchema,
    environment: environmentSchema,
    compliance: complianceSchema,
    vercel: vercelSchema,
    target: targetSchema,
  })
  .meta({
    title: "Epsylon manifest v1",
    description:
      "epsylon.yaml written by init and read by plan, check, and deploy. Secrets are names only.",
  });

export type ManifestV1 = z.infer<typeof manifestV1Schema>;

/** JSON Schema (draft 2020-12) for the manifest file. */
export function manifestJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(manifestV1Schema);
}

export function serializeManifestJsonSchema(): string {
  return `${JSON.stringify(manifestJsonSchema(), null, 2)}\n`;
}
