// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { backdropClose, onWindowBar, wakesWindow } from "./dialog"

const press = (clientY: number) => ({ button: 0, clientY }) as PointerEvent
afterEach(() => {
  document.documentElement.classList.remove("mac-app")
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it("a plain browser has no window drag", () => {
  expect(onWindowBar(press(20))).toBe(false)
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

it("backdropClose ignores right-clicks, inner targets when selfOnly, window-bar presses, and waking clicks", () => {
  vi.useFakeTimers()
  const onClose = vi.fn()
  const outer = {} as EventTarget
  const inner = {} as EventTarget
  const make = (overrides: Partial<{ target: EventTarget; currentTarget: EventTarget; button: number; clientY: number }> = {}) =>
    ({
      target: overrides.target ?? outer,
      currentTarget: overrides.currentTarget ?? outer,
      button: overrides.button ?? 0,
      nativeEvent: { button: overrides.button ?? 0, clientY: overrides.clientY ?? 200 } as PointerEvent,
      preventDefault: vi.fn(),
    }) as unknown as React.PointerEvent

  const closeSelf = backdropClose(onClose, true)
  closeSelf(make({ button: 2 }))
  closeSelf(make({ target: inner }))
  document.documentElement.classList.add("mac-app")
  closeSelf(make({ clientY: 20 }))
  document.documentElement.classList.remove("mac-app")
  const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false)
  closeSelf(make())
  expect(onClose).not.toHaveBeenCalled()

  hasFocus.mockReturnValue(true)
  window.dispatchEvent(new Event("focus"))
  closeSelf(make())
  expect(onClose).not.toHaveBeenCalled()

  vi.advanceTimersByTime(150)
  const ev = make()
  closeSelf(ev)
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(ev.preventDefault).toHaveBeenCalledTimes(1)
})
