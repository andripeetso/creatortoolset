import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_REFS, type AssistantRef } from "../contracts/assistant";

// Tagged workspace items (`@` references, `/` skills, and dragged Media Library folders) are validated on the server
// against the caller's workspace, stored with server-verified titles, and handed to the AI with exact tool IDs.
process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "assistant-refs-"));
process.env.APP_SECRET = "assistant-refs-secret";

const { createUser, findUser, setOff } = await import("./users");
const app = (await import("./boot")).default;
const { pairDevice } = await import("./lib/devices");
const { saveSettings } = await import("./lib/providers");
const { DEFAULT_SETTINGS } = await import("../contracts/providers");
const { libraryDb } = await import("./library/db");
const { homeOf } = await import("./library/access");
const { createStyle } = await import("./editor/styles");
const { createInvite, acceptInvite, workspaceOf } = await import("./lib/workspaces");
const { REF_NOT_HERE, parseRefs, refMarks, refsSaid } = await import("./assistant-refs");
type View = import("../contracts/assistant").AssistantView;

const json = (body: unknown, extra: Record<string, string> = {}) => ({
  headers: { "content-type": "application/json", ...extra },
  body: JSON.stringify(body),
});

async function person(name: string, opts: { role?: "admin" | "user" } = {}) {
  createUser(name, "password1", opts);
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
    send: (body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) =>
      app.request("/api/assistant/turn", { method: "POST", ...json(body, { cookie, ...extraHeaders }) }),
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
      { kind: "editingStyle", id: "st_1", title: "Snappy Reels", detail: "Editing style" },
      { kind: "knowledge", id: "src_1", title: "Brand Voice", detail: "Knowledge" },
      { kind: "carouselStyle", id: "car_1", title: "Clean Grid", detail: "Carousel style" },
      { kind: "skill", id: "sk_1", title: "hook-doctor", detail: "Skill" },
    ];
    const said = refsSaid(refs);
    expect(said).toContain("folder id col_1");
    expect(said).toContain("media_search folder");
    expect(said).toContain("session id ses_1, doc id doc_2");
    expect(said).toContain("editor_style_use");
    expect(said).not.toContain("editor_update");
    expect(said).toContain("file id src_1; read with workspace_files");
    expect(said).toContain('pass look: "Clean Grid" to design_get');
    expect(said).toContain('Call skill_read with that name and follow it for this reply.');
    expect(said).toContain('"hook-doctor"');

    expect(refMarks(refs)).toEqual([
      "[library folder: Winter Campaign, id col_1]",
      "[piece: Ad copy in Tiny Acrobatics Launch, session ses_1, doc doc_2]",
      "[editing style: Snappy Reels, id st_1]",
      "[knowledge: Brand Voice, id src_1]",
      "[carousel style: Clean Grid, id car_1]",
      "[skill: hook-doctor]",
    ]);
  });
});

