/** Connect instructions for the Store MCP server (docs/architecture/mcp.md). */
export interface ClientGuide {
  readonly name: string;
  readonly steps: readonly string[];
  readonly snippetLabel: string;
  readonly snippet: string;
}

export function storeMcpUrl(env: {
  readonly STORE_MCP_URL?: string | undefined;
  readonly NODE_ENV?: string | undefined;
}): string | null {
  const url = env.STORE_MCP_URL;
  if (url !== undefined && /^https?:\/\/\S+$/.test(url)) return url;
  return env.NODE_ENV === "production" ? null : "http://localhost:3003/mcp";
}

const json = (value: object): string => JSON.stringify(value, null, 2);

export function clientGuides(url: string): readonly ClientGuide[] {
  return [
    {
      name: "Claude Desktop",
      steps: [
        "Open Settings, then Connectors.",
        "Choose Add, then Add custom connector.",
        "Paste the server address, choose Add, and sign in when the browser opens.",
      ],
      snippetLabel: "Server address",
      snippet: url,
    },
    {
      name: "Claude Code",
      steps: [
        "Run this command in a terminal.",
        "Start Claude Code, type /mcp, pick wise-biz and sign in.",
      ],
      snippetLabel: "Command",
      snippet: `claude mcp add --transport http wise-biz ${url}`,
    },
    {
      name: "Cursor",
      steps: [
        "Add this to ~/.cursor/mcp.json.",
        "Open the MCP settings in Cursor and sign in when it asks.",
      ],
      snippetLabel: "mcp.json",
      snippet: json({ mcpServers: { "wise-biz": { url } } }),
    },
    {
      name: "VS Code",
      steps: [
        "Run MCP: Open User Configuration from the Command Palette.",
        "Add this to the file, start the server and sign in when it asks.",
      ],
      snippetLabel: "mcp.json",
      snippet: json({ servers: { "wise-biz": { type: "http", url } } }),
    },
  ];
}
