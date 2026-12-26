import { useLayoutEffect, useRef } from "react";
import { hasSwitch, layLabel } from "../haptics";

/** Goes last in a button, so an iPhone taps back when it is pressed. The button needs a position of its own. */
export function Tap({ inset = "0" }: { inset?: string }) {
  const place = useRef<HTMLSpanElement>(null);
  const shown = hasSwitch();
  useLayoutEffect(() => (place.current ? layLabel(place.current, inset) : undefined), [shown, inset]);
  return shown ? <span ref={place} aria-hidden="true" className="contents" /> : null;
}