describe("tagged refs on POST /api/assistant/turn", () => {
  it("resolves workspace folders, rule-based smart folders, and skills, stores server-verified titles, and injects exact IDs into the AI prompt", async () => {
    const p = await person("ada");
    libraryDb()
      .prepare("INSERT INTO collections (id, library_id, name, kind, rule, created_by, created_at) VALUES (?, ?, ?, 'manual', ?, ?, 0)")
      .run("col_ada_smart", "lib_ada", "A-roll Smart", JSON.stringify({ roll: "a" }), "ada");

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
        { kind: "libraryFolder", id: "col_ada_smart" },
        { kind: "skill", id: skill.id },
      ],
    });
    expect(r.status).toBe(202);
    const v = (await r.json()) as View;
    const asked = v.messages.at(-2)!;
    const indexed = await app.request("/api/context?kind=reference", { headers: { cookie: p.cookie } });
    expect(await indexed.json()).toMatchObject({ total: 3, hits: expect.arrayContaining([expect.objectContaining({ title: "A-roll Smart" })]) });
    expect(asked.refs).toEqual([
      { kind: "libraryFolder", id: "col_ada", subId: "lib_ada", title: "Tiny Acrobatics ada footage", detail: "Media Library" },
      { kind: "libraryFolder", id: "col_ada_smart", subId: "lib_ada", title: "A-roll Smart", detail: "Smart folder" },
      { kind: "skill", id: skill.id, title: "hook-check", detail: "Skill" },
    ]);

    const recover = () => app.request("/api/context/from-chats", { method: "POST", headers: { cookie: p.cookie } });
    expect(await (await recover()).json()).toMatchObject({ added: 0 });
    const { referenceStore } = await import("./lib/creative-references");
    await referenceStore("ada").drop();
    expect(await (await recover()).json()).toMatchObject({ added: 3 });
    expect(await (await recover()).json()).toMatchObject({ added: 0 });
    const job = await p.claim();
    expect(job.user).toContain("folder id col_ada");
    expect(job.user).toContain("folder id col_ada_smart");
    expect(job.user).toContain('"hook-check"');
    expect(job.user).toContain("Call skill_read");
    await p.answer(job.id, "On it.");
  });

  it("routes a built-in independently of a personal skill with the same title", async () => {
    const p = await person("nell");
    const ref = { kind: "skill", id: "video:documentary", title: "Untrusted title" };
    expect((await p.send({ refs: [{ ...ref, id: "video:unknown" }] })).status).toBe(400);
    const personal = await p.addSkill({ name: "Online documentary", when: "For this series", body: "Keep the series opening.", place: "assistant" });
    const own = { kind: "skill", id: (await personal.json() as { id: string }).id };
    const result = await p.send({ text: "Cut only the opening", refs: [ref, own] });
    expect(result.status).toBe(202);
    expect((await result.json() as View).messages.at(-2)?.refs?.[0]).toMatchObject({ id: ref.id, title: "Online documentary" });
    const job = await p.claim();
    expect(job.user).toContain('editor_guide with format="documentary"');
    expect(job.user).toContain("Call skill_read with that name");
    expect(job.user).not.toContain("Untrusted title");
    await p.answer(job.id, "Done");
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

  it("enforces same-user workspace isolation for review videos, editing styles, and workshop projects", async () => {
    const p = await person("dana");

    const wsARes = await app.request("/api/workshop/projects", {
      method: "POST",
      ...json({ name: "Northlight" }, { cookie: p.cookie }),
    });
    const wsBRes = await app.request("/api/workshop/projects", {
      method: "POST",
      ...json({ name: "Southwind" }, { cookie: p.cookie }),
    });
    expect(wsARes.status).toBe(201);
    expect(wsBRes.status).toBe(201);
    const wsA = ((await wsARes.json()) as { id: string }).id;
    const wsB = ((await wsBRes.json()) as { id: string }).id;

    // Workshop session in wsA
    const sesRes = await app.request("/api/workshop/sessions", {
      method: "POST",
      ...json({ title: "Northlight Launch" }, { cookie: p.cookie, "x-ct-workspace": wsA }),
    });
    expect(sesRes.status).toBe(201);
    const sesA = ((await sesRes.json()) as { id: string }).id;

    // Editing style scoped to wsA
    const styleA = createStyle("dana", { name: "Northlight Cut" }, undefined, false, wsA);
    expect(typeof styleA).toBe("object");
    const styleAId = (styleA as { id: string }).id;

    // Review video A directly in wsA, and Review video B filed in a wsB folder
    const revA = randomUUID();
    const revB = randomUUID();
    const revFolderB = randomUUID();
    const reviewRoot = path.join(process.env.DATA_DIR!, "review");
    mkdirSync(path.join(reviewRoot, revA), { recursive: true });
    mkdirSync(path.join(reviewRoot, revB), { recursive: true });
    writeFileSync(
      path.join(reviewRoot, "projects.json"),
      JSON.stringify([{ id: revFolderB, name: "Southwind Reviews", owner: "dana", workspace: wsB, createdAt: 1 }]),
    );
    writeFileSync(
      path.join(reviewRoot, revA, "meta.json"),
      JSON.stringify({ id: revA, name: "Northlight Cut v1", owner: "dana", workspace: wsA, createdAt: 1, versions: [] }),
    );
    writeFileSync(
      path.join(reviewRoot, revB, "meta.json"),
      JSON.stringify({ id: revB, name: "Southwind Cut v1", owner: "dana", projectId: revFolderB, createdAt: 2, versions: [] }),
    );

    // Cross-workspace attempts must be rejected
    expect((await p.send({ workspace: wsB, refs: [{ kind: "review", id: revA }] })).status).toBe(400);
    expect((await p.send({ workspace: wsA, refs: [{ kind: "review", id: revB }] })).status).toBe(400);
    expect((await p.send({ workspace: wsB, refs: [{ kind: "editingStyle", id: styleAId }] })).status).toBe(400);
    expect((await p.send({ workspace: wsB, refs: [{ kind: "workshop", id: sesA }] })).status).toBe(400);

    // Matching workspace A succeeds
    const okA = await p.send({
      workspace: wsA,
      refs: [
        { kind: "review", id: revA },
        { kind: "editingStyle", id: styleAId },
        { kind: "workshop", id: sesA },
      ],
    });
    expect(okA.status).toBe(202);
    const jobA = await p.claim();
    expect(jobA.user).toContain(revA);
    expect(jobA.user).toContain(styleAId);
    expect(jobA.user).toContain(sesA);
    await p.answer(jobA.id, "Got it.");

    // Start a fresh chat in workspace B so chat.workspace isn't locked to wsA
    const fresh = await app.request("/api/assistant/chats", { method: "POST", headers: { cookie: p.cookie } });
    expect(fresh.status).toBe(201);
    const freshId = ((await fresh.json()) as { id: string }).id;
    const okB = await app.request(`/api/assistant/chats/${freshId}/turn`, {
      method: "POST",
      ...json({ workspace: wsB, refs: [{ kind: "review", id: revB }] }, { cookie: p.cookie }),
    });
    expect(okB.status).toBe(202);
    const jobB = await p.claim();
    expect(jobB.user).toContain(revB);
    await p.answer(jobB.id, "Got it.");
  });

  it("allows a team member in a shared workspace to tag the workspace owner's editing style", async () => {
    const member = await person("gus");

    // Bootstrapped admin owns the default team workspace
    const ownerLogin = await app.request("/api/auth/login", {
      method: "POST",
      ...json({ username: "admin", password: process.env.APP_SECRET! }),
    });
    const ownerCookie = ownerLogin.headers.get("set-cookie")!.split(";")[0]!;

    const wsRes = await app.request("/api/workshop/projects", {
      method: "POST",
      ...json({ name: "Shared Studio" }, { cookie: ownerCookie }),
    });
    expect(wsRes.status).toBe(201);
    const wsId = ((await wsRes.json()) as { id: string }).id;

    const team = workspaceOf("admin")!;
    expect(team).not.toBeNull();
    const { token } = createInvite(team, { username: "admin", role: "owner" }, { workspaces: [wsId] });
    acceptInvite(token, "gus");

    const ownerStyle = createStyle("admin", { name: "Studio Signature" }, undefined, false, wsId);
    expect(typeof ownerStyle).toBe("object");
    const styleId = (ownerStyle as { id: string }).id;

    const r = await member.send({
      workspace: wsId,
      text: "Use this style",
      refs: [{ kind: "editingStyle", id: styleId }],
    });
    expect(r.status).toBe(202);
    const view = (await r.json()) as View;
    expect(view.messages.at(-2)!.refs).toEqual([{ kind: "editingStyle", id: styleId, title: "Studio Signature", detail: "Editing style" }]);
    const job = await member.claim();
    expect(job.user).toContain(styleId);
    await member.answer(job.id, "Applied.");
  });

  it("refuses refs whose backing tool is switched off for the account", async () => {
    const p = await person("hal");
    const style = createStyle("hal", { name: "Hal Cut" });
    expect(typeof style).toBe("object");
    const styleId = (style as { id: string }).id;

    const revId = randomUUID();
    const revDir = path.join(process.env.DATA_DIR!, "review", revId);
    mkdirSync(revDir, { recursive: true });
    writeFileSync(path.join(revDir, "meta.json"), JSON.stringify({ id: revId, name: "Hal Review", owner: "hal", createdAt: 1, versions: [] }));

    setOff(findUser("hal")!, ["media", "editor", "review"]);

    expect((await p.send({ refs: [{ kind: "skill", id: "video:documentary" }] })).status).toBe(400);
    expect((await p.send({ refs: [{ kind: "libraryFolder", id: "col_hal" }] })).status).toBe(400);
    expect((await p.send({ refs: [{ kind: "editingStyle", id: styleId }] })).status).toBe(400);
    expect((await p.send({ refs: [{ kind: "review", id: revId }] })).status).toBe(400);
  });

  it("places inline refs and library clips at their exact words in relay prompts and rejects invalid indices", async () => {
    const p = await person("ivy");
    const d = libraryDb();
    d.prepare("INSERT INTO assets (id, library_id, kind, title, current_version_id, created_by, created_at) VALUES (?, ?, 'video', ?, ?, ?, 0)")
      .run("ast_ivy", "lib_ivy", "Morning Take", "ver_ivy", "ivy");
    d.prepare("INSERT INTO asset_versions (id, asset_id, n, source_key, bytes, sha256, state, created_by, created_at) VALUES (?, ?, 1, 'k', 1, 'h', 'ready', ?, 0)")
      .run("ver_ivy", "ast_ivy", "ivy");

    const text = "Edit  with  first";
    const inline = [
      { at: 5, kind: "refs", index: 0 },
      { at: 11, kind: "clips", index: 0 },
    ];
    const r = await p.send({
      text,
      inline,
      refs: [{ kind: "libraryFolder", id: "col_ivy" }],
      clips: ["ver_ivy"],
    });
    expect(r.status).toBe(202);
    const view = (await r.json()) as View;
    expect(view.messages.at(-2)).toMatchObject({ text, inline });

    const job = await p.claim();
    expect(job.user).toContain(
      "User: Edit [library folder: Tiny Acrobatics ivy footage, id col_ivy] with [library clip: Morning Take, version_id ver_ivy] first",
    );
    await p.answer(job.id, "Got it.");

    // Follow-up turn keeps the inline placement in conversation history too
    const nextRes = await p.send({ text: "And trim the ending" });
    expect(nextRes.status).toBe(202);
    const nextJob = await p.claim();
    expect(nextJob.user).toContain(
      "User: Edit [library folder: Tiny Acrobatics ivy footage, id col_ivy] with [library clip: Morning Take, version_id ver_ivy] first",
    );
    await p.answer(nextJob.id, "Done.");

    // Out-of-range inline ref or clip index is rejected
    expect((await p.send({ text: "Bad ", inline: [{ at: 4, kind: "refs", index: 0 }] })).status).toBe(400);
    expect((await p.send({ text: "Bad ", inline: [{ at: 4, kind: "clips", index: 0 }] })).status).toBe(400);
  });
});
