package dev.threebot.mobile;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/** The {@code GET /api/bots} contract the native Bot directory uses, its order and its search. */
final class Bots {
    private static final Pattern SLUG = Pattern.compile("[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}");
    private static final Pattern MARKS = Pattern.compile("\\p{M}+");

    static final class Bot {
        final String slug, name, label;
        final boolean hidden, pinned, primary;

        Bot(String slug, String name, String label, boolean hidden, boolean pinned, boolean primary) {
            this.slug = slug;
            this.name = name == null || name.trim().isEmpty() ? slug : name.trim();
            this.label = label == null ? "" : label.trim();
            this.hidden = hidden;
            this.pinned = pinned;
            this.primary = primary;
        }

        String initial() {
            return name.isEmpty() ? "?" : new String(Character.toChars(name.codePointAt(0))).toUpperCase(Locale.ROOT);
        }
    }

    private Bots() { }

    /**
     * Reads {@code {"bots":[...]}}. A malformed entry, or one whose slug the app cannot link to, is
     * skipped rather than losing the whole list; a body that is not a Bot list throws.
     */
    static List<Bot> parse(String body) {
        Object root = Json.parse(body);
        if (!(root instanceof Map) || !(((Map<?, ?>) root).get("bots") instanceof List)) {
            throw new IllegalArgumentException("Not a Bot list");
        }
        List<Bot> bots = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        for (Object item : (List<?>) ((Map<?, ?>) root).get("bots")) {
            if (!(item instanceof Map)) continue;
            Map<?, ?> entry = (Map<?, ?>) item;
            Object slug = entry.get("slug");
            if (!(slug instanceof String) || !SLUG.matcher((String) slug).matches() || !seen.add((String) slug)) continue;
            bots.add(new Bot((String) slug, text(entry.get("name")), text(entry.get("label")),
                flag(entry.get("hidden")), flag(entry.get("pinned")), flag(entry.get("primary"))));
        }
        return bots;
    }

    /** The main Bot, then pinned Bots, then the rest, each group in the gateway's order. Hidden Bots only on request. */
    static List<Bot> order(List<Bot> bots, boolean includeHidden) {
        List<Bot> out = new ArrayList<>();
        for (int rank = 0; rank < 3; rank++) {
            for (Bot bot : bots) {
                if (!includeHidden && bot.hidden) continue;
                if ((bot.primary ? 0 : bot.pinned ? 1 : 2) == rank) out.add(bot);
            }
        }
        return out;
    }

    /** Bots whose name, label or slug contains every word of the query, ignoring case and accents. Hidden Bots match. */
    static List<Bot> search(List<Bot> bots, String query) {
        String folded = fold(query == null ? "" : query).trim();
        if (folded.isEmpty()) return order(bots, false);
        String[] words = folded.split("\\s+");
        List<Bot> out = new ArrayList<>();
        for (Bot bot : order(bots, true)) {
            String text = fold(bot.name + " " + bot.label + " " + bot.slug);
            boolean all = true;
            for (String word : words) all &= text.contains(word);
            if (all) out.add(bot);
        }
        return Collections.unmodifiableList(out);
    }

    static String fold(String text) {
        return MARKS.matcher(Normalizer.normalize(text, Normalizer.Form.NFD)).replaceAll("").toLowerCase(Locale.ROOT);
    }

    private static String text(Object value) { return value instanceof String ? (String) value : null; }
    private static boolean flag(Object value) { return Boolean.TRUE.equals(value); }
}
