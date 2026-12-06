import assert from "node:assert/strict";
import http from "node:http";
import type { FastifyRequest } from "fastify";
import { createMcpFastifyApp } from "@modelcontextprotocol/fastify";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";

/**
 * In-process remote MCP server (streamable HTTP, any path) with one `ping` tool.
 * `authorize` sees the raw request (path, query, headers) and decides whether to answer
 * or return 401, so tests can model header, query, and URL-path token placement.
 */
export async function startMockRemoteMcp(
  authorize: (req: FastifyRequest) => boolean,
): Promise<{ origin: string; url: string; requests: string[]; close: () => Promise<void> }> {
  const app = createMcpFastifyApp({ host: "127.0.0.1" });
  const requests: string[] = [];

  app.post("/*", async (req, reply) => {
    requests.push(req.url);
    if (!authorize(req)) {
      return reply.status(401).send({ error: "Unauthorized" });
    }

    const server = new Server(
      { name: "mock-remote-mcp", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler("tools/list", async () => ({
      tools: [
        {
          name: "ping",
          description: "Remote ping tool",
          inputSchema: { type: "object", properties: { tag: { type: "string" } } },
        },
      ],
    }));
    server.setRequestHandler("tools/call", async (callReq) => {
      if (callReq.params.name === "ping") {
        const tag = String((callReq.params.arguments as Record<string, unknown> | undefined)?.tag ?? "ok");
        return { content: [{ type: "text", text: `remote-pong:${tag}` }] };
      }
      return { isError: true, content: [{ type: "text", text: "Unknown tool" }] };
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);

    const webReq = new Request(`http://${req.headers.host ?? "127.0.0.1"}${req.url}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(req.body),
    });
    const webRes = await transport.handleRequest(webReq, { parsedBody: req.body });
    reply.status(webRes.status);
    webRes.headers.forEach((v, k) => reply.header(k, v));
    return reply.send(await webRes.text());
  });

  await app.listen({ host: "127.0.0.1", port: 0 });
  const addr = app.server.address();
  assert(addr && typeof addr === "object");
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    url: `${origin}/mcp`,
    requests,
    close: async () => {
      await app.close();
    },
  };
}

export type MockAuthorizeBehaviour =
  /** Validates client_id, redirect_uri, and PKCE, then redirects to a login page. */
  | "login"
  /** Sends the browser back to the redirect URI with error=invalid_request. */
  | "bounce-error"
  /** Shows an HTML error page (HTTP 200) about the redirect URI. */
  | "error-page"
  /** The user approves at once: redirects back to the redirect URI with a code and the state. */
  | "approve";

/**
 * A protected MCP endpoint plus its OAuth authorization server, the shape real vendors
 * expose: 401 + resource_metadata, RFC 9728 / RFC 8414 metadata, optional dynamic client
 * registration, and an authorize endpoint.
 */
export async function startMockOAuthMcp(options: {
  registration: boolean;
  authorize?: MockAuthorizeBehaviour;
}): Promise<{
  url: string;
  registrations: Array<{ client_id: string; redirect_uris: string[] }>;
  authorizeRequests: URL[];
  tokenRequests: URLSearchParams[];
  close: () => Promise<void>;
}> {
  const registrations: Array<{ client_id: string; redirect_uris: string[] }> = [];
  const authorizeRequests: URL[] = [];
  const tokenRequests: URLSearchParams[] = [];
  let origin = "";

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/mcp") {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ error: "invalid_token" }));
      return;
    }
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      json(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        ...(options.registration ? { registration_endpoint: `${origin}/register` } : {}),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
      return;
    }
    if (url.pathname === "/register" && req.method === "POST" && options.registration) {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = JSON.parse(raw) as { redirect_uris: string[] };
        const client = { ...body, client_id: `mock-client-${registrations.length + 1}` };
        registrations.push(client);
        json(res, 201, { ...client, client_id_issued_at: Math.floor(Date.now() / 1000) });
      });
      return;
    }
    if (url.pathname === "/authorize") {
      authorizeRequests.push(url);
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const behaviour = options.authorize ?? "login";
      if (behaviour === "bounce-error") {
        const back = new URL(redirectUri);
        back.searchParams.set("error", "invalid_request");
        back.searchParams.set("error_description", "redirect_uri is not allowed");
        res.writeHead(302, { location: back.toString() });
        res.end();
        return;
      }
      if (behaviour === "error-page") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>Oops</h1><p>Invalid redirect_uri for this application.</p></body></html>");
        return;
      }
      const client = registrations.find((r) => r.client_id === url.searchParams.get("client_id"));
      const valid =
        client?.redirect_uris.includes(redirectUri) &&
        url.searchParams.get("code_challenge_method") === "S256" &&
        Boolean(url.searchParams.get("code_challenge"));
      if (!valid) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("invalid_client");
        return;
      }
      if (behaviour === "approve") {
        const back = new URL(redirectUri);
        back.searchParams.set("code", "mock-code");
        const state = url.searchParams.get("state");
        if (state) back.searchParams.set("state", state);
        res.writeHead(302, { location: back.toString() });
        res.end();
        return;
      }
      res.writeHead(302, { location: `${origin}/login?next=consent` });
      res.end();
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const form = new URLSearchParams(raw);
        tokenRequests.push(form);
        if (form.get("grant_type") !== "authorization_code" || form.get("code") !== "mock-code") {
          json(res, 400, { error: "invalid_grant" });
          return;
        }
        json(res, 200, {
          access_token: "mock-access-token",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "mock-refresh-token",
        });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  origin = `http://127.0.0.1:${addr.port}`;
  return {
    url: `${origin}/mcp`,
    registrations,
    authorizeRequests,
    tokenRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
