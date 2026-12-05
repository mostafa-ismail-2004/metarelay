export type PresetCategory =
  | "Engineering"
  | "Hosting"
  | "Observability"
  | "Analytics"
  | "Productivity"
  | "Knowledge"
  | "Design"
  | "Finance"
  | "AI & Search";

/** Where a pasted token travels on every request to the upstream server. */
export type TokenPlacement =
  /** A request header. `Authorization` + prefix `Bearer` is the usual bearer token. */
  | { in: "header"; header: string; prefix?: string }
  /** A URL query parameter. */
  | { in: "query"; param: string }
  /** Substituted into the preset URL's `{token}` placeholder. */
  | { in: "path" };

/** One-click sign-in: OAuth 2.1 with dynamic client registration (no app to register). */
export interface OAuthPresetAuth {
  kind: "oauth";
  scopes?: string[];
}

/** The user pastes a token they create in the vendor's dashboard. */
export interface TokenPresetAuth {
  kind: "token";
  placement: TokenPlacement;
  /** Field label in the connect dialog, e.g. "Personal access token". */
  label: string;
  /** Vendor page where the user creates the token. */
  createUrl: string;
  /** One sentence telling the user which token and permissions to create. */
  hint: string;
  /** The server also works without a token (anonymous or reduced limits). */
  optional?: boolean;
  /**
   * When the upstream rejects a bad token: "connect" means the MCP handshake fails
   * (so MetaRelay can verify a pasted token before saving it); "use" means the handshake
   * succeeds and only tool calls fail.
   */
  validatesOn: "connect" | "use";
  /**
   * A syntactically plausible but invalid token for the offline-safe preset check.
   * Defaults to a generic string; set it when the vendor rejects malformed tokens
   * differently from well-formed invalid ones (e.g. GitHub).
   */
  probeToken?: string;
}

export type PresetAuth = OAuthPresetAuth | TokenPresetAuth;

export interface McpServerPreset {
  id: string;
  name: string;
  category: PresetCategory;
  description: string;
  transport: "http" | "sse";
  url: string;
  auth: PresetAuth;
  docsUrl: string;
  /** Console-relative path of the bundled brand icon (console/public/mcp-icons). */
  icon: string;
}

const oauth: OAuthPresetAuth = { kind: "oauth" };
const bearer: TokenPlacement = { in: "header", header: "Authorization", prefix: "Bearer" };

