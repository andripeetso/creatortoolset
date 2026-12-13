// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { setCurrentWorkspace } from "@/lib/current-workspace";
import { clearLocalCache, putCached } from "@/lib/local-cache";
import { localThumb } from "@/lib/local-thumbs";
import { libraryPageKey, openingPictures, prepareOpeningPictures } from "./opening-pictures";

const user = "tiny";
const cover = "/api/library/media/v1/thumb?t=90&v=123";
const thumb = "/api/library/media/v2/thumb?v=456";

afterEach(async () => {
  delete document.documentElement.dataset.macLocalThumbs;
  localStorage.clear();
  setCurrentWorkspace(null);
  vi.unstubAllGlobals();
  await clearLocalCache();
});

it("decodes saved covers and the opening sort once, before entering Media Library", () => {
  setCurrentWorkspace("tiny");
  localStorage.setItem("library:sort", "name");
  putCached(user, "/api/library", [{ id: "lib" }]);
  putCached(user, "/api/library/lib/collections", [
    { parentId: null, kind: "manual", id: "trip", name: "Trip", covers: [cover] },
    { parentId: "trip", kind: "manual", id: "day", name: "Day", covers: ["/api/library/media/hidden/thumb"] },
  ]);
  putCached(user, libraryPageKey("lib", { facets: {}, unfiled: true, sort: "name" }), {
    items: [{ thumbUrl: thumb }, { thumbUrl: cover }, { thumbUrl: "/api/library/media/ext_x/thumb" }, {}],
  });
  expect(openingPictures(user)).toEqual([]);
  document.documentElement.dataset.macLocalThumbs = "3";
  const decoded: string[] = [];
  const released: string[] = [];
  vi.stubGlobal("Image", class {
    src = "";
    async decode() { decoded.push(this.src); }
    removeAttribute() { released.push(this.src); }
  });
  const release = prepareOpeningPictures(user);
  expect(decoded).toEqual([localThumb(cover), localThumb(thumb)]);
  release();
  expect(released).toEqual(decoded);
  localStorage.setItem("library:view", "list");
  expect(openingPictures(user)).toEqual([localThumb(thumb), localThumb(cover)]);
  localStorage.setItem("library:view", "gallery");
  putCached(user, libraryPageKey("lib", { facets: {}, sort: "name" }), { items: [{ thumbUrl: thumb }] });
  expect(openingPictures(user)).toEqual([localThumb(thumb)]);
  expect(openingPictures("other")).toEqual([]);
  setCurrentWorkspace("other");
  expect(openingPictures(user)).toEqual([]);
});
