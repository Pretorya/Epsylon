// HTTPS tunnels from the internal builder network to public build dependencies only.
import { createServer } from "node:http";
import { connect } from "node:net";

const hosts = new Set([
  "mirror.gcr.io",
  "storage.googleapis.com",
  "dl-cdn.alpinelinux.org",
  "cdn.alpinelinux.org",
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "binaries.prisma.sh",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);
function listen(port, allowEngines) {
  const proxy = createServer((_, response) => response.writeHead(403).end());
  proxy.on("connect", ({ url }, downstream, head) => {
    downstream.on("error", () => downstream.destroy());
    const match = /^([a-z0-9.-]+):443$/.exec(url);
    if (match?.[1] === "binaries.prisma.sh") {
      console.log(allowEngines ? "engine-connect" : "engine-denied");
      if (!allowEngines) {
        downstream.destroy();
        return;
      }
    }
    if (!match || !hosts.has(match[1])) {
      downstream.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = connect(443, match[1], () => {
      downstream.write("HTTP/1.1 200 OK\r\n\r\n");
      upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
    upstream.on("error", () => downstream.destroy());
    downstream.on("error", () => upstream.destroy());
    downstream.on("close", () => upstream.destroy());
  });
  proxy.listen(port, process.argv[1]);
}
listen(3128, true);
listen(3129, false);
