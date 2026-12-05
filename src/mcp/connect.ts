import { type ToolDefinition, connectMcpServer } from '@flue/runtime'
import type { McpServerInput } from '../review/config'

export interface McpConnection {
  tools: ToolDefinition[]
  close: () => Promise<void>
}

const formatConnectionError = (error: unknown, configuredUrl: string): string => {
  const message = error instanceof Error ? error.message : String(error)
  if (!/redirect not followed|redirectPolicy/i.test(message)) return message
  let configuredOrigin = '[unparseable endpoint]'
  try {
    const url = new URL(configuredUrl)
    configuredOrigin = url.origin
  } catch {
    // Do not expose an unparseable endpoint; the SDK error remains useful.
  }
  return `${message}. The configured MCP endpoint origin ${configuredOrigin} redirected. MCP redirects are intentionally restricted for security; configure the server URL to its final HTTPS endpoint instead of relying on a cross-origin redirect. Before changing the configuration, independently verify the destination origin and confirm the existing authentication headers are intended for it.`
}

/**
 * Connects to the MCP servers supplied via the GitHub Action config (NOT a
 * `.mcp.json`). Flue supports remote HTTP/SSE transports only, so each entry
 * must be a `url`. A server that fails to connect is skipped (logged to stderr)
 * rather than aborting the whole review.
 */
export const connectMcpServers = async (
  servers: Record<string, McpServerInput>
): Promise<McpConnection> => {
  const entries = Object.entries(servers)
  if (entries.length === 0) {
    return { tools: [], close: async () => {} }
  }

  const connections = (
    await Promise.all(
      entries.map(async ([name, opts]) => {
        try {
          return await connectMcpServer(name, {
            url: opts.url,
            transport: opts.transport,
            headers: opts.headers,
          })
        } catch (error) {
          console.error(
            `[shippie] Failed to connect MCP server "${name}": ${formatConnectionError(error, opts.url)}`
          )
          return null
        }
      })
    )
  ).filter((c): c is NonNullable<typeof c> => c !== null)

  return {
    tools: connections.flatMap((c) => c.tools),
    close: async () => {
      await Promise.all(connections.map((c) => c.close().catch(() => {})))
    },
  }
}
