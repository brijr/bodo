/**
 * Lightweight native-feel haptics for mobile PWAs.
 * - On iOS, toggling an `<input type="checkbox" switch>` via its `<label>` fires a crisp Taptic
 *   Engine tap. Since iOS 26.5 a script's click no longer counts, only a finger on the label
 *   itself, so the buttons that matter most have one lying over them (see `Tap`).
 * - On Android / browsers with Vibration API, falls back to a short 10ms pulse.
 * - In the iPhone app, the app does it.
 * - No-op on fine-pointer desktop devices.
 */
import { inApp, tellApp } from "./native";

const SWITCH_ID = "bodo-haptic-switch";
let switchLabel: HTMLLabelElement | null = null;
let coarseQuery: MediaQueryList | null = null;

function isCoarsePointer(): boolean {
  if (typeof window === "undefined") return false;
  if (!coarseQuery && typeof window.matchMedia === "function") {
    coarseQuery = window.matchMedia("(pointer: coarse)");
  }
  return Boolean(coarseQuery?.matches);
}

function ensureIosSwitch(): HTMLLabelElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (switchLabel && switchLabel.isConnected) return switchLabel;

  const input = document.createElement("input");
  input.type = "checkbox";
  input.id = SWITCH_ID;
  input.setAttribute("switch", "");
  // Not a tabindex, which would have it take the focus from what you tapped
  input.inert = true;
  input.setAttribute("aria-hidden", "true");
  input.style.cssText =
    "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;";
  input.addEventListener("click", (e) => e.stopPropagation());

  const label = document.createElement("label");
  label.htmlFor = SWITCH_ID;
  label.setAttribute("aria-hidden", "true");
  label.style.cssText =
    "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;";

  document.body.appendChild(input);
  document.body.appendChild(label);
  switchLabel = label;
  return label;
}

/** The click a label passes on to the switch, which isn't a tap of yours. */
export const isSwitchClick = (e: Event): boolean => (e.target as Partial<HTMLElement> | null)?.id === SWITCH_ID;

/** Whether there is a switch for a finger to land on. */
export const hasSwitch = (): boolean => !inApp() && isCoarsePointer() && "switch" in HTMLInputElement.prototype;

/** The buttons' own labels, with where each belongs. */
const over = new WeakMap<EventTarget, HTMLElement>();
let felt: Event | undefined;

// After the button has had its say: a tap it turned down isn't felt
function onClick(e: Event) {
  if (e.target && over.has(e.target) && felt !== e) e.preventDefault();
}

/** Lays a label over the button that holds `place`. The click goes on to the button as it always did. */
export function layLabel(place: HTMLElement, inset: string): () => void {
  ensureIosSwitch();
  window.addEventListener("click", onClick);
  const label = document.createElement("label");
  label.htmlFor = SWITCH_ID;
  label.style.cssText = `position:absolute;inset:${inset};z-index:1;`;
  over.set(label, place);
  place.append(label);
  return () => {
    if (place.contains(label)) label.remove();
  };
}

/** The finger is on a label, which works only while it is on the page, and an answered card is gone at once. */
function keepLabel(event: Event): boolean {
  const label = event.target as HTMLElement | null;
  const place = label && over.get(label);
  if (!place || event.type !== "click" || !event.isTrusted) return false;
  felt = event;
  label.hidden = true;
  document.body.append(label);
  setTimeout(() => {
    label.remove();
    label.hidden = false;
    if (place.isConnected) place.append(label);
  });
  return true;
}

export function haptic(kind: "light" | "medium" = "light"): void {
  if (inApp()) return tellApp("tap", { kind });
  if (!isCoarsePointer()) return;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(kind === "medium" ? 16 : 10);
      return;
    }
    if (window.event && keepLabel(window.event)) return;
    const label = ensureIosSwitch();
    label?.click();
  } catch {
    // Non-fatal
  }
}
