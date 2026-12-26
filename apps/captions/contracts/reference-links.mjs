/** The same link boundaries in a prompt hook and a chat. Keep balanced parentheses in article names. */
export function referenceLinks(text) {
  const links = new Set();
  for (const token of text.match(/https?:\/\/[^\s<>"`]+/giu) ?? []) {
    let link = token.replace(/[.,;!]+$/u, "");
    for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
      let extra = link.split(close).length - link.split(open).length;
      while (extra-- > 0 && link.endsWith(close)) link = link.slice(0, -1);
    }
    if (URL.canParse(link)) links.add(link);
  }
  return [...links];
}
