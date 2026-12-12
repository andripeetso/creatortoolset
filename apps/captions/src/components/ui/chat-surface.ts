import { createContext, useContext } from "react"

// Menus and dialogs render under <body>. Follow the control that opened them so a tool
// beside the chat keeps its own workspace colour, even with both panes on screen.
export const ChatSurface = createContext(false)

export function useChatOverlay() {
  return useContext(ChatSurface) || undefined
}
