package dev.threebot.mobile;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * What the web view may do, without Android types so the rules are tested on the JDK. Gateway pages
 * load in the app, and so do Cloudflare Access sign-in pages and (during a sign-in) the identity
 * provider's https pages, so the session cookie lands in the app. Everything else leaves the app,
 * and only on a tap or a new window the person asked for.
 */
final class Policy {
    enum Decision { ALLOW, LOAD_IN_MAIN, EXTERNAL, CANCEL }

    private static final Pattern SCHEME = Pattern.compile("^([a-zA-Z][a-zA-Z0-9+.-]*):");

    private Policy() { }

    static String scheme(String url) {
        Matcher match = SCHEME.matcher(url == null ? "" : url);
        return match.find() ? match.group(1).toLowerCase(Locale.ROOT) : "";
    }

    static Decision decide(Gateway gateway, String url, boolean mainFrame, boolean newWindow, boolean gesture, boolean signingIn) {
        String scheme = scheme(url);
        boolean topLevel = mainFrame || newWindow;
        boolean web = scheme.equals("https") || scheme.equals("http");
        switch (scheme) {
            case "about": return url.equals("about:blank") || url.equals("about:srcdoc") ? Decision.ALLOW : Decision.CANCEL;
            // Inline documents and files the page builds, inside its own frames; never a whole page.
            case "blob": case "data": return topLevel ? Decision.CANCEL : Decision.ALLOW;
            default: break;
        }
        if (web && gateway.owns(url)) return newWindow ? Decision.LOAD_IN_MAIN : Decision.ALLOW;
        if (Gateway.isSignIn(url)) return newWindow ? Decision.LOAD_IN_MAIN : Decision.ALLOW;
        if (signingIn && mainFrame && !newWindow && scheme.equals("https")) return Decision.ALLOW;
        // Frames inside the gateway's page (embeds): the page's own CSP decides what may load.
        if (!topLevel) return web ? Decision.ALLOW : Decision.CANCEL;
        if (externalAction(scheme) != null && (gesture || newWindow)) return Decision.EXTERNAL;
        // A redirect or script sending the whole page elsewhere, or a scheme with no business here.
        return Decision.CANCEL;
    }

    /** The Android intent action for a link that leaves the app, or null for schemes the app never hands on. */
    static String externalAction(String scheme) {
        switch (scheme) {
            case "http": case "https": return "android.intent.action.VIEW";
            case "mailto": case "sms": case "smsto": return "android.intent.action.SENDTO";
            case "tel": return "android.intent.action.DIAL";
            default: return null;
        }
    }
}
