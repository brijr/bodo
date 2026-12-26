/** One line of plain text for dense rows: the same message without its markup. */
export function plainText(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!\[[^\]\n]*\](?:\([^\s)]*\))?/g, "")
    .replace(/!\[[^\]\n]*$/g, "")
    .replace(/\[Attached image[^\]]*\]/gi, "")
    .replace(/\[([^\]\n]+)\]\((?:https?|t3-thread|t3code):\/\/[^\s)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
