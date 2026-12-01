import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../jev", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jev")>()),
  ask: vi.fn(),
}));

import { ask } from "../jev";
import { checkDraft, FLAG_MIN } from "./rule-check";
import type { Document, Rule } from "./types";

beforeEach(() => vi.clearAllMocks());

const rule = (id: string, name: string, text: string): Rule =>
  ({ id, owner: "a", name, text, on: true, createdAt: 0, updatedAt: 0 }) as Rule;
const doc = (extra: Partial<Document> = {}): Document =>
  ({ blocks: [{ id: "b1", text: "Research shows floor time helps.", author: "ai" }], ...extra }) as Document;

describe("checking a draft against its rules", () => {
  it("flags only clear breaks of workspace rules, strongest first", async () => {
    vi.mocked(ask).mockResolvedValueOnce({
      rule0: { noul: 0.9 },
      rule1: { noul: FLAG_MIN - 0.05 },
      rule2: { noul: 0.96 },
    });
    const flags = await checkDraft(
      "k",
      doc({
        caption: { text: "How old was yours when they crawled?", author: "ai", at: 0 },
        pinned: { text: "Did you try this?", author: "ai", at: 0 },
      } as Partial<Document>),
      [
        rule("r1", "Show, don't claim", "Never say research shows without the finding."),
        rule("r2", "Write like you talk", "…"),
        rule("r3", "No vague claims", "Name the study."),
      ],
    );
    expect(flags.map((f) => f.name)).toEqual(["No vague claims", "Show, don't claim"]);
  });

  it("asks only one question per active workspace rule, never injecting caption or pinned question checks", async () => {
    vi.mocked(ask).mockResolvedValueOnce({});
    await checkDraft(
      "k",
      doc({
        caption: { text: "What worked for you?", author: "ai", at: 0 },
        pinned: { text: "Have you tried this?", author: "ai", at: 0 },
      } as Partial<Document>),
      [rule("r1", "A", "a"), rule("r2", "B", "b"), rule("r3", "Empty", "   ")],
    );
    expect(Object.keys(vi.mocked(ask).mock.calls[0][2])).toEqual(["rule0", "rule1"]);
  });

  it("asks nothing with no rules, even when caption and pinned comment contain questions", async () => {
    expect(
      await checkDraft(
        "k",
        doc({
          caption: { text: "How old was yours?", author: "ai", at: 0 },
          pinned: { text: "What did you notice?", author: "ai", at: 0 },
        } as Partial<Document>),
        [],
      ),
    ).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  });
});
