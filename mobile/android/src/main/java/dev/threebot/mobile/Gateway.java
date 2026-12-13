package dev.threebot.mobile;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Native navigation is pinned to one user-chosen gateway. Links can select a Bot, never a gateway. */
final class Gateway {
    private static final Pattern LINK = Pattern.compile("^threebot://open/?\\?bot=([a-zA-Z0-9][a-zA-Z0-9_-]{0,199})$");
    private static final Pattern SLUG = Pattern.compile("[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}");
    /** Cloudflare Access sign-in pages, which may stand in front of a remote gateway. */
    private static final String SIGN_IN_SUFFIX = ".cloudflareaccess.com";
    final String origin;

    private Gateway(String origin) { this.origin = origin; }

    static Gateway parse(String text, boolean debug) {
        if (text == null) return null;
        text = text.trim();
        if (text.isEmpty() || text.startsWith("/") || text.contains("\\")) return null;
        boolean inferred = !text.contains("://");
        try {
            URI uri = new URI(inferred ? "https://" + text : text);
            if (uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawAuthority().endsWith(":")) return null;
            int port = uri.getPort();
            if (port == 0 || port > 65535) return null;
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            if (host.contains("%")) return null;
            boolean local = host.equals("127.0.0.1") || host.equals("localhost") || host.equals("[::1]");
            boolean clear = debug && local && (inferred || "http".equalsIgnoreCase(uri.getScheme()));
            if (!clear && !"https".equalsIgnoreCase(uri.getScheme())) return null;
            return new Gateway((clear ? "http://" : "https://") + host
                + (port == -1 || port == (clear ? 80 : 443) ? "" : ":" + port));
        } catch (URISyntaxException ignored) { return null; }
    }

    boolean owns(String url) {
        if (url == null || !url.contains("://")) return false;
        Gateway target = parse(url, origin.startsWith("http://"));
        return target != null && target.origin.equals(origin);
    }

    /** {@code host} or {@code host:port}, for people. */
    String display() { return origin.substring(origin.indexOf("://") + 3); }

    static String botLink(String url) {
        Matcher match = LINK.matcher(url == null ? "" : url);
        return match.matches() ? match.group(1) : null;
    }

    /** Where an app link opens: a Bot's chat, the start page for a bare {@code threebot://open}, or nothing. */
    String appLink(String url) {
        if ("threebot://open".equals(url) || "threebot://open/".equals(url)) return origin + "/";
        String slug = botLink(url);
        return slug == null ? null : chat(slug);
    }

    String chat(String slug) {
        return origin + "/" + (slug != null && SLUG.matcher(slug).matches() ? "?bot=" + slug : "");
    }

    /** The shareable Bot slug open in a gateway page ({@code ?bot=}), if any. Archived references are not shareable. */
    String bot(String pageUrl) {
        if (!owns(pageUrl)) return null;
        try {
            String query = new URI(pageUrl).getRawQuery();
            if (query == null) return null;
            for (String pair : query.split("&")) {
                if (pair.startsWith("bot=")) {
                    String value = pair.substring(4);
                    return SLUG.matcher(value).matches() ? value : null;
                }
            }
        } catch (URISyntaxException ignored) { }
        return null;
    }

    static boolean isSignIn(String url) {
        try {
            URI uri = new URI(url);
            String host = uri.getHost();
            if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || uri.getRawUserInfo() != null) return false;
            host = host.toLowerCase(Locale.ROOT);
            return host.endsWith(SIGN_IN_SUFFIX) && host.length() > SIGN_IN_SUFFIX.length();
        } catch (URISyntaxException | NullPointerException ignored) { return false; }
    }
}
