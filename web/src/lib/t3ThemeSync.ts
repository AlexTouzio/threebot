import {
  DEFAULT_THEME_PREFERENCES, normalizeThemePreferences, normalizeTypography, sanitizeFontFamily, TYPOGRAPHY_BOUNDS,
  type BuiltinPaletteId, type ThemeAppearance, type ThemePreferences,
} from "../../../shared/theme-preferences.mts";
import { CURATED_OPENVSX_THEMES } from "./openVsxThemes";
import { parseVsCodeTheme } from "./vscodeThemeImport";

/** Subset of T3 Code server settings (`server.getSettings` or `server.getConfig().settings`). */
export type T3ThemeSettingsInput = {
  defaultTheme?: unknown;
  defaultAppearance?: unknown;
  appearance?: unknown;
  theme?: unknown;
  fontSize?: unknown;
  uiFontSize?: unknown;
  chatFontSize?: unknown;
  messageFontSize?: unknown;
  codeFontSize?: unknown;
  editorFontSize?: unknown;
  monoFontSize?: unknown;
  fontFamily?: unknown;
  sansFontFamily?: unknown;
  uiFontFamily?: unknown;
  codeFontFamily?: unknown;
  monoFontFamily?: unknown;
  editorFontFamily?: unknown;
  composerFontFamily?: unknown;
  density?: unknown;
  compactMode?: unknown;
  fonts?: {
    sans?: unknown;
    mono?: unknown;
    code?: unknown;
    composer?: unknown;
    uiSize?: unknown;
    chatSize?: unknown;
    codeSize?: unknown;
  };
  typography?: {
    uiFontSize?: unknown;
    chatFontSize?: unknown;
    codeFontSize?: unknown;
    sansFamily?: unknown;
    codeFamily?: unknown;
    composerFamily?: unknown;
  };
  settings?: T3ThemeSettingsInput;
};

const T3_PALETTE_ALIASES: Record<string, BuiltinPaletteId> = {
  default: "t3",
  t3: "t3",
  "t3-default": "t3",
  "t3-code": "t3",
  t3chat: "t3-chat",
  "t3-chat": "t3-chat",
  amoled: "amoled",
  oled: "amoled",
  graphite: "graphite",
  grokbot: "grokbot",
  "grok-bot": "grokbot",
  sand: "grokbot",
  midnight: "midnight",
  grove: "grove",
  ocean: "ocean",
  ember: "ember",
  iris: "iris",
};

function mapT3Appearance(raw: unknown, fallback: ThemeAppearance): ThemeAppearance {
  if (typeof raw !== "string") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "light") return "light";
  if (normalized === "dark") return "dark";
  if (normalized === "system" || normalized === "auto") return "system";
  return fallback;
}

function readOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim().replace(/px$/i, ""));
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Map T3 Code's `defaultTheme`, `defaultAppearance`, and font/density preferences onto Threebot's
 * `ThemePreferences`. When `currentPreferences` is supplied with `matchT3Theme: false`, returns it
 * unchanged so explicit Threebot overrides are preserved.
 */
