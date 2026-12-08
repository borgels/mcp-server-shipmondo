import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ShipmondoClient, type ShipmondoClientOptions } from './shipmondo/client.js';
import { registerTools } from './tools/shipmondo.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: ShipmondoClient;
  clientOptions?: ShipmondoClientOptions;
}

let defaultClient: ShipmondoClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): ShipmondoClient {
  defaultClient ??= new ShipmondoClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'shipmondo',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new ShipmondoClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
