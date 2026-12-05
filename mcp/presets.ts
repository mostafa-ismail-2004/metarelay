export interface McpServerPreset {
  id: string;
  name: string;
  category: "Engineering" | "Knowledge" | "Design" | "Communication" | "Infrastructure" | "Finance";
  description: string;
  transport: "http" | "sse";
  url: string;
  authType: "oauth" | "bearer" | "api_key";
  defaultScopes?: string[];
  docsUrl: string;
  /** Console-relative path of the bundled brand icon (console/public/mcp-icons). */
  icon: string;
}

export const KNOWN_MCP_PRESETS: readonly McpServerPreset[] = [
  {
    id: "linear",
    icon: "/mcp-icons/linear.svg",
    name: "Linear",
    category: "Engineering",
    description: "Issues, projects, cycles, and team workflows via Linear's official MCP server.",
    transport: "http",
    url: "https://mcp.linear.app/mcp",
    authType: "oauth",
    docsUrl: "https://linear.app/docs/mcp",
  },
  {
    id: "notion",
    icon: "/mcp-icons/notion.svg",
    name: "Notion",
    category: "Knowledge",
    description: "Search, read, and update Notion pages and databases with OAuth.",
    transport: "http",
    url: "https://mcp.notion.com/mcp",
    authType: "oauth",
    docsUrl: "https://developers.notion.com/docs/mcp",
  },
  {
    id: "github",
    icon: "/mcp-icons/github.svg",
    name: "GitHub",
    category: "Engineering",
    description: "Repositories, issues, pull requests, and code search via GitHub's hosted MCP.",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    authType: "oauth",
    docsUrl: "https://github.com/github/github-mcp-server",
  },
  {
    id: "figma",
    icon: "/mcp-icons/figma.svg",
    name: "Figma",
    category: "Design",
    description: "Inspect Figma frames, design tokens, and component metadata.",
    transport: "http",
    url: "https://mcp.figma.com/mcp",
    authType: "oauth",
    docsUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
  },
  {
    id: "sentry",
    icon: "/mcp-icons/sentry.svg",
    name: "Sentry",
    category: "Engineering",
    description: "Query issues, stack traces, releases, and error telemetry from Sentry.",
    transport: "http",
    url: "https://mcp.sentry.dev/mcp",
    authType: "oauth",
    docsUrl: "https://docs.sentry.io/product/sentry-mcp/",
  },
  {
    id: "cloudflare",
    icon: "/mcp-icons/cloudflare.svg",
    name: "Cloudflare",
    category: "Infrastructure",
    description: "Manage Workers, KV, R2, D1, and Cloudflare logs via official MCP.",
    transport: "http",
    url: "https://bindings.mcp.cloudflare.com/mcp",
    authType: "oauth",
    docsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/",
  },
  {
    id: "stripe",
    icon: "/mcp-icons/stripe.svg",
    name: "Stripe",
    category: "Finance",
    description: "Inspect customers, subscriptions, invoices, and Stripe documentation.",
    transport: "http",
    url: "https://mcp.stripe.com",
    authType: "oauth",
    docsUrl: "https://docs.stripe.com/mcp",
  },
  {
    id: "atlassian",
    icon: "/mcp-icons/atlassian.svg",
    name: "Atlassian (Jira & Confluence)",
    category: "Engineering",
    description: "Search and manage Jira issues and Confluence pages via Atlassian's remote MCP.",
    transport: "sse",
    url: "https://mcp.atlassian.com/v1/sse",
    authType: "oauth",
    docsUrl: "https://www.atlassian.com/platform/remote-mcp-server",
  },
  {
    id: "slack",
    icon: "/mcp-icons/slack.svg",
    name: "Slack",
    category: "Communication",
    description: "Read channels, search threads, and post updates through Slack MCP.",
    transport: "http",
    url: "https://mcp.slack.com/mcp",
    authType: "oauth",
    docsUrl: "https://api.slack.com/",
  },
  {
    id: "clickup",
    icon: "/mcp-icons/clickup.svg",
    name: "ClickUp",
    category: "Engineering",
    description: "Tasks, lists, comments, and workspace hierarchy via ClickUp MCP.",
    transport: "http",
    url: "https://mcp.clickup.com/mcp",
    authType: "oauth",
    docsUrl: "https://developer.clickup.com/",
  },
] as const;

export function findPresetById(id: string): McpServerPreset | undefined {
  return KNOWN_MCP_PRESETS.find((preset) => preset.id === id);
}

/**
 * Case-insensitive preset search ranked by closeness: exact name/id, then name/id
 * prefix, then a word in the name starting with the query, then name/id substring,
 * then category, then description. An empty query returns the catalog order.
 */
export function searchPresets(
  query = "",
  presets: readonly McpServerPreset[] = KNOWN_MCP_PRESETS,
): McpServerPreset[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...presets];

  const score = (preset: McpServerPreset): number => {
    const name = preset.name.toLowerCase();
    const id = preset.id.toLowerCase();
    if (name === q || id === q) return 0;
    if (name.startsWith(q) || id.startsWith(q)) return 1;
    if (name.split(/[^a-z0-9]+/).some((word) => word.startsWith(q))) return 2;
    if (name.includes(q) || id.includes(q)) return 3;
    if (preset.category.toLowerCase().includes(q)) return 4;
    if (preset.description.toLowerCase().includes(q)) return 5;
    return -1;
  };

  return presets
    .map((preset, index) => ({ preset, index, rank: score(preset) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.preset);
}
