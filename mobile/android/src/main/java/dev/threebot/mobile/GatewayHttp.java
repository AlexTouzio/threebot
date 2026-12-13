package dev.threebot.mobile;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;

/**
 * The few requests the app makes itself; everything else is the page's job. No cookie store, no
 * cache and no redirects: the page's Cookie header is passed in per request, so it can never follow
 * a redirect to another host, and a redirect from a signed-in route means the session is gone.
 * Nothing here logs, so cookies and bodies never reach logcat.
 */
final class GatewayHttp {
    enum Probe { SIGNED_IN, SIGNED_OUT, ACCESS_PROTECTED, NOT_THREEBOT }

    static final class Failure extends Exception {
        private static final long serialVersionUID = 1L;
        enum Kind { SIGNED_OUT, NOT_THREEBOT, HTTP, UNREACHABLE }
        final Kind kind;
        final int status;
        Failure(Kind kind, int status) { super(kind.name()); this.kind = kind; this.status = status; }
    }

    static final class Response {
        final int status;
        final String location;
        final byte[] body;
        Response(int status, String location, byte[] body) { this.status = status; this.location = location; this.body = body; }
        String text() { return new String(body, StandardCharsets.UTF_8); }
    }

    private static final int TIMEOUT_MS = 15_000;
    private static final int MAX_BODY = 4 << 20;

    private final Gateway gateway;
    private final String userAgent;

    GatewayHttp(Gateway gateway, String userAgent) {
        this.gateway = gateway;
        this.userAgent = userAgent;
    }

    /** Is this a Threebot gateway? Asked without cookies, before the address is saved. */
    Probe probe() throws Failure { return classify(get("/api/session", null, "application/json")); }

    /** Whether the page's session is signed in, asked with its cookies. */
    boolean signedIn(String cookie) throws Failure { return classify(get("/api/session", cookie, "application/json")) == Probe.SIGNED_IN; }

    List<Bots.Bot> bots(String cookie) throws Failure {
        Response response = get("/api/bots", cookie, "application/json");
        check(response);
        try { return Bots.parse(response.text()); }
        catch (IllegalArgumentException bad) { throw new Failure(Failure.Kind.NOT_THREEBOT, response.status); }
    }

    byte[] avatar(String slug, String cookie) throws Failure {
        if (!slug.matches("[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}")) throw new Failure(Failure.Kind.HTTP, 404);
        Response response = get("/api/bots/" + slug + "/avatar.png", cookie, "image/png");
        check(response);
        return response.body;
    }

    Probe classify(Response response) {
        if (response.status >= 300 && response.status < 400 && response.location != null) {
            try {
                String target = URI.create(gateway.origin + "/").resolve(response.location.trim()).toString();
                if (Gateway.isSignIn(target)) return Probe.ACCESS_PROTECTED;
            } catch (IllegalArgumentException ignored) { }
            return Probe.NOT_THREEBOT;
        }
        if (response.status != 200) return Probe.NOT_THREEBOT;
        try {
            Object root = Json.parse(response.text());
            Object authenticated = root instanceof Map ? ((Map<?, ?>) root).get("authenticated") : null;
            if (authenticated instanceof Boolean) return (Boolean) authenticated ? Probe.SIGNED_IN : Probe.SIGNED_OUT;
        } catch (IllegalArgumentException ignored) { }
        return Probe.NOT_THREEBOT;
    }

    private static void check(Response response) throws Failure {
        int status = response.status;
        if (status >= 200 && status < 300) return;
        if ((status >= 300 && status < 400) || status == 401 || status == 403) throw new Failure(Failure.Kind.SIGNED_OUT, status);
        throw new Failure(Failure.Kind.HTTP, status);
    }

    Response get(String path, String cookie, String accept) throws Failure {
        String url = gateway.origin + path;
        if (!path.startsWith("/") || !gateway.owns(url)) throw new Failure(Failure.Kind.NOT_THREEBOT, 0);
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestProperty("Accept", accept);
            if (userAgent != null) connection.setRequestProperty("User-Agent", userAgent);
            if (cookie != null && !cookie.isEmpty()) connection.setRequestProperty("Cookie", cookie);
            int status = connection.getResponseCode();
            String location = connection.getHeaderField("Location");
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            return new Response(status, location, read(stream));
        } catch (IOException | RuntimeException unreachable) {
            throw new Failure(Failure.Kind.UNREACHABLE, 0);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static byte[] read(InputStream stream) throws IOException {
        if (stream == null) return new byte[0];
        try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            for (int n; (n = in.read(buffer)) != -1; ) {
                if (out.size() + n > MAX_BODY) throw new IOException("Response too large");
                out.write(buffer, 0, n);
            }
            return out.toByteArray();
        }
    }
}
