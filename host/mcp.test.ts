import { describe, expect, test } from "bun:test";
import { normalizeClaudeMcpServer } from "./providers/claude";
import { normalizeCodexMcpServer } from "./providers/codex";

describe("MCP サーバー情報の正規化", () => {
  test("Claude の mcp_status 応答を共通の McpServerInfo に変換する", () => {
    expect(normalizeClaudeMcpServer({
      name: "claude.ai Gmail",
      status: "needs-auth",
      transport: "claudeai-proxy",
      scope: "claudeai",
      config: { type: "claudeai-proxy", url: "https://gmailmcp.googleapis.com/mcp/v1" },
    })).toEqual({
      name: "claude.ai Gmail",
      status: "needs-auth",
      transport: "claudeai-proxy",
      url: "https://gmailmcp.googleapis.com/mcp/v1",
      scope: "claudeai",
    });

    expect(normalizeClaudeMcpServer({
      name: "claude.ai Slack",
      status: "connected",
      config: { type: "claudeai-proxy", url: "https://mcp.slack.com/mcp" },
      source: "claudeai",
      tools: [{ name: "a" }, { name: "b" }],
    })).toEqual({
      name: "claude.ai Slack",
      status: "connected",
      transport: "claudeai-proxy",
      url: "https://mcp.slack.com/mcp",
      scope: "claudeai",
      toolsCount: 2,
    });

    expect(normalizeClaudeMcpServer({ name: "broken", status: "failed", error: "connection refused" })).toEqual({
      name: "broken",
      status: "failed",
      error: "connection refused",
    });

    expect(normalizeClaudeMcpServer({ name: "off", status: "disabled" }).status).toBe("disabled");
    expect(normalizeClaudeMcpServer({ name: "init", status: "connecting" }).status).toBe("pending");
    expect(normalizeClaudeMcpServer({ name: "mystery", status: "weird" }).status).toBe("unknown");
  });

  test("Codex の mcpServerStatus/list 応答を共通の McpServerInfo に変換する", () => {
    expect(normalizeCodexMcpServer({
      name: "codex-github",
      runtimeStatus: "authenticationRequired",
      authStatus: "notLoggedIn",
      httpOrigin: "https://github.example.com",
      tools: {},
      toolsError: null,
    })).toEqual({
      name: "codex-github",
      status: "needs-auth",
      authStatus: "notLoggedIn",
      url: "https://github.example.com",
      transport: "http",
      toolsCount: 0,
    });

    expect(normalizeCodexMcpServer({
      name: "codex-docs",
      runtimeStatus: "connected",
      authStatus: "oAuth",
      httpOrigin: "https://docs.example.com",
      tools: { search: {}, read: {} },
      toolsError: null,
    })).toEqual({
      name: "codex-docs",
      status: "connected",
      authStatus: "oAuth",
      url: "https://docs.example.com",
      transport: "http",
      toolsCount: 2,
    });

    expect(normalizeCodexMcpServer({
      name: "not-started-unauthed",
      runtimeStatus: "notStarted",
      authStatus: "notLoggedIn",
    }).status).toBe("needs-auth");

    expect(normalizeCodexMcpServer({
      name: "failed-srv",
      runtimeStatus: "failed",
      authStatus: "unknown",
      toolsError: "boom",
    })).toEqual({
      name: "failed-srv",
      status: "failed",
      authStatus: "unknown",
      error: "boom",
    });
  });
});
