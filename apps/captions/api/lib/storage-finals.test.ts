import { describe, expect, it } from "vitest";
import { type StorageFolder } from "../../contracts/storage";
import { finalsAsExports } from "./storage";

const f = (id: string, role: StorageFolder["role"], workspace?: string): StorageFolder =>
  ({ id, role, name: id, origin: { host: "mac", path: `/Volumes/T/${id}` }, make: false, createdAt: 0, reach: {}, ...(workspace ? { workspace } : {}) }) as StorageFolder;

describe("a legacy Finals folder (the Finals use is gone)", () => {

  it("becomes Media when its workspace already has an Exports folder, and is never dropped", () => {
    const out = finalsAsExports([f("lib", "library", "ws-a"), f("fin", "finals", "ws-a"), f("other", "finals", "ws-b")]);
    expect(out.map((x) => [x.id, x.role])).toEqual([["lib", "library"], ["fin", "footage"], ["other", "library"]]);
  });
});
