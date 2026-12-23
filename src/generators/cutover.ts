import { manifestHost } from "../manifest/host.js";
import type { ManifestV1 } from "../manifest/schema.js";
import { convertRouting } from "./routing.js";

/**
 * "Cutover" section of `MIGRATION.md` (#117): move production from Vercel to the host. Steps that
 * do not apply (no Postgres, no crons, no routing) are left out. Epsylon never changes DNS.
 */
export function cutoverSection(manifest: ManifestV1): string {
  const { id, label } = manifestHost(manifest);
  const dokploy = id === "dokploy";
  const domainEnv = dokploy ? "DOKPLOY_DOMAIN" : "COOLIFY_DOMAIN";
  const guide = dokploy ? "deploy-dokploy.md" : "deploy.md";
  const postgres = manifest.database.postgres.detected;
  const crons = manifest.vercel.crons.length > 0;
  const routing = convertRouting(manifest.vercel.routing);
  const hasRouting =
    routing.redirects.length + routing.headers.length + routing.rewrites.length > 0;
  const blocking = manifest.vercel.vendorServices.filter(
    (service) => service.impact === "blocking",
  );

  const steps: string[] = [];
  const step = (title: string, ...body: string[]) => {
    steps.push(`${steps.length + 1}. **${title}** ${body.join(" ")}`);
  };

  if (blocking.length > 0) {
    step(
      "Replace the blocking services first.",
      `${blocking.map((service) => `\`${service.package}\``).join(", ")} must be gone before production moves (see "Blocking vendor services").`,
    );
  }
  step(
    "Lower the DNS TTL a day ahead.",
    "Set the TTL of the production records to 300 seconds at your DNS provider, and wait for the old TTL to pass, so the switch spreads in minutes and can be undone quickly.",
  );
  step(
    dokploy ? "Test on a hostname of the server." : "Test on the Coolify hostname.",
    `Deploy with \`${domainEnv}\` set to a test hostname on the server (for example \`app.<server ip with dashes>.sslip.io\`), then check it:`,
    "`epsylon deploy --wait` and `epsylon status --probe`. Click through the app there before going further.",
    ...(crons
      ? [
          `\`deploy\` also creates the cron tasks, which start running at once beside the Vercel crons: pause them in ${label} (the application's Scheduled Tasks) if a job sends mail or calls other services. \`deploy\` never re-enables a paused task.`,
        ]
      : []),
  );
  if (hasRouting) {
    step(
      "Check the routing.",
      '`next.config` must import `.epsylon/vercel-routing.mjs` (see "Routing"); try a redirect and a rewrite on the test hostname.',
    );
  }
  if (postgres) {
    step(
      "Freeze writes and copy the data.",
      'Put the Vercel app in maintenance or read-only mode, then follow "Copy the data" and check that the row counts match.',
    );
  }
  step(
    `Attach the production domain in ${label}.`,
    `Run \`epsylon deploy\` again with \`${domainEnv}\` set to the production hostname. Leave out \`--wait\` this time: the hostname cannot answer from ${label}, and ${label} cannot get its certificate, until DNS points at the server. ${dokploy ? "The test hostname stays attached: remove it in Dokploy (the application's Domains) once you no longer use it, then deploy again." : "The test hostname is replaced by this one."}`,
  );
  step(
    "Switch DNS.",
    `At your DNS provider, point the production hostname at the ${label} server: an \`A\` record to the server's IPv4 (and \`AAAA\` to its IPv6, if it has one). Remove the Vercel records: a \`CNAME\` to \`cname.vercel-dns.com\`, an \`A\` to Vercel's address, and any \`AAAA\` left behind.`,
  );
  step(
    "Verify.",
    "Run `epsylon status --probe <production hostname>` until it says `ready`: every address is the server's and HTTPS answers with a trusted certificate. It exits 1 with the reasons while it is not.",
    ...(dokploy
      ? [
          "If DNS is right but the certificate stays untrusted, reload Traefik in Dokploy (Web Server, Traefik, Reload). It asked for the certificate when the hostname was attached, before DNS moved, and does not ask again by itself, even after a new deploy.",
        ]
      : []),
  );
  if (crons) {
    step(
      "Move the crons.",
      `Remove \`crons\` from the Vercel project (or delete it), and resume the ${label} tasks you paused (see "Cron jobs"), so each job runs once, on ${label}.`,
    );
  }
  step(
    "Keep Vercel up for a while.",
    `Leave the Vercel deployment running until the old TTL has passed twice, since some resolvers still send traffic there.${postgres ? ` Writes that reach it after the copy are not on ${label}: keep it read-only.` : ""} Then remove the domain from the Vercel project and shut it down.`,
  );
  step("Raise the TTL again.", "Once the move is settled, set the TTL back to its usual value.");

  const rollback = postgres
    ? `To roll back, point DNS at Vercel again and lift the freeze there. Data written on ${label} since the switch is not on Vercel: copy it back the same way, from the ${label} database to the old one.`
    : "To roll back, point DNS at Vercel again; the Vercel deployment is still there until the last step.";

  return `Epsylon does not change DNS. Follow these steps in order; [docs/${guide}](https://github.com/Pretorya/Epsylon/blob/main/docs/${guide}) explains each command.\n\n${steps.join("\n")}\n\n${rollback}\n`;
}
