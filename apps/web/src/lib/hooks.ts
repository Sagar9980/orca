import { useCallback, useEffect, useRef, useState } from "react";
import { desktop } from "./desktop";

export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writePref(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage can be unavailable (private mode, Electron sandbox); the pref just won't stick.
  }
}

export function usePrefersReducedMotion(): boolean {
  const [reduce, setReduce] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const mq = matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduce(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return reduce;
}

/** Eases from the shown value to `target` so counters roll instead of jumping; a new target mid-roll carries on from where it is. */
export function useTweenedNumber(target: number, ms = 700): number {
  const reduce = usePrefersReducedMotion();
  const [value, setValue] = useState(target);
  const shown = useRef(target);

  useEffect(() => {
    if (reduce) {
      shown.current = target;
      setValue(target);
      return;
    }
    const from = shown.current;
    if (from === target) return;
    const start = performance.now();
    let raf = requestAnimationFrame(function frame(now) {
      const p = Math.min(1, (now - start) / ms);
      const eased = 1 - (1 - p) ** 3;
      shown.current = from + (target - from) * eased;
      setValue(Math.round(shown.current));
      if (p < 1) raf = requestAnimationFrame(frame);
    });
    return () => cancelAnimationFrame(raf);
  }, [target, ms, reduce]);

  return value;
}

export type Theme = "light" | "dark";

/** Follows the OS until the user picks a theme, then remembers the choice. */
export function useTheme() {
  const [theme, setTheme] = useState<Theme | null>(() => {
    const saved = readPref("orca-theme");
    return saved === "light" || saved === "dark" ? saved : null;
  });

  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    void desktop?.setTheme(theme ?? "system").catch(() => {});
  }, [theme]);

  /** Null goes back to following the OS. */
  const pick = useCallback((next: Theme | null) => {
    writePref("orca-theme", next ?? "system");
    setTheme(next);
  }, []);

  const toggle = useCallback(() => {
    setTheme((current) => {
      const isDark = current ? current === "dark" : !matchMedia("(prefers-color-scheme: light)").matches;
      const next: Theme = isDark ? "light" : "dark";
      writePref("orca-theme", next);
      return next;
    });
  }, []);

  return { theme, pick, toggle };
}

/** Re-renders every `ms` while `active` is true and returns the current time. */
export function useNow(ms: number, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms, active]);
  return now;
}
