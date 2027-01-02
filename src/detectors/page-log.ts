import { stripVTControlCharacters } from "node:util";

const advice = {
  "stripe-request": {
    evidence: "A request to Stripe failed.",
    action:
      "Trace the Stripe call and check whether it must run during rendering. Review caching and request-time access manually. A build key alone cannot make Stripe reachable.",
  },
  "stripe-input": {
    evidence: "Stripe initialization reported a missing key.",
    action:
      "Check STRIPE_SECRET_KEY availability at this phase. Review private build inputs separately before granting access.",
  },
  "postgres-input": {
    evidence: "POSTGRES_URL is missing during the build.",
    action:
      "Inspect module-level initialization and review epsylon fix --build-inputs before granting private build access.",
  },
  "database-input": {
    evidence: "Prisma could not find DATABASE_URL.",
    action:
      "Check the runtime secret and the generated client's connection requirements. Inspect --no-engine and withAccelerate before assuming a direct PostgreSQL URL will work.",
  },
  accelerate: {
    evidence: "The Prisma client requires an Accelerate-compatible URL.",
    action:
      "Review the runtime DATABASE_URL protocol, withAccelerate and prisma generate --no-engine. Verify direct database support separately from SWC downloads.",
  },
  unknown: {
    evidence: "The page failed without a clear cause.",
    action:
      "Inspect the first exception in this phase privately. Verify input validation and external calls separately.",
  },
};

type Cause = keyof typeof advice;
type Phase = "page-collection" | "prerender" | "runtime";
type Step = { runtime: boolean; recent: string[]; page?: { route?: string; lines: string[] } };

function pageCause(lines: string[]): Cause {
  const causes = new Set<Cause>();
  for (const line of lines) {
    if (
      /StripeConnectionError|connection to Stripe\b|(?:EAI_AGAIN|ENOTFOUND) api\.stripe\.com\b/i.test(
        line,
      )
    )
      causes.add("stripe-request");
    if (
      /\bSTRIPE_SECRET_KEY\b.{0,45}(?:missing|required|not set|undefined)|(?:missing|required).{0,30}\bSTRIPE_SECRET_KEY\b|Stripe.*Neither apiKey nor config\.authenticator provided/i.test(
        line,
      )
    )
      causes.add("stripe-input");
    if (/POSTGRES_URL environment variable is not set/i.test(line)) causes.add("postgres-input");
  }
  return causes.size === 1 ? (causes.values().next().value ?? "unknown") : "unknown";
}

/** Next reports collection errors after the trace and prerender errors before it.
 * Bound both windows to a single BuildKit step and reset at phase boundaries. */
export function pageDiagnostics(log: string, routes: ReadonlySet<string> = new Set()) {
  // Only print known static paths. A log may contain query strings or user IDs.
  function knownRoute(value: string | undefined) {
    if (value === "/") return value;
    return value && /^\/[\w/-]+$/.test(value) && routes.has(value) ? value : undefined;
  }
  const steps = new Map<string, Step>();
  const results = new Map<
    string,
    { phase: Phase; cause: Cause; route?: string; evidence: string; action: string }
  >();
  function add(phase: Phase, cause: Cause, route?: string) {
    results.set([phase, cause, route].join(":"), {
      phase,
      cause,
      ...(route ? { route } : {}),
      ...advice[cause],
    });
  }
  function finish(step: Step) {
    if (step.page) add("prerender", pageCause(step.page.lines), step.page.route);
    delete step.page;
    step.recent = [];
  }
  for (const raw of stripVTControlCharacters(log.slice(-128 * 1024)).split(/\r?\n/)) {
    const line = raw
      .slice(0, 4096)
      .replace(/(?:Bearer\s+|\b[A-Z_][A-Z_0-9]{0,127}=)[^\s"']+|https?:\/\/\S+/gi, " ");
    const id = /^#(\d+)\b/.exec(line)?.[1] ?? "plain";
    const step: Step = steps.get(id) ?? { runtime: false, recent: [] };
    steps.set(id, step);
    if (/\b(?:next start|node server\.js|Ready in \d+(?:\.\d+)?\s*(?:ms|s)\b)/i.test(line)) {
      finish(step);
      step.runtime = true;
      continue;
    }
    if (
      /^#\d+ (?:DONE|ERROR)\b/.test(line) ||
      /next build|Collecting page data|Generating static pages|Export encountered an error/i.test(
        line,
      )
    ) {
      finish(step);
      step.runtime = false;
      continue;
    }
    const render = /Error occurred prerendering page\s+["']([^"']+)["']/i.exec(line);
    if (render) {
      finish(step);
      step.runtime = false;
      step.page = { lines: [] };
      const route = knownRoute(render[1]);
      if (route) step.page.route = route;
    }
    const collect = /Failed to collect page data for\s+([^\s\]]+)/i.exec(line);
    if (collect) {
      add("page-collection", pageCause([...step.recent, line]), knownRoute(collect[1]));
      finish(step);
      continue;
    }
    if (step.page) {
      step.page.lines.push(line);
      if (step.page.lines.length >= 16) finish(step);
      continue;
    }
    step.recent.push(line);
    if (step.recent.length > 16) step.recent.shift();
    if (
      step.runtime &&
      step.recent.some((s) =>
        /PrismaClient\w*Error|InvalidDatasourceError|Invalid .*prisma\./i.test(s),
      )
    ) {
      if (/Environment variable not found:\s*DATABASE_URL\b/i.test(line))
        add("runtime", "database-input");
      if (
        /must start with (?:the )?protocol .?prisma:|Accelerate.{0,40}(?:required|invalid)/i.test(
          line,
        )
      )
        add("runtime", "accelerate");
    }
  }
  for (const step of steps.values()) finish(step);
  // BuildKit can repeat a collection failure without its earlier exception.
  const all = [...results.values()];
  return all
    .filter(
      (f) =>
        f.cause !== "unknown" ||
        !f.route ||
        !all.some((g) => g.phase === f.phase && g.route === f.route && g.cause !== "unknown"),
    )
    .slice(-12);
}
