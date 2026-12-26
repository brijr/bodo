/** Taps and keys that were meant for something that has just gone, and would hit what took its place. */

/** The second tap of a double tap comes within this. Nobody has read the next card by then. */
const DOUBLE_TAP_MS = 350;
/** The same for a key. */
const BOUNCE_MS = 300;
/** How long after the last key you count as still typing. */
const TYPING_MS = 1500;

export function createTapGuard() {
  let tappedAt = -Infinity;
  let actedAt = -Infinity;
  return {
    /** Whether a tap is the second one of a double tap that did something. Call it with every tap. */
    isSecond(at: number): boolean {
      if (at - actedAt <= DOUBLE_TAP_MS) return true;
      tappedAt = at;
      return false;
    },
    /** Call when the tap there just was puts something else where it landed. */
    acted() {
      actedAt = tappedAt;
    },
  };
}

type Box = Pick<HTMLElement, "isConnected" | "closest">;

export function createKeyGuard(now = () => performance.now()) {
  let answeredAt = -Infinity;
  let typing: { box: Box; at: number } | null = null;
  return {
    /** A key went into a text box. Enter sends what is in it, so one more is not for the next card. */
    typed(box: Box, key: string) {
      typing = key === "Enter" || key === "Escape" ? null : { box, at: now() };
      if (key === "Enter") answeredAt = now();
    },
    /** Something was tapped, so you are done typing. */
    tapped() {
      typing = null;
    },
    /** Whether a key is for a text box that went while you typed, since its question was answered somewhere else. */
    isStray(): boolean {
      if (!typing || now() - typing.at >= TYPING_MS) return false;
      // Its card can still be there, fading
      if (typing.box.isConnected && !typing.box.closest("[inert]")) return false;
      typing.at = now();
      return true;
    },
    /** Whether an answer by key follows the last one too soon to be meant. If not, it is the last one now. */
    bounces(): boolean {
      if (now() - answeredAt < BOUNCE_MS) return true;
      answeredAt = now();
      return false;
    },
  };
}