export function syncFromT3Preferences(
  t3Settings: T3ThemeSettingsInput | null | undefined,
  currentPreferences?: ThemePreferences,
): ThemePreferences {
  const base = currentPreferences
    ? normalizeThemePreferences(currentPreferences)
    : normalizeThemePreferences({ ...DEFAULT_THEME_PREFERENCES, matchT3Theme: true });

  if (currentPreferences && !base.matchT3Theme) {
    return base;
  }

  const raw = t3Settings?.settings && typeof t3Settings.settings === "object" ? t3Settings.settings : t3Settings;
  if (!raw || typeof raw !== "object") return base;

  const appearance = mapT3Appearance(
    raw.defaultAppearance ?? raw.appearance ?? raw.theme,
    base.appearance,
  );

  let activeThemeId = base.activeThemeId;
  const importedThemes = [...base.importedThemes];
  const rawTheme = typeof raw.defaultTheme === "string" ? raw.defaultTheme.trim() : "";

  if (rawTheme) {
    const slug = rawTheme.toLowerCase().replace(/[\s_]+/g, "-");
    if (Object.hasOwn(T3_PALETTE_ALIASES, slug)) {
      activeThemeId = T3_PALETTE_ALIASES[slug];
    } else {
      // Check existing imported themes by id or display name.
      const matchedImported = importedThemes.find(
        (t) => t.id.toLowerCase() === rawTheme.toLowerCase() || t.name.toLowerCase() === rawTheme.toLowerCase(),
      );
      if (matchedImported) {
        activeThemeId = matchedImported.id;
      } else {
        // Check curated Open VSX themes (e.g., "tokyo-night", "Catppuccin Mocha", "dracula").
        const curated = CURATED_OPENVSX_THEMES.find((item) => {
          const itemSlug = item.displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
          return (
            item.id.toLowerCase() === rawTheme.toLowerCase() ||
            item.extensionId.toLowerCase() === rawTheme.toLowerCase() ||
            item.displayName.toLowerCase() === rawTheme.toLowerCase() ||
            itemSlug === slug
          );
        });
        if (curated?.offlineTheme) {
          const parsed = parseVsCodeTheme(curated.offlineTheme, {
            id: curated.id,
            name: curated.displayName,
            source: "openvsx",
            extensionId: curated.extensionId,
            version: curated.version,
          }).theme;
          if (!importedThemes.some((t) => t.id === parsed.id)) {
            importedThemes.push(parsed);
          }
          activeThemeId = parsed.id;
        }
      }
    }
  }

  const uiSize = readOptionalNumber(
    raw.typography?.uiFontSize ?? raw.fonts?.uiSize ?? raw.uiFontSize ?? raw.fontSize,
  );
  const chatSize = readOptionalNumber(
    raw.typography?.chatFontSize ?? raw.fonts?.chatSize ?? raw.chatFontSize ?? raw.messageFontSize ?? raw.fontSize,
  );
  const codeSize = readOptionalNumber(
    raw.typography?.codeFontSize ?? raw.fonts?.codeSize ?? raw.codeFontSize ?? raw.editorFontSize ?? raw.monoFontSize,
  );

  const sansRaw = raw.typography?.sansFamily ?? raw.fonts?.sans ?? raw.sansFontFamily ?? raw.uiFontFamily ?? raw.fontFamily;
  const codeRaw = raw.typography?.codeFamily ?? raw.fonts?.code ?? raw.fonts?.mono ?? raw.codeFontFamily ?? raw.monoFontFamily ?? raw.editorFontFamily;
  const composerRaw = raw.typography?.composerFamily ?? raw.fonts?.composer ?? raw.composerFontFamily ?? sansRaw;

  const typography = normalizeTypography({
    uiFontSize: uiSize ?? base.typography.uiFontSize,
    chatFontSize:
      chatSize !== undefined
        ? Math.min(TYPOGRAPHY_BOUNDS.chatFontSize.max, Math.max(TYPOGRAPHY_BOUNDS.chatFontSize.min, chatSize))
        : base.typography.chatFontSize,
    codeFontSize: codeSize ?? base.typography.codeFontSize,
    sansFamily: sanitizeFontFamily(sansRaw, base.typography.sansFamily),
    codeFamily: sanitizeFontFamily(codeRaw, base.typography.codeFamily),
    composerFamily: sanitizeFontFamily(composerRaw, base.typography.composerFamily),
  });

  let density = base.density;
  if (raw.density === "compact" || raw.density === "comfortable") {
    density = raw.density;
  } else if (typeof raw.compactMode === "boolean") {
    density = raw.compactMode ? "compact" : "comfortable";
  }

  return normalizeThemePreferences({
    ...base,
    themeSource: "t3-sync",
    activeThemeId,
    appearance,
    importedThemes,
    typography,
    density,
    matchT3Theme: true,
  });
}
