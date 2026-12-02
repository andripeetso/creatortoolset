// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { pauseOtherPlayers, registerPlayer } from "./one-player";

function makeMedia(tag: "video" | "audio" = "video", parent: Element = document.body) {
  const el = parent.appendChild(document.createElement(tag));
  let isPaused = true;
  Object.defineProperty(el, "paused", { configurable: true, get: () => isPaused });
  const pause = vi.fn(() => {
    isPaused = true;
  });
  Object.defineProperty(el, "pause", { configurable: true, value: pause });
  const start = () => {
    isPaused = false;
    el.dispatchEvent(new Event("play"));
  };
  return { el, pause, start, isPaused: () => isPaused };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("one-player", () => {
  it("pauses a playing video on either side when another starts", () => {
    const left = makeMedia("video");
    const right = makeMedia("video");

    left.start();
    expect(left.isPaused()).toBe(false);

    right.start();
    expect(left.pause).toHaveBeenCalledTimes(1);
    expect(left.isPaused()).toBe(true);
    expect(right.isPaused()).toBe(false);

    left.start();
    expect(right.pause).toHaveBeenCalledTimes(1);
    expect(right.isPaused()).toBe(true);
    expect(left.isPaused()).toBe(false);
  });

  it("keeps elements inside the same data-media-group playing together while pausing outside media", () => {
    const group = document.body.appendChild(document.createElement("div"));
    group.setAttribute("data-media-group", "");
    const main = makeMedia("video", group);
    const overlay = makeMedia("video", group);
    const chat = makeMedia("video");

    chat.start();
    main.start();
    overlay.start();

    expect(chat.pause).toHaveBeenCalledTimes(1);
    expect(main.pause).not.toHaveBeenCalled();
    expect(overlay.pause).not.toHaveBeenCalled();

    chat.start();
    expect(main.pause).toHaveBeenCalledTimes(1);
    expect(overlay.pause).toHaveBeenCalledTimes(1);
  });

  it("pauses across nested data-media-group containers (e.g. GradePanel clip inside Review stage)", () => {
    const outer = document.body.appendChild(document.createElement("div"));
    outer.setAttribute("data-media-group", "");
    const main = makeMedia("video", outer);
    const clip = makeMedia("video", outer);
    clip.el.setAttribute("data-media-group", "");
    const pauseOuter = vi.fn();
    const off = registerPlayer({ pause: pauseOuter, group: () => outer });
    try {
      main.start();
      clip.start();
      expect(main.pause).toHaveBeenCalledTimes(1);
      expect(pauseOuter).toHaveBeenCalledTimes(1);

      main.start();
      expect(clip.pause).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("leaves live srcObject capture previews alone", () => {
    const live = makeMedia("video");
    Object.defineProperty(live.el, "srcObject", { configurable: true, value: {} });
    const clip = makeMedia("video");

    live.start();
    clip.start();
    expect(live.pause).not.toHaveBeenCalled();

    live.start();
    expect(clip.pause).not.toHaveBeenCalled();
  });

  it("coordinates with registered custom transports (e.g. NLE)", () => {
    const group = document.body.appendChild(document.createElement("div"));
    group.setAttribute("data-media-group", "");
    const rendered = makeMedia("video", group);
    const chat = makeMedia("video");

    const pauseTransport = vi.fn();
    const transport = { pause: pauseTransport, group: () => group };
    const off = registerPlayer(transport);
    try {
      // Starting the chat video while transport is registered pauses the transport.
      chat.start();
      expect(pauseTransport).toHaveBeenCalledTimes(1);
      pauseTransport.mockClear();

      // Starting the custom transport pauses the chat video on the left.
      pauseOtherPlayers(transport);
      expect(chat.pause).toHaveBeenCalledTimes(1);

      // Internal video inside the transport's group does not pause the transport.
      rendered.start();
      expect(pauseTransport).not.toHaveBeenCalled();

      // Starting the chat video again pauses both the custom transport and its rendered video.
      chat.start();
      expect(pauseTransport).toHaveBeenCalledTimes(1);
      expect(rendered.pause).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });
});
