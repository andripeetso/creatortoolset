import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { XIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { useChatOverlay } from "./chat-surface"

function Dialog({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/50",
        className
      )}
      {...props}
    />
  )
}

/** A press the Mac app turns into a window drag: its top bar's strip, --ct-titlebar from TitleBar.swift (56px from a Mac
 *  app before it said so). A full-screen window does not move. */
export const onWindowBar = (e: PointerEvent) => {
  const html = document.documentElement
  if (!html.classList.contains("mac-app") || html.classList.contains("mac-full") || e.button !== 0) return false
  return e.clientY < (parseFloat(getComputedStyle(html).getPropertyValue("--ct-titlebar")) || 56)
}

let focusedAt = -Infinity
if (typeof window !== "undefined") window.addEventListener("focus", () => { focusedAt = performance.now() })
/** The click that brings the window to the front (from another app or window) only focuses it: it closes no dialog. */
export const wakesWindow = () => !document.hasFocus() || performance.now() - focusedAt < 150

/** Pointer-down handler for custom modal backdrops: closes on primary press, ignoring window-bar drags and window-waking clicks. */
export const backdropClose =
  (onClose: () => void, selfOnly = false) =>
  (e: React.PointerEvent) => {
    if ((selfOnly && e.target !== e.currentTarget) || e.button !== 0 || onWindowBar(e.nativeEvent) || wakesWindow()) return
    e.preventDefault()
    onClose()
  }

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
}) {
  return (
    <DialogPortal data-slot="dialog-portal">
      <DialogOverlay />
      {/* centred with the `translate` property, not `transform`: the fade-in keyframe sets `transform`, and a
          transform-centred dialog then slides in from the bottom right */}
      <DialogPrimitive.Content
        data-slot="dialog-content"
        data-chat-overlay={useChatOverlay()}
        className={cn(
          "bg-background data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed top-1/2 left-1/2 z-50 grid w-full [translate:-50%_-50%] max-w-[calc(100%-2rem)] gap-4 rounded-lg border p-6 shadow-lg duration-200 outline-none sm:max-w-lg",
          className
        )}
        {...props}
        onPointerDownOutside={(e) => {
          // the Mac app drags the window from a press on its top bar's strip (TitleBar.swift onBar): moving it is no close
          if (onWindowBar(e.detail.originalEvent) || wakesWindow()) e.preventDefault()
          props.onPointerDownOutside?.(e)
        }}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="ring-offset-background focus:ring-ring data-[state=open]:bg-accent data-[state=open]:text-muted-foreground absolute top-3 right-3 grid size-6 place-items-center rounded-md opacity-70 max-sm:top-0.5 max-sm:right-0.5 max-sm:size-11 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-offset-2 focus:outline-none disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      {...props}
    />
  )
}

function DialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-muted-foreground text-sm", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
}
