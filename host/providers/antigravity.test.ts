import { describe, expect, test } from "bun:test";
import { resolveAcpCommand } from "./acp";
import { AntigravityProvider, antigravitySessionMeta } from "./antigravity";

describe("antigravitySessionMeta", () => {
  test("エージェントが systemPrompt.append を宣言していて指示があるときだけ _meta を返す", () => {
    const caps = { _meta: { antigravity: { systemPrompt: { append: true } } } };
    expect(antigravitySessionMeta({ cwd: "/x", appendSystemPrompt: "mermaidで描く" }, caps))
      .toEqual({ antigravity: { systemPrompt: { append: "mermaidで描く" } } });
    expect(antigravitySessionMeta({ cwd: "/x" }, caps)).toBeUndefined();
    expect(antigravitySessionMeta({ cwd: "/x", appendSystemPrompt: "mermaidで描く" }, {})).toBeUndefined();
    expect(antigravitySessionMeta({ cwd: "/x", appendSystemPrompt: "mermaidで描く" }, { _meta: { antigravity: { systemPrompt: { append: false } } } }))
      .toBeUndefined();
  });
});

describe("AntigravityProvider", () => {
  test("既定の id は antigravity で、コマンドは agy acp になる", () => {
    const p = new AntigravityProvider();
    expect(p.id).toBe("antigravity");
    expect(resolveAcpCommand({ cwd: "/x" }, { id: "antigravity", defaultCmd: "agy", defaultArgs: ["acp"] }))
      .toEqual({ cmd: "agy", args: ["acp"] });
  });
});
