// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { onWindowBar, wakesWindow } from "./dialog"

const press = (clientY: number) => ({ button: 0, clientY }) as PointerEvent
afterEach(() => {
  document.documentElement.classList.remove("mac-app")
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it("a press on the Mac app's top bar strip is a window drag", () => {
  document.documentElement.classList.add("mac-app")
  expect(onWindowBar(press(20))).toBe(true)
  expect(onWindowBar(press(300))).toBe(false)
})

it("a plain browser has no window drag", () => {
  expect(onWindowBar(press(20))).toBe(false)
})

it("the strip's height comes from the Mac app, and a full-screen window has none", () => {
  const html = document.documentElement
  html.classList.add("mac-app")
  html.style.setProperty("--ct-titlebar", "80px")
  expect(onWindowBar(press(70))).toBe(true)
  html.classList.add("mac-full")
  expect(onWindowBar(press(20))).toBe(false)
  html.classList.remove("mac-full")
  html.style.removeProperty("--ct-titlebar")
})

it("the click that brings the window to the front closes no dialog, then normal clicks do", () => {
  vi.useFakeTimers()
  expect(wakesWindow()).toBe(false)

  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false)
  expect(wakesWindow()).toBe(true)

  hasFocus.mockReturnValue(true)
  window.dispatchEvent(new Event("focus"))
  expect(wakesWindow()).toBe(true)

  vi.advanceTimersByTime(150)
  expect(wakesWindow()).toBe(false)
})
