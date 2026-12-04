import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_REFS, type AssistantRef } from "../contracts/assistant";

// Tagged workspace items (`@` references, `/` skills, and dragged Media Library folders) are validated on the server
// against the caller's workspace, stored with server-verified titles, and handed to the AI with exact tool IDs.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-refs-"));
process.env.APP_SECRET = "assistant-refs-secret";

const { createUser } = await import("./users");
const app = (await import("./boot")).default;
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { libraryDb } = await import("./library/db");
const { homeOf } = await import("./library/access");
const { REF_NOT_HERE, parseRefs, refMarks, refsSaid } = await import("./assistant-refs");
type View = import("../contracts/assistant").AssistantView;

const json = (body: unknown, extra: Record<string, string> = {}) => ({
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

async function person(name: string) {
  createUser(name, "password1");
  const mac = pairDevice(name, `${name}'s Mac`);
  await saveSettings(
    { ...structuredClone(DEFAULT_SETTINGS), instances: [{ id: "claude", driver: "claude", name: "Claude", enabled: true, device: mac.device.id }] },
    name,
  );
  const d = libraryDb();
  d.prepare("INSERT INTO libraries (id, workspace_id, name, storage_kind, created_at) VALUES (?, ?, 'Library', 'local', 0)").run(`lib_${name}`, homeOf(name));
  d.prepare("INSERT INTO collections (id, library_id, name, kind, created_by, created_at) VALUES (?, ?, ?, 'manual', ?, 0)").run(
    `col_${name}`,
    `lib_${name}`,
    `Tiny Acrobatics ${name} footage`,
    name,
  );
  const login = await app.request("/api/auth/login", { method: "POST", ...json({ username: name, password: "password1" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const device = { authorization: `Bearer ${mac.token}` };
  return {
    cookie,
    send: (body: Record<string, unknown>) => app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie }) }),
    addSkill: (skill: { name: string; when: string; body: string; place: string }) =>
      app.request("/api/skills", { method: "POST", ...json(skill, { cookie }) }),
    claim: async () => (await (await app.request("/api/devices/relay/wait", { method: "POST", ...json({}, device) })).json()) as { id: string; user: string },
    answer: (id: string, text: string) => app.request(`/api/devices/relay/${id}/done`, { method: "POST", ...json({ text }, device) }),
  };
}

describe("parseRefs", () => {
  it("deduplicates by kind+id+subId and rejects invalid shapes or exceeding MAX_REFS", () => {
    expect(parseRefs(undefined)).toEqual([]);
    expect(
      parseRefs([
        { kind: "libraryFolder", id: "col_1" },
        { kind: "libraryFolder", id: "col_1" },
        { kind: "workshopPiece", id: "ses_1", subId: "doc_1" },
      ]),
    ).toEqual([
      { kind: "libraryFolder", id: "col_1" },
      { kind: "workshopPiece", id: "ses_1", subId: "doc_1" },
    ]);
    expect(() => parseRefs("not-an-array")).toThrow();
    expect(() => parseRefs([{ kind: "unknown", id: "1" }])).toThrow();
    expect(() => parseRefs([{ kind: "workshop", id: "" }])).toThrow();
    const tooMany = Array.from({ length: MAX_REFS + 1 }, (_, i) => ({ kind: "workshop", id: `s${i}` }));
    expect(() => parseRefs(tooMany)).toThrow();
  });
});

describe("refsSaid and refMarks", () => {
  it("formats exact tool IDs for workspace items and explicit skill_read lines for skills", () => {
    const refs: AssistantRef[] = [
      { kind: "libraryFolder", id: "col_1", subId: "lib_1", title: "Winter Campaign", detail: "Media Library" },
      { kind: "workshopPiece", id: "ses_1", subId: "doc_2", title: "Ad copy", detail: "Tiny Acrobatics Launch" },
      { kind: "knowledge", id: "src_1", title: "Brand Voice", detail: "Knowledge" },
      { kind: "carouselStyle", id: "car_1", title: "Clean Grid", detail: "Carousel style" },
      { kind: "skill", id: "sk_1", title: "hook-doctor", detail: "Skill" },
    ];
    const said = refsSaid(refs);
    expect(said).toContain("folder id col_1");
    expect(said).toContain("media_search folder");
    expect(said).toContain("session id ses_1, doc id doc_2");
    expect(said).toContain("file id src_1; read with workspace_files");
    expect(said).toContain('pass look: "Clean Grid" to design_get');
    expect(said).toContain('Call skill_read with that name and follow it for this reply.');
    expect(said).toContain('"hook-doctor"');

    expect(refMarks(refs)).toEqual([
      "[library folder: Winter Campaign, id col_1]",
      "[piece: Ad copy in Tiny Acrobatics Launch, session ses_1, doc doc_2]",
      "[knowledge: Brand Voice, id src_1]",
      "[carousel style: Clean Grid, id car_1]",
      "[skill: hook-doctor]",
    ]);
  });
});

describe("tagged refs on POST /api/assistant/turn", () => {
  it("resolves workspace folders and skills, stores server-verified titles, and injects exact IDs into the AI prompt", async () => {
    const p = await person("ada");
    const createdSkill = await p.addSkill({
      name: "hook-check",
      when: "Tighten video hooks before editing",
      body: "Rewrite the first three seconds for clarity.",
      place: "assistant",
    });
    expect(createdSkill.status).toBe(201);
    const skill = (await createdSkill.json()) as { id: string };

    const r = await p.send({
      text: "Cut a reel from this folder",
      refs: [
        { kind: "libraryFolder", id: "col_ada" },
        { kind: "libraryFolder", id: "col_ada" },
        { kind: "skill", id: skill.id },
      ],
    });
    expect(r.status).toBe(202);
    const v = (await r.json()) as View;
    const asked = v.messages.at(-2)!;
    expect(asked.refs).toEqual([
      { kind: "libraryFolder", id: "col_ada", subId: "lib_ada", title: "Tiny Acrobatics ada footage", detail: "Media Library" },
      { kind: "skill", id: skill.id, title: "hook-check", detail: "Skill" },
    ]);

    const job = await p.claim();
    expect(job.user).toContain("folder id col_ada");
    expect(job.user).toContain('"hook-check"');
    expect(job.user).toContain("Call skill_read");
    await p.answer(job.id, "On it.");
  });

  it("refuses items from another user's workspace or missing IDs, and allows a ref alone with empty text", async () => {
    const p = await person("bea");
    await person("cal");

    const foreign = await p.send({ text: "Use this", refs: [{ kind: "libraryFolder", id: "col_cal" }] });
    expect(foreign.status).toBe(400);
    expect(await foreign.json()).toEqual({ error: REF_NOT_HERE });

    const missing = await p.send({ refs: [{ kind: "workshop", id: "ses_missing" }] });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: REF_NOT_HERE });

    const alone = await p.send({ refs: [{ kind: "libraryFolder", id: "col_bea" }] });
    expect(alone.status).toBe(202);
    const job = await p.claim();
    expect(job.user).toContain("folder id col_bea");
    await p.answer(job.id, "Done.");
  });
});
