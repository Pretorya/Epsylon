import { isIP } from "node:net";
import type { DokployBlock } from "../../manifest/host.js";
import type { ResourcePlacement, ServerHost } from "../target.js";
import type { DokployClient, DokployCompose, DokployPostgres } from "./client.js";

/** Only compare the public name against the API host for a verified local workload. */
export async function workloadAddress(
  client: DokployClient,
  id: string | null,
): Promise<ServerHost> {
  const unknown = (note: string): ServerHost => ({ source: "unavailable", host: "", note });
  try {
    if (id === null) {
      if ((await client.isCloud()) || (await client.remoteServersOnly()))
        return unknown(
          "The instance requires remote placement but the resource reports local placement.",
        );
      return { source: "dokploy-url", host: new URL(client.apiRoot).hostname };
    }
    const server = await client.deploymentServer(id);
    if (
      server?.id !== id ||
      server.type !== "deploy" ||
      !server.ipAddress ||
      !isIP(server.ipAddress)
    )
      return unknown(
        `Check the deployment server ID and ipAddress returned by server.one for ${id}.`,
      );
    return {
      host: server.ipAddress,
      source: "server",
      note: "A private address, proxy or separate ingress can make DNS comparison inconclusive. Verify the public ingress independently.",
    };
  } catch {
    return unknown(
      id === null
        ? "Cannot verify local placement. Check Dokploy settings read access."
        : `Cannot verify server ${id}. Check server.one access and server visibility.`,
    );
  }
}

/** One read per distinct live server. Never infer the probe address from the manifest. */
export async function inspectPlacement(
  client: DokployClient,
  block: DokployBlock,
  application: DokployCompose,
  database: DokployPostgres | null,
) {
  const placements: ResourcePlacement[] = [];
  const hosts = new Map<string | null, ServerHost>();
  async function observe(
    resource: ResourcePlacement["resource"],
    id: string,
    live: Pick<DokployCompose, "id" | "serverId"> | null,
  ) {
    const row: ResourcePlacement = { resource, id, expectedServerId: block.serverId ?? null };
    placements.push(row);
    const serverId = live?.id === id ? live.serverId : undefined;
    if (serverId === undefined) {
      row.unverifiable = `Check the saved ${resource} ID, visibility and serverId in Dokploy.`;
      return { source: "unavailable", host: "", note: row.unverifiable } satisfies ServerHost;
    }
    row.observedServerId = serverId;
    const host = hosts.get(serverId) ?? (await workloadAddress(client, serverId));
    hosts.set(serverId, host);
    if (host.source === "unavailable")
      row.unverifiable = host.note ?? "Server metadata unavailable.";
    return host;
  }
  const server = await observe("application", application.id, application);
  if (block.postgresId) await observe("database", block.postgresId, database);
  if (block.migrationId) {
    const worker = await client.findCompose(block.migrationId).catch(() => null);
    await observe("migration", block.migrationId, worker);
  }
  return { placements, server };
}
