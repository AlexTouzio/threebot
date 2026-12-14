package dev.threebot.mobile;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Small rules about the page, kept free of Android types: file picker types, theme colour, shared text. */
final class Page {
    static final int SHARE_LIMIT = 100_000;
    private static final Pattern HEX = Pattern.compile("^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$");
    private static final Pattern RGB = Pattern.compile("^rgba?\\(\\s*(\\d{1,3})\\s*[, ]\\s*(\\d{1,3})\\s*[, ]\\s*(\\d{1,3})\\s*(?:[,/]\\s*([0-9.]+%?)\\s*)?\\)$");

    private Page() { }

    /**
     * MIME types for a file input's accept list. Extensions are looked up; an empty result means any file,
     * which is what the page gets whenever one entry is unknown (the page checks the file itself).
     */
    static List<String> mimeTypes(String[] accept, Function<String, String> byExtension) {
        Set<String> types = new LinkedHashSet<>();
        if (accept != null) {
            for (String group : accept) {
                if (group == null) continue;
                for (String raw : group.split(",")) {
                    String entry = raw.trim().toLowerCase(Locale.ROOT);
                    if (entry.isEmpty()) continue;
                    String type = entry.startsWith(".") ? byExtension.apply(entry.substring(1)) : entry;
                    if (type == null || !type.matches("[a-z0-9.+-]+/([a-z0-9.+-]+|\\*)")) return new ArrayList<>();
                    types.add(type);
                }
            }
        }
        return new ArrayList<>(types);
    }

    /** Whether a picker can be served by the camera: it takes images only. */
    static boolean imagesOnly(List<String> types) {
        if (types.isEmpty()) return false;
        for (String type : types) if (!type.startsWith("image/")) return false;
        return true;
    }

    /** A CSS colour as the page's theme-color meta gives it ({@code #rgb}, {@code #rrggbb}, {@code rgb()}), as 0xRRGGBB. */
    static Integer themeColor(String css) {
        if (css == null) return null;
        String text = css.trim();
        if (text.length() >= 2 && text.startsWith("\"") && text.endsWith("\"")) text = text.substring(1, text.length() - 1).trim();
        Matcher hex = HEX.matcher(text);
        if (hex.matches()) {
            String digits = hex.group(1);
            if (digits.length() == 3) {
                StringBuilder full = new StringBuilder();
                for (char c : digits.toCharArray()) full.append(c).append(c);
                digits = full.toString();
            }
            return Integer.parseInt(digits.substring(0, 6), 16);
        }
        Matcher rgb = RGB.matcher(text.toLowerCase(Locale.ROOT));
        if (rgb.matches()) {
            int r = Integer.parseInt(rgb.group(1)), g = Integer.parseInt(rgb.group(2)), b = Integer.parseInt(rgb.group(3));
            if (r > 255 || g > 255 || b > 255) return null;
            return (r << 16) | (g << 8) | b;
        }
        return null;
    }

    /** Whether light text reads better on the colour (WCAG relative luminance below 0.179). */
    static boolean isDark(int rgb) {
        return 0.2126 * linear((rgb >> 16) & 0xff) + 0.7152 * linear((rgb >> 8) & 0xff) + 0.0722 * linear(rgb & 0xff) < 0.179;
    }

    private static double linear(int channel) {
        double c = channel / 255.0;
        return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }

    /** Text from another app's share, trimmed and capped; null when there is nothing to share. */
    static String sharedText(CharSequence text) {
        if (text == null) return null;
        String value = text.toString().trim();
        if (value.isEmpty()) return null;
        if (value.length() > SHARE_LIMIT) {
            int end = SHARE_LIMIT;
            if (Character.isHighSurrogate(value.charAt(end - 1))) end--;
            value = value.substring(0, end);
        }
        return value;
    }

    /** The one message the page receives for a share: {@code {"type":"threebot.share","text":...}}. */
    static String shareMessage(String text) {
        return "{\"type\":\"threebot.share\",\"text\":" + Json.quote(text) + "}";
    }
}
