import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

const FAKE_CODEX = resolve(import.meta.dir, "../fake-codex.ts");
const FAKE_ACP = resolve(import.meta.dir, "../fake-acp.ts");

describe("MCP サーバー一覧と OAuth 認証 RPC", () => {
  let h: Host;
  beforeAll(async () => {
    h = await startHost({
      chat: {
        providers: {
          codex: { cmd: "bun", args: [FAKE_CODEX] },
          acp: { cmd: "bun", args: [FAKE_ACP] },
        },
      },
    });
    await h.open();
  });
  afterAll(async () => {
    expect(await h.stop()).toEqual(CLEAN);
  });

  test("Claude タブで mcp.list / mcp.auth / mcp.reconnect により未認証サーバーを接続済みへ更新できる", async () => {
    const tab = await h.tab();
    const list1 = await h.call<{ servers: any[]; pending: boolean }>({ type: "mcp.list", tab });
    expect(list1.pending).toBe(false);
    expect(list1.servers.map((s) => ({ name: s.name, status: s.status }))).toEqual([
      { name: "claude.ai Slack", status: "connected" },
      { name: "claude.ai Gmail", status: "needs-auth" },
      { name: "github-local", status: "needs-auth" },
    ]);

    const auth = await h.call<{ authUrl: string; requiresUserAction: boolean; callbackExpected: boolean }>({
      type: "mcp.auth",
      tab,
      name: "claude.ai Gmail",
    });
    expect(auth).toEqual({
      authUrl: "https://claude.ai/mock-oauth/gmail",
      requiresUserAction: true,
      callbackExpected: false,
    });

    const reconnected = await h.call<boolean>({ type: "mcp.reconnect", tab, name: "claude.ai Gmail" });
    expect(reconnected).toBe(true);

    const list2 = await h.call<{ servers: any[] }>({ type: "mcp.list", tab });
    const gmail = list2.servers.find((s) => s.name === "claude.ai Gmail");
    expect(gmail?.status).toBe("connected");
  });

  test("Codex タブで mcp.list / mcp.auth / mcp.reconnect が動く", async () => {
    const tab = await h.tab({ provider: "codex" });
    const list = await h.call<{ servers: any[] }>({ type: "mcp.list", tab });
    expect(list.servers).toEqual([
      {
        name: "codex-docs",
        status: "connected",
        authStatus: "oAuth",
        url: "https://docs.example.com",
        transport: "http",
        toolsCount: 1,
      },
      {
        name: "codex-github",
        status: "needs-auth",
        authStatus: "notLoggedIn",
        url: "https://github.example.com",
        transport: "http",
        toolsCount: 0,
      },
    ]);

    const auth = await h.call<{ authUrl: string; requiresUserAction: boolean; callbackExpected: boolean }>({
      type: "mcp.auth",
      tab,
      name: "codex-github",
    });
    expect(auth).toEqual({
      authUrl: "https://codex-auth.example.com/codex-github",
      requiresUserAction: true,
      callbackExpected: true,
    });

    expect(await h.call<boolean>({ type: "mcp.reconnect", tab, name: "codex-github" })).toBe(true);
  });

  test("未対応プロバイダ(ACP)や存在しないサーバーではエラー付きで応答しホストは落ちない", async () => {
    const acpTab = await h.tab({ provider: "acp" });
    const from = h.messages.length;
    const id = "mcp-acp-err";
    h.send({ type: "mcp.list", tab: acpTab, id });
    const res = await h.until(() => h.messages.slice(from).find((m) => m.type === "result" && m.id === id), "未対応応答");
    expect(res.value).toBeNull();
    expect(res.error).toContain("対応していません");

    const claudeTab = await h.tab();
    const id2 = "mcp-missing-err";
    h.send({ type: "mcp.auth", tab: claudeTab, name: "no-such-server", id: id2 });
    const res2 = await h.until(() => h.messages.slice(from).find((m) => m.type === "result" && m.id === id2), "不明サーバー応答");
    expect(res2.value).toBeNull();
    expect(res2.error).toContain("no-such-server");
  });
});
