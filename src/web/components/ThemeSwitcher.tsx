import { themePreferenceLabel, themePreferences, type ThemePreference } from "../theme";

interface ThemeSwitcherProps {
  readonly preference: ThemePreference;
  readonly onChange: (preference: ThemePreference) => void;
}

export function ThemeSwitcher({ preference, onChange }: ThemeSwitcherProps) {
  return (
    <div className="theme-switcher" role="group" aria-label="主题模式">
      {themePreferences.map((candidate) => (
        <button
          type="button"
          key={candidate}
          className={candidate === preference ? "theme-option theme-option-active" : "theme-option"}
          aria-pressed={candidate === preference}
          onClick={() => onChange(candidate)}
        >
          {themePreferenceLabel(candidate)}
        </button>
      ))}
    </div>
  );
}
