/**
 * Worker entry point. Every request is forwarded to one named Durable Object,
 * which owns the bridge's SQLite database (single-owner design, as upstream).
 */

import type { Env } from "./config";

export { BridgeObject } from "./bridge-do";

const OBJECT_NAME = "dots-bridge";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const stub = env.BRIDGE.get(env.BRIDGE.idFromName(OBJECT_NAME));
    return stub.fetch(request);
  },
} satisfies ExportedHandler<Env>;
