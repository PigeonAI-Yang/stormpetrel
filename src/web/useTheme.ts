import { useEffect, useState } from "react";
import { loadThemePreference, saveThemePreference } from "./api";
import { resolveTheme, type ThemePreference } from "./theme";

function systemPrefersDark(): boolean {
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function useTheme(): {
  readonly preference: ThemePreference;
  readonly setPreference: (preference: ThemePreference) => void;
} {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => loadThemePreference());
  const [prefersDark, setPrefersDark] = useState(() => systemPrefersDark());

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => {
      setPrefersDark(media.matches);
    };
    update();
    media.addEventListener("change", update);
    return () => {
      media.removeEventListener("change", update);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = resolveTheme(preference, prefersDark);
  }, [preference, prefersDark]);

  function setPreference(nextPreference: ThemePreference): void {
    saveThemePreference(nextPreference);
    setPreferenceState(nextPreference);
  }

  return { preference, setPreference };
}
