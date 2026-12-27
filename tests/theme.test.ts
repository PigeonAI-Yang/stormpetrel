import { describe, expect, test } from "bun:test";
import { isThemePreference, resolveTheme, themePreferenceLabel } from "../src/web/theme";

describe("theme helpers", () => {
  test("resolves explicit light and dark preferences without consulting the system", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });

  test("resolves system preference from prefers-color-scheme", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
  });

  test("accepts only stored theme values supported by the segmented control", () => {
    expect(isThemePreference("light")).toBe(true);
    expect(isThemePreference("dark")).toBe(true);
    expect(isThemePreference("system")).toBe(true);
    expect(isThemePreference("blue")).toBe(false);
    expect(isThemePreference(null)).toBe(false);
  });

  test("uses concise Chinese labels", () => {
    expect(themePreferenceLabel("light")).toBe("浅色");
    expect(themePreferenceLabel("dark")).toBe("深色");
    expect(themePreferenceLabel("system")).toBe("系统");
  });
});
