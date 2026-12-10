import { describe, expect, it } from "vitest";
import type { DesignPage, GroupLayer, Layer, TextLayer } from "@contracts/design";
import { asInstances, componentCheck, detached, freshKey, isInstance, overridesAsKept, plainOf, propsOf, syncInstances, variantWith } from "./components";
import { everyLayer, findLayer, reid } from "./tree";
import { mergeFrames } from "./hands";

const text = (id: string, words: string, more: Partial<TextLayer> = {}): TextLayer => ({ id, type: "text", text: words, font: "Inter", size: 40, color: "#ffffff", align: "center", x: 10, y: 10, w: 200, h: 50, ...more });
const shape = (id: string, fill = "#111111"): Layer => ({ id, type: "shape", shape: "rect", fill, x: 0, y: 0, w: 220, h: 70 });
const main = (id: string, key: string, layers: Layer[], more: Partial<GroupLayer> = {}): GroupLayer => ({ id, type: "group", box: true, x: 40, y: 40, w: 220, h: 70, name: "Pill", component: key, layers, ...more });
const inst = (id: string, of: string, more: Partial<GroupLayer> = {}): GroupLayer => ({ id, type: "group", x: 100, y: 900, w: 10, h: 10, layers: [], instance: { of }, ...more });
const page = (id: string, layers: Layer[]): DesignPage => ({ id, x: 0, y: 0, w: 1080, h: 1350, background: "#ffffff", layers });
const pill = () => main("m", "pill", [shape("bg"), text("label", "@tinyacrobatics", { bind: { text: "Handle" } })]);
const at = (pages: DesignPage[], frame: string, id: string) => findLayer(pages.find((p) => p.id === frame)!.layers, id) as Layer & Record<string, unknown>;
/** One change as the designer makes it: `fn` on the frames, then every instance made again, what was changed kept. */
const edit = (pages: DesignPage[], fn: (l: Layer, frame: string) => Layer) => syncInstances(pages.map((p) => ({ ...p, layers: mapAll(p.layers, (l) => fn(l, p.id)) })), pages);
const mapAll = (ls: Layer[], fn: (l: Layer) => Layer): Layer[] => ls.map((l) => {
  const n = fn(l);
  return n.type === "group" ? { ...n, layers: mapAll(n.layers, fn) } : n;
});

