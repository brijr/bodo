import { tellApp } from "./native";

export type Theme = "system" | "light" | "dark";

const KEY = "bodo:theme";

export function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

/** Remembered on this device. The script in index.html applies it, there and before the first paint. */
export function setTheme(theme: Theme): void {
  try {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // Private mode or storage disabled
  }
  window.dispatchEvent(new Event(KEY));
  tellApp("theme", { theme });
}