export const KNOWN_MCP_PRESETS: readonly McpServerPreset[] = [
  // ── One-click sign-in (OAuth with dynamic client registration) ──────────────────────────
  {
    id: "linear",
    name: "Linear",
    category: "Engineering",
    description: "Issues, projects, cycles, and team workflows via Linear's official MCP server.",
    transport: "http",
    url: "https://mcp.linear.app/mcp",
    auth: oauth,
    docsUrl: "https://linear.app/docs/mcp",
    icon: "/mcp-icons/linear.svg",
  },
  {
    id: "notion",
    name: "Notion",
    category: "Knowledge",
    description: "Search, read, and update Notion pages and databases.",
    transport: "http",
    url: "https://mcp.notion.com/mcp",
    auth: oauth,
    docsUrl: "https://developers.notion.com/docs/mcp",
    icon: "/mcp-icons/notion.svg",
  },
  {
    id: "sentry",
    name: "Sentry",
    category: "Observability",
    description: "Query issues, stack traces, releases, and error telemetry from Sentry.",
    transport: "http",
    url: "https://mcp.sentry.dev/mcp",
    auth: oauth,
    docsUrl: "https://docs.sentry.io/product/sentry-mcp/",
    icon: "/mcp-icons/sentry.svg",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    category: "Hosting",
    description: "Manage Workers, KV, R2, and D1 through Cloudflare's bindings MCP server.",
    transport: "http",
    url: "https://bindings.mcp.cloudflare.com/mcp",
    auth: oauth,
    docsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/",
    icon: "/mcp-icons/cloudflare.svg",
  },
  {
    id: "cloudflare-observability",
    name: "Cloudflare Observability",
    category: "Observability",
    description: "Query Workers logs and analytics to debug Cloudflare applications.",
    transport: "http",
    url: "https://observability.mcp.cloudflare.com/mcp",
    auth: oauth,
    docsUrl: "https://developers.cloudflare.com/agents/model-context-protocol/",
    icon: "/mcp-icons/cloudflare.svg",
  },
  {
    id: "stripe",
    name: "Stripe",
    category: "Finance",
    description: "Inspect customers, subscriptions, invoices, and Stripe documentation.",
    transport: "http",
    url: "https://mcp.stripe.com",
    auth: oauth,
    docsUrl: "https://docs.stripe.com/mcp",
    icon: "/mcp-icons/stripe.svg",
  },
  {
    id: "atlassian",
    name: "Atlassian (Jira & Confluence)",
    category: "Engineering",
    description: "Search and manage Jira issues and Confluence pages via Atlassian's remote MCP.",
    transport: "http",
    url: "https://mcp.atlassian.com/v1/mcp",
    auth: oauth,
    docsUrl: "https://www.atlassian.com/platform/remote-mcp-server",
    icon: "/mcp-icons/atlassian.svg",
  },
  {
    id: "clickup",
    name: "ClickUp",
    category: "Productivity",
    description: "Tasks, lists, comments, and workspace hierarchy via ClickUp MCP.",
    transport: "http",
    url: "https://mcp.clickup.com/mcp",
    auth: oauth,
    docsUrl: "https://developer.clickup.com/",
    icon: "/mcp-icons/clickup.svg",
  },
  {
    id: "gitlab",
    name: "GitLab",
    category: "Engineering",
    description: "Issues, merge requests, pipelines, and code search on GitLab.",
    transport: "http",
    url: "https://gitlab.com/api/v4/mcp",
    auth: oauth,
    docsUrl: "https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_server/",
    icon: "/mcp-icons/gitlab.svg",
  },
  {
    id: "vercel",
    name: "Vercel",
    category: "Hosting",
    description: "Projects, deployments, build logs, and Vercel documentation.",
    transport: "http",
    url: "https://mcp.vercel.com",
    auth: oauth,
    docsUrl: "https://vercel.com/docs/mcp/vercel-mcp",
    icon: "/mcp-icons/vercel.svg",
  },
  {
    id: "netlify",
    name: "Netlify",
    category: "Hosting",
    description: "Create, deploy, and manage Netlify sites, forms, and environment variables.",
    transport: "http",
    url: "https://mcp.netlify.com/mcp",
    auth: oauth,
    docsUrl: "https://docs.netlify.com/build/build-with-ai/netlify-mcp-server/",
    icon: "/mcp-icons/netlify.svg",
  },
  {
    id: "supabase",
    name: "Supabase",
    category: "Hosting",
    description: "Manage Supabase projects, run SQL, inspect tables, and read logs.",
    transport: "http",
    url: "https://mcp.supabase.com/mcp",
    auth: oauth,
    docsUrl: "https://supabase.com/docs/guides/getting-started/mcp",
    icon: "/mcp-icons/supabase.svg",
  },
  {
    id: "neon",
    name: "Neon",
    category: "Hosting",
    description: "Serverless Postgres: create branches, run queries, and plan migrations.",
    transport: "http",
    url: "https://mcp.neon.tech/mcp",
    auth: oauth,
    docsUrl: "https://neon.com/docs/ai/neon-mcp-server",
    icon: "/mcp-icons/neon.svg",
  },
  {
    id: "prisma",
    name: "Prisma Postgres",
    category: "Hosting",
    description: "Provision Prisma Postgres databases, manage backups, and run queries.",
    transport: "http",
    url: "https://mcp.prisma.io/mcp",
    auth: oauth,
    docsUrl: "https://www.prisma.io/docs/postgres/integrations/mcp-server",
    icon: "/mcp-icons/prisma.svg",
  },
  {
    id: "railway",
    name: "Railway",
    category: "Hosting",
    description: "Deploy services, manage environments and variables, and read Railway logs.",
    transport: "http",
    url: "https://mcp.railway.com/mcp",
    auth: oauth,
    docsUrl: "https://docs.railway.com/reference/mcp-server",
    icon: "/mcp-icons/railway.svg",
  },
  {
    id: "upstash",
    name: "Upstash",
    category: "Hosting",
    description: "Manage Upstash Redis databases, backups, and usage stats.",
    transport: "http",
    url: "https://mcp.upstash.com/mcp",
    auth: oauth,
    docsUrl: "https://upstash.com/docs/redis/integrations/mcp",
    icon: "/mcp-icons/upstash.svg",
  },
  {
    id: "buildkite",
    name: "Buildkite",
    category: "Engineering",
    description: "Pipelines, builds, jobs, and test results from Buildkite CI.",
    transport: "http",
    url: "https://mcp.buildkite.com/mcp",
    auth: oauth,
    docsUrl: "https://buildkite.com/docs/apis/mcp-server",
    icon: "/mcp-icons/buildkite.svg",
  },
  {
    id: "sanity",
    name: "Sanity",
    category: "Knowledge",
    description: "Query and edit Sanity content, schemas, and releases.",
    transport: "http",
    url: "https://mcp.sanity.io",
    auth: oauth,
    docsUrl: "https://www.sanity.io/docs/compute-and-ai/mcp-server",
    icon: "/mcp-icons/sanity.svg",
  },
  {
    id: "shortcut",
    name: "Shortcut",
    category: "Engineering",
    description: "Stories, epics, iterations, and workflows in Shortcut.",
    transport: "http",
    url: "https://mcp.shortcut.com/mcp",
    auth: oauth,
    docsUrl: "https://developer.shortcut.com/",
    icon: "/mcp-icons/shortcut.svg",
  },
  {
    id: "jam",
    name: "Jam",
    category: "Engineering",
    description: "Bug reports with console logs, network requests, and repro steps from Jam.",
    transport: "http",
    url: "https://mcp.jam.dev/mcp",
    auth: oauth,
    docsUrl: "https://jam.dev/docs/debug-a-jam/mcp",
    icon: "/mcp-icons/jam.png",
  },
  {
    id: "launchdarkly",
    name: "LaunchDarkly",
    category: "Engineering",
    description: "Create, inspect, and roll out LaunchDarkly feature flags.",
    transport: "http",
    url: "https://mcp.launchdarkly.com/mcp",
    auth: oauth,
    docsUrl: "https://launchdarkly.com/docs/home/getting-started/mcp",
    icon: "/mcp-icons/launchdarkly.png",
  },
  {
    id: "posthog",
    name: "PostHog",
    category: "Analytics",
    description: "Product analytics, feature flags, experiments, and error tracking in PostHog.",
    transport: "http",
    url: "https://mcp.posthog.com/mcp",
    auth: oauth,
    docsUrl: "https://posthog.com/docs/model-context-protocol",
    icon: "/mcp-icons/posthog.svg",
  },
  {
    id: "grafana",
    name: "Grafana",
    category: "Observability",
    description: "Dashboards, Prometheus and Loki queries, alerts, and incidents in Grafana Cloud.",
    transport: "http",
    url: "https://mcp.grafana.com/mcp",
    auth: oauth,
    docsUrl: "https://grafana.com/docs/grafana-cloud/",
    icon: "/mcp-icons/grafana.svg",
  },
  {
    id: "newrelic",
    name: "New Relic",
    category: "Observability",
    description: "Run NRQL, inspect entities, alerts, and incidents in New Relic.",
    transport: "http",
    url: "https://mcp.newrelic.com/mcp/",
    auth: oauth,
    docsUrl: "https://docs.newrelic.com/docs/agentic-ai/mcp/overview/",
    icon: "/mcp-icons/newrelic.svg",
  },
  {
    id: "axiom",
    name: "Axiom",
    category: "Observability",
    description: "Query logs, traces, and events in Axiom datasets with APL.",
    transport: "http",
    url: "https://mcp.axiom.co/mcp",
    auth: oauth,
    docsUrl: "https://axiom.co/docs/console/intelligence/mcp-server",
    icon: "/mcp-icons/axiom.png",
  },
  {
    id: "honeycomb",
    name: "Honeycomb",
    category: "Observability",
    description: "Query traces, SLOs, triggers, and boards in Honeycomb.",
    transport: "http",
    url: "https://mcp.honeycomb.io/mcp",
    auth: oauth,
    docsUrl: "https://docs.honeycomb.io/integrations/mcp/",
    icon: "/mcp-icons/honeycomb.png",
  },
  {
    id: "amplitude",
    name: "Amplitude",
    category: "Analytics",
    description: "Charts, dashboards, cohorts, and experiments from Amplitude analytics.",
    transport: "http",
    url: "https://mcp.amplitude.com/mcp",
    auth: oauth,
    docsUrl: "https://amplitude.com/docs/amplitude-ai/amplitude-mcp",
    icon: "/mcp-icons/amplitude.png",
  },
  {
    id: "mixpanel",
    name: "Mixpanel",
    category: "Analytics",
    description: "Ask questions about events, funnels, and retention in Mixpanel.",
    transport: "http",
    url: "https://mcp.mixpanel.com/mcp",
    auth: oauth,
    docsUrl: "https://docs.mixpanel.com/docs/features/mcp",
    icon: "/mcp-icons/mixpanel.svg",
  },
  {
    id: "airtable",
    name: "Airtable",
    category: "Productivity",
    description: "Read and update Airtable bases, tables, and records.",
    transport: "http",
    url: "https://mcp.airtable.com/mcp",
    auth: oauth,
    docsUrl: "https://support.airtable.com/docs/using-the-airtable-mcp-server",
    icon: "/mcp-icons/airtable.svg",
  },
  {
    id: "coda",
    name: "Coda",
    category: "Knowledge",
    description: "Search, read, and edit Coda docs, pages, and tables.",
    transport: "http",
    url: "https://coda.io/apis/mcp",
    auth: oauth,
    docsUrl: "https://coda.io/developers",
    icon: "/mcp-icons/coda.svg",
  },
  {
    id: "monday",
    name: "monday.com",
    category: "Productivity",
    description: "Boards, items, updates, and workflows across monday.com.",
    transport: "http",
    url: "https://mcp.monday.com/mcp",
    auth: oauth,
    docsUrl: "https://developer.monday.com/apps/docs/mondaycom-mcp-integration",
    icon: "/mcp-icons/monday.png",
  },
  {
    id: "todoist",
    name: "Todoist",
    category: "Productivity",
    description: "Tasks, projects, labels, and due dates in Todoist.",
    transport: "http",
    url: "https://ai.todoist.net/mcp",
    auth: oauth,
    docsUrl: "https://www.todoist.com/help/articles/use-todoist-with-ai-assistants",
    icon: "/mcp-icons/todoist.svg",
  },
  {
    id: "miro",
    name: "Miro",
    category: "Design",
    description: "Read boards and create diagrams, sticky notes, and frames in Miro.",
    transport: "http",
    url: "https://mcp.miro.com/",
    auth: oauth,
    docsUrl: "https://developers.miro.com/docs/miro-mcp",
    icon: "/mcp-icons/miro.svg",
  },
  {
    id: "canva",
    name: "Canva",
    category: "Design",
    description: "Search, create, and export Canva designs.",
    transport: "http",
    url: "https://mcp.canva.com/mcp",
    auth: oauth,
    docsUrl: "https://www.canva.dev/docs/connect/canva-mcp-server-setup/",
    icon: "/mcp-icons/canva.jpg",
  },
  {
    id: "egnyte",
    name: "Egnyte",
    category: "Knowledge",
    description: "Search and read documents stored in Egnyte.",
    transport: "http",
    url: "https://mcp-server.egnyte.com/mcp",
    auth: oauth,
    docsUrl: "https://developers.egnyte.com/",
    icon: "/mcp-icons/egnyte.svg",
  },
  {
    id: "granola",
    name: "Granola",
    category: "Productivity",
    description: "Search meeting notes and transcripts captured by Granola.",
    transport: "http",
    url: "https://mcp.granola.ai/mcp",
    auth: oauth,
    docsUrl: "https://docs.granola.ai/",
    icon: "/mcp-icons/granola.svg",
  },
  {
    id: "fireflies",
    name: "Fireflies",
    category: "Productivity",
    description: "Meeting transcripts, summaries, and action items from Fireflies.",
    transport: "http",
    url: "https://api.fireflies.ai/mcp",
    auth: oauth,
    docsUrl: "https://docs.fireflies.ai/",
    icon: "/mcp-icons/fireflies.png",
  },
  {
    id: "make",
    name: "Make",
    category: "Productivity",
    description: "Run and manage Make scenarios as agent tools.",
    transport: "http",
    url: "https://mcp.make.com",
    auth: oauth,
    docsUrl: "https://developers.make.com/mcp-server",
    icon: "/mcp-icons/make.svg",
  },
  {
    id: "productboard",
    name: "Productboard",
    category: "Productivity",
    description: "Customer feedback, features, and roadmaps in Productboard.",
    transport: "http",
    url: "https://mcp.productboard.com/mcp",
    auth: oauth,
    docsUrl: "https://developer.productboard.com/",
    icon: "/mcp-icons/productboard.svg",
  },

  // ── Paste a token ─────────────────────────────────────────────────────────────────────
  {
    id: "github",
    name: "GitHub",
    category: "Engineering",
    description: "Repositories, issues, pull requests, and code search via GitHub's hosted MCP.",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    auth: {
      kind: "token",
      placement: bearer,
      label: "Personal access token",
      createUrl: "https://github.com/settings/personal-access-tokens/new",
      hint: "Create a fine-grained token and grant only the repositories and permissions your agents need.",
      validatesOn: "connect",
      probeToken: `github_pat_11AAAAAAA0000000000000_${"0".repeat(59)}`,
    },
    docsUrl: "https://github.com/github/github-mcp-server",
    icon: "/mcp-icons/github.svg",
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    category: "AI & Search",
    description: "Search models, datasets, Spaces, and papers on the Hugging Face Hub.",
    transport: "http",
    url: "https://huggingface.co/mcp",
    auth: {
      kind: "token",
      placement: bearer,
      label: "Access token",
      createUrl: "https://huggingface.co/settings/tokens",
      hint: "A read token is enough. Without one you get anonymous access with lower limits.",
      optional: true,
      validatesOn: "connect",
    },
    docsUrl: "https://huggingface.co/docs/hub/en/hf-mcp-server",
    icon: "/mcp-icons/huggingface.svg",
  },
  {
    id: "render",
    name: "Render",
    category: "Hosting",
    description: "Services, deploys, logs, metrics, and Postgres on Render.",
    transport: "http",
    url: "https://mcp.render.com/mcp",
    auth: {
      kind: "token",
      placement: bearer,
      label: "API key",
      createUrl: "https://dashboard.render.com/u/settings#api-keys",
      hint: "Create an API key in your Render account settings.",
      validatesOn: "use",
    },
    docsUrl: "https://render.com/docs/mcp-server",
    icon: "/mcp-icons/render.svg",
  },
  {
    id: "postman",
    name: "Postman",
    category: "Engineering",
    description: "Collections, environments, workspaces, and API specs in Postman.",
    transport: "http",
    url: "https://mcp.postman.com/mcp",
    auth: {
      kind: "token",
      placement: bearer,
      label: "API key",
      createUrl: "https://web.postman.co/settings/me/api-keys",
      hint: "Generate a Postman API key from your account settings.",
      validatesOn: "connect",
      probeToken: `PMAK-${"0".repeat(24)}-${"0".repeat(34)}`,
    },
    docsUrl: "https://learning.postman.com/docs/developer/postman-api/postman-mcp-server/",
    icon: "/mcp-icons/postman.svg",
  },
  {
    id: "context7",
    name: "Context7",
    category: "AI & Search",
    description: "Up-to-date library documentation and code examples for coding agents.",
    transport: "http",
    url: "https://mcp.context7.com/mcp",
    auth: {
      kind: "token",
      placement: { in: "header", header: "CONTEXT7_API_KEY" },
      label: "API key",
      createUrl: "https://context7.com/dashboard",
      hint: "Optional. A key raises your rate limits.",
      optional: true,
      validatesOn: "use",
    },
    docsUrl: "https://github.com/upstash/context7",
    icon: "/mcp-icons/context7.png",
  },
  {
    id: "exa",
    name: "Exa",
    category: "AI & Search",
    description: "Neural web search, code search, and page crawling with Exa.",
    transport: "http",
    url: "https://mcp.exa.ai/mcp",
    auth: {
      kind: "token",
      placement: { in: "query", param: "exaApiKey" },
      label: "API key",
      createUrl: "https://dashboard.exa.ai/api-keys",
      hint: "Optional. Without a key Exa applies free-tier limits.",
      optional: true,
      validatesOn: "use",
    },
    docsUrl: "https://docs.exa.ai/reference/exa-mcp",
    icon: "/mcp-icons/exa.svg",
  },
  {
    id: "tavily",
    name: "Tavily",
    category: "AI & Search",
    description: "Real-time web search, extraction, and crawling built for agents.",
    transport: "http",
    url: "https://mcp.tavily.com/mcp/",
    auth: {
      kind: "token",
      placement: bearer,
      label: "API key",
      createUrl: "https://app.tavily.com/home",
      hint: "Copy your API key from the Tavily dashboard.",
      validatesOn: "connect",
    },
    docsUrl: "https://docs.tavily.com/documentation/mcp",
    icon: "/mcp-icons/tavily.svg",
  },
  {
    id: "firecrawl",
    name: "Firecrawl",
    category: "AI & Search",
    description: "Scrape, crawl, and extract structured data from websites.",
    transport: "http",
    url: "https://mcp.firecrawl.dev/{token}/v2/mcp",
    auth: {
      kind: "token",
      placement: { in: "path" },
      label: "API key",
      createUrl: "https://www.firecrawl.dev/app/api-keys",
      hint: "Copy your API key (starts with fc-) from the Firecrawl dashboard.",
      validatesOn: "use",
    },
    docsUrl: "https://docs.firecrawl.dev/mcp-server",
    icon: "/mcp-icons/firecrawl.png",
  },
];

export function findPresetById(
  id: string,
  presets: readonly McpServerPreset[] = KNOWN_MCP_PRESETS,
): McpServerPreset | undefined {
  return presets.find((preset) => preset.id === id);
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
