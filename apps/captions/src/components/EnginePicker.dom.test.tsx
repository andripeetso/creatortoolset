// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAuth } from "@/lib/auth";
import { useStudio } from "@/lib/store";
import { CLOUD_MODEL_ID, MODELS, forgetCloudStatus } from "@/lib/transcribe";
import { EnginePicker } from "./EnginePicker";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
/** The picker as it shows once the server said what can write this account's captions. */
async function shown(available: object): Promise<HTMLSelectElement> {
  vi.stubGlobal("fetch", async () => Response.json(available));
  forgetCloudStatus();
  useAuth.setState({ me: { username: "tiny" } as never });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><EnginePicker /></MemoryRouter>));
  return host.querySelector("select")!;
}
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the engine picker", () => {
  it("offers every engine the account has: the Settings one, each other key and model, then the page's small ones", async () => {
    useStudio.setState({ model: CLOUD_MODEL_ID });
    const select = await shown({ available: true, allowed: true, computers: "Whisper large-v3 turbo", engines: ["deepgram/nova-3", "local/parakeet-tdt-0.6b-v3"] });
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "Your computers · Whisper large-v3 turbo",
      "Deepgram Nova-3",
      "Your computers · Parakeet TDT 0.6B v3",
      "More speech models…",
      ...MODELS.map((m) => m.label),
    ]);
    // the page's own models sit under a heading that says what they are
    expect(select.querySelector("optgroup")!.label).toBe("Small models, less accurate");
    expect(select.querySelectorAll("optgroup option")).toHaveLength(MODELS.length);
  });

  it("names the Settings engine by what it resolves to: OpenAI for an account with that key alone", async () => {
    useStudio.setState({ model: CLOUD_MODEL_ID });
    const select = await shown({ available: true, allowed: true, engine: "openai/whisper-1" });
    expect(select.options[0]!.textContent).toBe("OpenAI Whisper");
    expect(select.options[0]!.disabled).toBe(false);
  });

  it("a picked engine the account no longer has goes back to the Settings one", async () => {
    useStudio.setState({ model: "cloud/local/parakeet-tdt-0.6b-v3" });
    await shown({ available: true, allowed: true, engines: ["openai/whisper-1"] });
    expect(useStudio.getState().model).toBe(CLOUD_MODEL_ID);
    act(() => root.unmount());
    useStudio.setState({ model: "cloud/openai/whisper-1" });
    await shown({ available: true, allowed: true, engines: ["openai/whisper-1"] });
    expect(useStudio.getState().model).toBe("cloud/openai/whisper-1");
  });
});
