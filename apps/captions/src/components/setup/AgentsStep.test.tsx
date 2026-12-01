import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AgentsStepView } from "./AgentsStep";
import { HERE } from "./ConnectStep";

const mine = <p>MINE-PANEL</p>;
const others = [
  { id: "a", name: "Workshop PC", online: true, drivers: [{ driver: "claude", installed: true, signedIn: true }, { driver: "codex", installed: false }] },
  { id: "b", name: "ARCHIVE", online: false, drivers: [] },
];
const render = (over: Partial<Parameters<typeof AgentsStepView>[0]> = {}) =>
  renderToStaticMarkup(<AgentsStepView here="Studio Mac" mine={mine} others={others} picked={new Set([HERE, "a", "b"])} {...over} />);

it("shows one section per picked computer: this computer's panel first, then the others it reports", () => {
  const html = render();
  expect(html.indexOf("Studio Mac")).toBeLessThan(html.indexOf("MINE-PANEL"));
  expect(html.indexOf("MINE-PANEL")).toBeLessThan(html.indexOf("Workshop PC"));
  expect(html).toContain("Claude Code");
  expect(html).toContain("No AI providers reported");
});

it("shows no computer-name heading for this computer when it is the only one listed", () => {
  const html = render({ others: [], picked: new Set([HERE]) });
  expect(html).toContain("MINE-PANEL");
  expect(html).not.toContain("<h3");
  expect(html).not.toContain(">Studio Mac<");
});

it("leaves out any computer that is not picked on the Connect step", () => {
  const html = render({ picked: new Set([HERE]) });
  expect(html).toContain("MINE-PANEL");
  expect(html).not.toContain("Workshop PC");
  expect(html).not.toContain("ARCHIVE");
});

it("says nothing is picked when no computer is", () => {
  expect(render({ picked: new Set() })).toContain("No computer is picked");
});

it("leaves this server's own section out on a hosted server, and shows the person's computers only", () => {
  const html = render({ hosted: true });
  expect(html).not.toContain("MINE-PANEL");
  expect(html).toContain("Workshop PC");
});

it("names an AI a computer does not have, with its install left to that computer, and a check where Claude is connected", () => {
  const html = render({
    others: [
      { id: "a", name: "Workshop PC", online: true, drivers: [{ driver: "claude", installed: false }] },
      { id: "b", name: "Mac Studio", online: true, drivers: [{ driver: "claude", installed: true, signedIn: true }] },
    ],
    picked: new Set(["a", "b"]),
  });
  expect(html).toContain("Not installed on Workshop PC. Open Creator Toolset there and press Connect.");
  expect(html).toContain('aria-label="Claude is connected on Mac Studio"');
});

it("lists Antigravity on another computer, and Gemini only when its tool is installed there", () => {
  const html = render({
    others: [
      {
        id: "a",
        name: "Workshop PC",
        online: true,
        drivers: [
          { driver: "antigravity", installed: true, signedIn: true },
          { driver: "gemini", installed: false },
          { driver: "claude", installed: true, signedIn: true },
        ],
      },
    ],
    picked: new Set(["a"]),
  });
  expect(html).toContain("Antigravity");
  expect(html).toContain('aria-label="Google is connected on Workshop PC"');
  expect(html).not.toContain("Gemini");
  expect(html).toContain("Claude Code");
});

it("never shows an API key on this step", () => {
  expect(render()).not.toMatch(/api key/i);
});

it("on a hosted server it lists the account's computers, and says so when none is connected", () => {
  expect(render({ hosted: true, picked: new Set() })).toContain("Workshop PC");
  const none = render({ hosted: true, others: [], picked: new Set() });
  expect(none).toContain("No computers. Download");
  expect(none).not.toContain("No computer is picked");
  expect(none).not.toContain("MINE-PANEL");
});