describe("components and instances", () => {
  const start = () => syncInstances([page("p1", [pill(), inst("i1", "pill")]), page("p2", [inst("i2", "pill")]), page("p3", [inst("i3", "pill", { x: 300 })])]);

  it("detaches an instance into plain layers that no longer follow", () => {
    let pages = start();
    pages = edit(pages, (l) => (l.id === "i2" && isInstance(l) ? detached(l) : l));
    pages = edit(pages, (l, f) => (f === "p1" && l.id === "bg" ? { ...l, fill: "#2255ff" } : l));
    expect(at(pages, "p2", "i2.bg").fill).toBe("#111111");
    expect(at(pages, "p3", "i3.bg").fill).toBe("#2255ff");
  });

  it("makes a pasted or duplicated main an instance of it, its layers given the instance's ids", () => {
    const pages = start();
    const copy = reid([at(pages, "p1", "m") as Layer], ["l9"], pages[1]!.layers)[0]!;
    const out = syncInstances(pages.map((p) => (p.id === "p2" ? { ...p, layers: [...p.layers, copy] } : p)), pages);
    expect(at(out, "p2", "l9")).toMatchObject({ instance: { of: "pill" } });
    expect(at(out, "p2", "l9").component).toBeUndefined();
    expect((at(out, "p2", "l9") as GroupLayer).layers.map((l) => l.id)).toEqual(["l9.bg", "l9.label"]);
    expect(at(out, "p1", "m").component).toBe("pill");
  });

  it("shows and hides by a boolean property and swaps a nested instance by a swap property", () => {
    const arrow: Layer = { id: "arrow", type: "shape", shape: "arrow", fill: "#ffffff", x: 180, y: 20, w: 30, h: 30, bind: { visible: "Arrow" } };
    const dot = main("d", "dot", [shape("o1", "#ff0000")], { x: 600 });
    const ring = main("r", "ring", [shape("o2", "#00ff00")], { x: 800 });
    const chip = main("m", "chip", [shape("bg"), arrow, { ...inst("n", "dot"), bind: { swap: "Icon" } }]);
    let pages = syncInstances([page("p1", [dot, ring, chip]), page("p2", [inst("i", "chip", { instance: { of: "chip", props: { Arrow: false, Icon: "ring" } } })])]);
    expect(at(pages, "p2", "i.arrow").hidden).toBe(true);
    expect(at(pages, "p2", "i.n").instance).toMatchObject({ of: "ring" });
    expect(at(pages, "p2", "i.n.o2").fill).toBe("#00ff00");
    expect(propsOf(chip).map((p) => [p.name, p.kind])).toEqual([["Arrow", "visible"], ["Icon", "swap"]]);
    // the ring's main changes: the swapped chip follows it
    pages = edit(pages, (l, f) => (f === "p1" && l.id === "r" ? { ...l, layers: [shape("o2", "#0000ff")] } as Layer : l));
    expect(at(pages, "p2", "i.n.o2").fill).toBe("#0000ff");
  });

  it("switches a variant keeping the overrides on layers of the same name, and picks the variant nearest the current one", () => {
    const a = main("a", "pill-dark", [{ ...shape("bg"), name: "Back" }, { ...text("t", "GO"), name: "Label" }], { set: "Pill", variant: { Theme: "Dark", Size: "4:5" } });
    const b = main("b", "pill-light", [{ ...text("t2", "GO"), name: "Label" }, { ...shape("bg2", "#ffffff"), name: "Back" }], { set: "Pill", variant: { Theme: "Light", Size: "4:5" }, x: 400 });
    const c = main("c", "pill-light-tall", [{ ...shape("bg3", "#eeeeee"), name: "Back" }], { set: "Pill", variant: { Theme: "Light", Size: "9:16" }, x: 700 });
    let pages = syncInstances([page("p1", [a, b, c]), page("p2", [inst("i", "pill-dark")])]);
    pages = edit(pages, (l) => (l.id === "i.t" ? { ...l, color: "#ff00ff" } as Layer : l));
    expect(variantWith("pill-dark", "Theme", "Light", pages)).toBe("pill-light");
    pages = edit(pages, (l) => (l.id === "i" && isInstance(l) ? { ...l, instance: { ...l.instance, of: "pill-light" } } : l));
    expect(at(pages, "p2", "i").instance).toEqual({ of: "pill-light", overrides: { t2: { color: "#ff00ff" } } });
    expect(at(pages, "p2", "i.t2").color).toBe("#ff00ff");
    expect(at(pages, "p2", "i.bg2").fill).toBe("#ffffff");
  });

  it("refuses a main that holds an instance of itself, and says what has no main, without a crash", () => {
    const loop = main("m", "pill", [shape("bg"), inst("n", "pill")]);
    const checked = componentCheck([page("p1", [loop]), page("p2", [inst("i", "gone")])], 60);
    expect(findLayer(checked.pages[0]!.layers, "n")).toBeUndefined();
    expect(checked.notes.join("\n")).toMatch(/inside main "pill", which it would hold/);
    expect(checked.notes.join("\n")).toMatch(/no main component of/);
    // made anyway (an unchecked loop): kept as it was, never a crash
    const out = syncInstances([page("p1", [main("m", "a", [inst("n", "b")]), main("m2", "b", [inst("n2", "a")])])]);
    expect(everyLayer(out[0]!.layers).length).toBeGreaterThan(0);
    const missing = syncInstances([page("p2", [inst("i", "gone")])]);
    expect(at(missing, "p2", "i").layers).toEqual([]);
  });

  it("keeps an override as the check left it, and drops it where the main has no such layer", () => {
    const pages = syncInstances([page("p1", [pill(), inst("i", "pill", { instance: { of: "pill", overrides: { bg: { fill: "#ff0000" }, nope: { fill: "#000000" } } } })])]);
    // the check cut a field down (as cleanPages would a too-long text)
    const cut = pages.map((p) => ({ ...p, layers: mapAll(p.layers, (l) => (l.id === "i.bg" ? { ...l, fill: "#00ff00" } : l)) }));
    // (one of a layer it does not have is kept by the check, which may have cut it; a change drops it, below)
    expect(at(overridesAsKept(cut), "p1", "i").instance).toEqual({ of: "pill", overrides: { bg: { fill: "#00ff00" }, nope: { fill: "#000000" } } });
    const pruned = edit(pages, (l) => l);
    expect(at(pruned, "p1", "i").instance).toEqual({ of: "pill", overrides: { bg: { fill: "#ff0000" } } });
  });

  it("keeps a main changed in this window and an override an AI set on the same frame meanwhile, both", () => {
    const base = start();
    const mine = edit(base, (l, f) => (f === "p1" && l.id === "bg" ? { ...l, fill: "#2255ff" } : l));
    const theirs = edit(base, (l, f) => (f === "p1" && l.id === "i1.label" ? { ...l, color: "#ffcc00" } as Layer : l));
    const merged = syncInstances(mergeFrames(mine, base, theirs));
    expect(at(merged, "p1", "i1").instance).toEqual({ of: "pill", overrides: { label: { color: "#ffcc00" } } });
    expect(at(merged, "p1", "i1.bg").fill).toBe("#2255ff");
    expect(at(merged, "p1", "i1.label").color).toBe("#ffcc00");
    expect(at(merged, "p2", "i2.bg").fill).toBe("#2255ff");
  });

  it("keeps the overrides of a copy (pasted, a frame copied) and takes nothing of it as changed", () => {
    let pages = edit(start(), (l, f) => (f === "p2" && l.id === "i2.bg" ? { ...l, fill: "#ff0000" } : l));
    const copy = { ...pages[1]!, id: "p9", layers: pages[1]!.layers.map((l) => ({ ...l, id: "k", layers: (l as GroupLayer).layers.map((c) => ({ ...c, size: 99 })) })) as Layer[] };
    pages = syncInstances([...pages, copy], pages);
    expect(at(pages, "p9", "k").instance).toEqual({ of: "pill", overrides: { bg: { fill: "#ff0000" } } });
    expect(at(pages, "p9", "k.bg").fill).toBe("#ff0000");
  });

  it("gives a new main a key no other has, nor one an instance of a deleted main still names", () => {
    expect(freshKey([page("p1", [main("m", "c1", []), main("n", "c2", [])])])).toBe("c3");
    expect(freshKey([page("p1", [main("m", "c1", []), inst("i", "c2")])])).toBe("c3");
  });

  describe("held against a hostile or odd design (review)", () => {

    it("stops a component shown inside itself through a swap property, and the check says so", () => {
      const a = main("ma", "A", [{ ...inst("inner", "B", { instance: { of: "B", props: { Icon: "A" } } }), bind: { swap: "Icon" } }]);
      const b = main("mb", "B", [shape("o")], { x: 600 });
      const pages = [page("p1", [a, b]), page("p2", [inst("i", "A", { instance: { of: "A", props: { Icon: "A" } } })])];
      expect(() => syncInstances(pages)).not.toThrow();
      expect(componentCheck(pages, 60).notes.join("\n")).toMatch(/which it would hold/);
    });

    it("makes a main plain when its instances would make it more layers than a frame holds, and never makes more than its budget", () => {
      const many = (id: string, of: string) => main(id, id, Array.from({ length: 39 }, (_, n) => inst(`${id}-${n}`, of)));
      const m1 = main("m1", "m1", Array.from({ length: 39 }, (_, n) => shape(`r${n}`)));
      const pages = [page("p1", [m1]), page("p2", [many("m2", "m1")]), page("p3", [many("m3", "m2")]), page("p4", [many("m4", "m3")]), page("p5", [many("m5", "m4")])];
      const checked = componentCheck(pages, 60);
      expect(checked.notes.join("\n")).toMatch(/component "m2" comes to \d+ layers/);
      const t = Date.now();
      const out = syncInstances(pages);
      expect(Date.now() - t).toBeLessThan(5000);
      expect(out.reduce((n, p) => n + everyLayer(p.layers).length, 0)).toBeLessThan(30_000);
    });

    it("takes no main out of an instance's layers, and keeps an override of a layer the check cut", () => {
      const odd = inst("i", "gone", { layers: [main("x", "pill", [shape("s")])] });
      const checked = componentCheck([page("p1", [pill()]), page("p2", [odd])], 60);
      expect(at(checked.pages, "p2", "x").component).toBeUndefined();
      const cut = [page("p1", [pill(), inst("i", "pill", { instance: { of: "pill", overrides: { label: { color: "#ff0000" } } }, layers: [] })])];
      expect(at(overridesAsKept(cut), "p1", "i").instance).toEqual({ of: "pill", overrides: { label: { color: "#ff0000" } } });
    });

    it("keeps a bound text's runs out of its overrides: they follow its property's words", () => {
      const pages = edit(start(), (l) => (l.id === "i2.label" ? ({ ...l, text: "Hi there", runs: [{ start: 0, end: 2, color: "#ff0000" }] } as Layer) : l));
      expect(at(pages, "p2", "i2").instance).toEqual({ of: "pill", props: { Handle: "Hi there" } });
    });

    it("fills a template's main as an instance of it, and pastes another design's components as plain layers", () => {
      const tpl = asInstances(page("p1", [pill()]), [page("p1", [pill()])]);
      expect(tpl.layers[0]).toMatchObject({ id: "m", instance: { of: "pill" } });
      expect((tpl.layers[0] as GroupLayer).layers.map((l) => l.id)).toEqual(["m.bg", "m.label"]);
      expect(plainOf(pill())).not.toHaveProperty("component");
      expect(plainOf(inst("i", "x"))).not.toHaveProperty("instance");
    });
  });
});
