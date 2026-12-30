import { withBotId } from "botid/next/config";

/** @type {import("next").NextConfig} */
const nextConfig = {
  output: "standalone",
};

export default withBotId(nextConfig);
