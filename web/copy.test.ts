import { describe, expect, test } from "bun:test";
import { codeText, lastResponse } from "./copy";
import type { Item } from "../host/conversation";

const user = (text: string): Item => ({ kind: "user", text });
const text = (t: string): Item => ({ kind: "text", text: t, streaming: false });
const tool: Item = { kind: "tool", id: "t", name: "Read", input: {}, status: "done" };

describe("直近の応答の取り出し", () => {
  test("最後の質問より後の文章を、ツールの表示は除いて、空行でつないで返す", () => {
    const items = [user("a"), text("古い応答"), user("b"), text("前半"), tool, text("後半")];

    expect(lastResponse(items)).toBe("前半\n\n後半");
  });

  test("応答がまだない・文章がないときは null", () => {
    expect(lastResponse([])).toBeNull();
    expect(lastResponse([user("a")])).toBeNull();
    expect(lastResponse([user("a"), tool])).toBeNull();
  });

  test("質問が1つもない会話(再開した記録など)でも、末尾の文章を返す", () => {
    expect(lastResponse([text("x"), text("y")])).toBe("x\n\ny");
  });

  test("書きかけの応答も、今ある分を返す", () => {
    expect(lastResponse([user("a"), { kind: "text", text: "途中", streaming: true }])).toBe("途中");
  });
});

describe("コードの取り出し", () => {
  test("末尾の改行は落とし、行頭の字下げや途中の空行はそのまま残す", () => {
    expect(codeText("  a\n\n    b\n\n")).toBe("  a\n\n    b");
  });
});
