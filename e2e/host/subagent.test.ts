import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectDirName } from "../../host/transcript";
import { CLEAN, killStrays, startHost, type Host } from "./harness";

afterAll(killStrays);

describe("サブエージェントの途中経過", () => {
  let h: Host;
  beforeAll(async () => { h = await startHost(); await h.open(); });
  afterAll(async () => { expect(await h.stop()).toEqual(CLEAN); });

  const agentRow = () => h.eval<{ children: string[]; more: string | null; progress: string | null } | null>(`(() => {
    const el = [...document.querySelectorAll(".conv:not([hidden]) .item.tool")].find((e) => e.querySelector(".name").textContent === "Agent");
    if (!el) return null;
    return {
      children: [...el.querySelectorAll(".child")].map((c) => c.className + " " + c.textContent),
      more: el.querySelector(".more")?.textContent ?? null,
      progress: el.querySelector(".progress")?.textContent ?? null,
    };
  })()`);

  test("Agent の行の下に、中で動いたツールの直近5件と、残りの数を出す", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:subagent");

    expect(await agentRow()).toEqual({
      children: [
        "child is-done ✓Readdoc3.md", "child is-done ✓Readdoc4.md", "child is-done ✓Readdoc5.md", "child is-done ✓Readdoc6.md", "child is-error ✗GrepTODO",
      ],
      more: "ほか 3 件",
      // 終わった後は経過時間を出さない
      progress: null,
    });
  });

  test("動いている間は、今していることとツールの回数・経過時間を出す", async () => {
    const tab = await h.tab();
    h.send({ type: "prompt", tab, text: "scenario:subagent" });

    await h.until(async () => ((await agentRow())?.progress ?? "").includes("ツール"), "進み具合");
    expect((await agentRow())!.progress).toMatch(/^.+ を実行 · ツール \d+ 回 · 1分\d+秒$/);
    await h.until(() => h.messages.some((m) => m.type === "state" && m.tab === tab && m.busy === false), "応答の完了");
  });

  test("サブエージェントへの指示や途中の文章は、会話に出さない", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:subagent");

    const texts = (await h.items()).map((i) => i.text);
    expect(texts.some((t) => t.includes("サブエージェントへの指示"))).toBe(false);
    expect(texts.at(-1)).toBe("調べ終わりました。");
  });

  test("Agent カードの「セッション ↗」をクリックするとサブエージェントの全履歴が見られ、「← 戻る」で親会話へ戻れる", async () => {
    const tab = await h.tab();
    await h.ask(tab, "scenario:subagent");

    // 親会話の Agent カードにあるボタンをクリックしてサブエージェントを開く
    const clicked = await h.eval<boolean>(`(() => {
      const btn = document.querySelector(".conv:not([hidden]) .item.tool.subagent .subagent-open");
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    expect(clicked).toBe(true);

    await h.until(() => h.eval<boolean>(`emakicc.isSubagentOpen()`), "サブエージェント画面が開く");
    const bar = await h.eval<{ title: string; type: string; meta: string }>(`({
      title: document.querySelector("#subagent-bar .title")?.textContent ?? "",
      type: document.querySelector("#subagent-bar .type")?.textContent ?? "",
      meta: document.querySelector("#subagent-bar .meta")?.textContent ?? "",
    })`);
    expect(bar.type).toBe("general-purpose");
    expect(bar.meta).toContain("完了");

    // サブエージェントの画面では、親では5件に絞られていたツール8件すべて・指示・最終結果が見える
    const subItems = await h.items();
    expect(subItems[0]).toEqual({ cls: "item user", text: "サブエージェントへの指示" });
    expect(subItems.filter((i) => i.cls.includes("item tool")).length).toBe(8);
    expect(subItems.at(-1)?.text).toBe("1行目は # Title");

    // 上部バーの「← 戻る」で親会話へ戻る
    await h.eval(`document.querySelector("#subagent-bar .back").click()`);
    await h.until(() => h.eval<boolean>(`!emakicc.isSubagentOpen()`), "親会話へ戻る");
    expect((await h.items()).at(-1)?.text).toBe("調べ終わりました。");
  });

  test("実行中のサブエージェントを開くとライブでツールが追記され、完了時にバーも完了表示へ切り替わる", async () => {
    const tab = await h.tab();
    const from = h.messages.length;
    h.send({ type: "prompt", tab, text: "scenario:subagent" });

    // 実行中に Agent カードが出たらすぐ開く
    await h.until(() => h.eval<boolean>(`!!document.querySelector(".conv:not([hidden]) .item.tool.subagent .subagent-open")`), "Agent カード出現");
    await h.eval(`document.querySelector(".conv:not([hidden]) .item.tool.subagent .subagent-open").click()`);
    await h.until(() => h.eval<boolean>(`emakicc.isSubagentOpen()`), "実行中のサブエージェント画面が開く");

    // 完了するまでに 8 件すべてのツールと最終応答がライブ反映される
    await h.until(() => h.messages.slice(from).some((m) => m.type === "state" && m.tab === tab && m.busy === false), "親ターン完了");
    await h.until(async () => (await h.items()).filter((i) => i.cls.includes("item tool")).length === 8, "全8ツールが反映");
    await h.until(async () => (await h.eval<string>(`document.querySelector("#subagent-bar .meta")?.textContent ?? ""`)).includes("完了"), "バーが完了へ更新");
  });

  test("過去セッションを再開したときも、ディスク上の agent-<id>.jsonl からサブエージェントの全履歴を読み込んで表示できる", async () => {
    const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const agentId = "f00d1234";
    const projDir = join(h.home, ".claude", "projects", projectDirName(h.cwd));
    const subDir = join(projDir, sessionId, "subagents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(projDir, `${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: "過去の依頼" } }),
        JSON.stringify({ type: "assistant", isSidechain: false, message: { id: "pm1", role: "assistant", content: [{ type: "tool_use", id: "toolu_disk_1", name: "Agent", input: { description: "ディスク履歴の調査", subagent_type: "Explore", prompt: "過去ログを確認して" } }] } }),
        JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_disk_1", content: "確認しました" }] }, toolUseResult: { agentId, status: "completed", totalToolUseCount: 1 } }),
        JSON.stringify({ type: "assistant", isSidechain: false, message: { id: "pm2", role: "assistant", content: [{ type: "text", text: "完了報告です。" }] } }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(subDir, `agent-${agentId}.jsonl`),
      [
        JSON.stringify({ type: "user", isSidechain: true, agentId, message: { role: "user", content: "過去ログを確認して" } }),
        JSON.stringify({ type: "assistant", isSidechain: true, agentId, message: { id: "sm1", role: "assistant", content: [{ type: "text", text: "サブエージェント側の詳細ログです。" }, { type: "tool_use", id: "sub_edit", name: "Edit", input: { file_path: "a.ts", old_string: "old", new_string: "new" } }] } }),
        JSON.stringify({ type: "user", isSidechain: true, agentId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "sub_edit", content: "ok" }] }, toolUseResult: { originalFile: "old\n", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }] } }),
      ].join("\n") + "\n",
    );

    const tab = await h.tab({ resume: sessionId, loadFrom: sessionId });
    await h.until(async () => (await h.eval<string | null>(`emakicc.nearestSubagent()`)) === "toolu_disk_1", "再開した親会話に Agent カードが出る");

    // subagent.open RPC で開くと agent-<id>.jsonl が読み込まれる
    h.send({ type: "subagent.open", tab, tool: "toolu_disk_1", id: 901 });
    await h.until(() => h.messages.some((m) => m.type === "result" && m.id === 901), "subagent.open 応答");
    expect(h.messages.find((m) => m.type === "result" && m.id === 901)?.value).toBe(true);
    await h.until(() => h.eval<boolean>(`emakicc.isSubagentOpen()`), "ディスク由来のサブエージェント表示");

    const subItems = await h.items();
    expect(subItems.some((i) => i.text.includes("サブエージェント側の詳細ログです。"))).toBe(true);

    // サブエージェント内の編集も diff RPC で取得できる
    h.send({ type: "diff", tab, tool: "sub_edit", id: 902 });
    await h.until(() => h.messages.some((m) => m.type === "result" && m.id === 902), "diff 応答");
    expect(h.messages.find((m) => m.type === "result" && m.id === 902)?.value).toEqual({ path: "a.ts", before: "old\n", after: "new\n", patch: null });
  });
});
