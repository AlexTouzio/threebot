package dev.threebot.mobile;

import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;

import static dev.threebot.mobile.Policy.Decision.*;

// Uses only the JDK: navigation policy, the /api/bots contract, the native HTTP client and page rules.
public class CoreTest {
    public static void main(String[] args) throws Exception {
        policy();
        json();
        bots();
        http();
        page();
        shareState();
        System.out.println("Policy, Bot directory, gateway HTTP, page and share state checks passed.");
    }

    static void policy() {
        Gateway g = Gateway.parse("https://work.example.com", false);
        assert Policy.decide(g, "https://work.example.com/?bot=a", true, false, false, false) == ALLOW;
        assert Policy.decide(g, "https://work.example.com/t3/file.pdf", true, true, true, false) == LOAD_IN_MAIN;
        assert Policy.decide(g, "https://team.cloudflareaccess.com/login", true, false, false, false) == ALLOW;
        assert Policy.decide(g, "https://idp.example.org/authorize", true, false, false, true) == ALLOW : "IdP pages during sign-in";
        assert Policy.decide(g, "https://idp.example.org/authorize", true, false, false, false) == CANCEL : "redirect away without a tap";
        assert Policy.decide(g, "http://idp.example.org/authorize", true, false, false, true) == CANCEL : "plain http IdP refused";
        assert Policy.decide(g, "https://docs.example.org/", true, false, true, false) == EXTERNAL;
        assert Policy.decide(g, "https://docs.example.org/", true, true, false, false) == EXTERNAL;
        assert Policy.decide(g, "mailto:a@example.com", true, false, true, false) == EXTERNAL;
        assert Policy.decide(g, "sms:+15550100", true, false, true, false) == EXTERNAL;
        assert Policy.decide(g, "tel:+15550100", true, false, true, false) == EXTERNAL;
        assert Policy.decide(g, "mailto:a@example.com", true, false, false, false) == CANCEL;
        assert Policy.decide(g, "intent://scan/#Intent;scheme=zxing;end", true, false, true, false) == CANCEL;
        assert Policy.decide(g, "javascript:alert(1)", true, false, true, false) == CANCEL;
        assert Policy.decide(g, "file:///sdcard/x", true, false, true, false) == CANCEL;
        assert Policy.decide(g, "content://x/y", true, false, true, false) == CANCEL;
        assert Policy.decide(g, "data:text/html,hi", true, false, true, false) == CANCEL;
        assert Policy.decide(g, "data:text/html,hi", false, false, false, false) == ALLOW;
        assert Policy.decide(g, "blob:https://work.example.com/1", true, true, true, false) == CANCEL;
        assert Policy.decide(g, "https://embed.example.org/", false, false, false, false) == ALLOW;
        assert Policy.decide(g, "mailto:x@example.com", false, false, true, false) == CANCEL;
        assert Policy.decide(g, "about:blank", true, false, false, false) == ALLOW;
        assert Policy.decide(g, "about:config", true, false, false, false) == CANCEL;
        assert Policy.decide(g, "https://work.example.com.evil.example/", true, false, false, false) == CANCEL;
        assert Policy.decide(g, "HTTPS://WORK.example.com/", true, false, false, false) == ALLOW;
        assert "android.intent.action.SENDTO".equals(Policy.externalAction("mailto"));
        assert "android.intent.action.DIAL".equals(Policy.externalAction("tel"));
        assert Policy.externalAction("market") == null;
    }

    static void json() {
        Object v = Json.parse(" {\"a\":[1,-2.5e2,true,false,null,\"x\\n\\u00e9\\\"\"],\"b\":{}} ");
        assert v instanceof Map;
        List<?> a = (List<?>) ((Map<?, ?>) v).get("a");
        assert a.get(1).equals(-250.0) && a.get(4) == null && a.get(5).equals("x\n\u00e9\"");
        for (String bad : new String[]{"", "{", "[1,]", "{\"a\" 1}", "tru", "\"x", "{} x", "\"\\q\""}) {
            try { Json.parse(bad); assert false : bad; } catch (IllegalArgumentException expected) { }
        }
        String tricky = "line\nquote\" back\\ tab\t \u2028 </script>";
        assert Json.parse(Json.quote(tricky)).equals(tricky);
        assert !Json.quote("\u2028").contains("\u2028");
    }

    static void bots() {
        String body = "{\"bots\":[{\"slug\":\"helper\",\"name\":\"Helper\",\"label\":\"Docs\"},"
            + "{\"slug\":\"main\",\"name\":\"  \",\"primary\":true},"
            + "{\"slug\":\"secret\",\"name\":\"Caf\u00e9 Bot\",\"hidden\":true},"
            + "{\"slug\":\"pin\",\"name\":\"Pinned\",\"pinned\":true,\"extra\":{\"x\":1}},"
            + "{\"slug\":\"bad slug\"},{\"name\":\"no slug\"},{\"slug\":\"helper\",\"name\":\"Duplicate\"},7,"
            + "{\"slug\":\"archived:abc\"},{\"slug\":\"plain\",\"name\":42,\"hidden\":\"yes\"}]}";
        List<Bots.Bot> bots = Bots.parse(body);
        assert names(bots).equals(Arrays.asList("helper", "main", "secret", "pin", "plain")) : names(bots);
        assert bots.get(1).name.equals("main") && bots.get(4).name.equals("plain") && !bots.get(4).hidden;
        assert names(Bots.order(bots, false)).equals(Arrays.asList("main", "pin", "helper", "plain"));
        assert names(Bots.search(bots, "")).equals(Arrays.asList("main", "pin", "helper", "plain"));
        assert names(Bots.search(bots, "cafe")).equals(Arrays.asList("secret")) : "hidden Bots match a search, accents folded";
        assert names(Bots.search(bots, "DOCS help")).equals(Arrays.asList("helper"));
        assert Bots.search(bots, "nothing").isEmpty();
        assert bots.get(2).initial().equals("C");
        for (String bad : new String[]{"[]", "{\"bots\":{}}", "<html>", "{}"}) {
            try { Bots.parse(bad); assert false : bad; } catch (IllegalArgumentException expected) { }
        }
    }

    static void http() throws Exception {
        HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        AtomicReference<String> cookieSeen = new AtomicReference<>("unset");
        AtomicReference<String> sessionBody = new AtomicReference<>("{\"authenticated\":true}");
        server.createContext("/api/session", exchange -> {
            cookieSeen.set(exchange.getRequestHeaders().getFirst("Cookie"));
            byte[] out = sessionBody.get().getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, out.length);
            exchange.getResponseBody().write(out);
            exchange.close();
        });
        server.createContext("/api/bots", exchange -> {
            String cookie = exchange.getRequestHeaders().getFirst("Cookie");
            if (cookie == null) {
                exchange.getResponseHeaders().add("Location", "https://team.cloudflareaccess.com/login");
                exchange.sendResponseHeaders(302, -1);
            } else if (cookie.equals("expired=1")) {
                exchange.sendResponseHeaders(401, -1);
            } else {
                byte[] out = "{\"bots\":[{\"slug\":\"a\",\"name\":\"A\"}]}".getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, out.length);
                exchange.getResponseBody().write(out);
            }
            exchange.close();
        });
        server.start();
        try {
            Gateway g = Gateway.parse("http://127.0.0.1:" + server.getAddress().getPort(), true);
            GatewayHttp http = new GatewayHttp(g, "Test");
            assert http.probe() == GatewayHttp.Probe.SIGNED_IN;
            assert cookieSeen.get() == null : "the probe sends no cookies";
            sessionBody.set("{\"authenticated\":false}");
            assert !http.signedIn("s=1") && "s=1".equals(cookieSeen.get());
            sessionBody.set("<html>hello</html>");
            assert http.probe() == GatewayHttp.Probe.NOT_THREEBOT;
            assert http.bots("s=1").get(0).slug.equals("a");
            assert failure(http, null) == GatewayHttp.Failure.Kind.SIGNED_OUT : "a redirect is not followed";
            assert failure(http, "expired=1") == GatewayHttp.Failure.Kind.SIGNED_OUT;
            assert http.classify(new GatewayHttp.Response(302, "https://team.cloudflareaccess.com/x", new byte[0])) == GatewayHttp.Probe.ACCESS_PROTECTED;
            assert http.classify(new GatewayHttp.Response(302, "/login", new byte[0])) == GatewayHttp.Probe.NOT_THREEBOT;
            try { http.avatar("../etc", "s=1"); assert false; } catch (GatewayHttp.Failure expected) { }
        } finally {
            server.stop(0);
        }
        GatewayHttp down = new GatewayHttp(Gateway.parse("http://127.0.0.1:1", true), null);
        try { down.probe(); assert false; } catch (GatewayHttp.Failure f) { assert f.kind == GatewayHttp.Failure.Kind.UNREACHABLE; }
    }

    static void page() {
        java.util.function.Function<String, String> ext = e -> Map.of("zip", "application/zip", "json", "application/json", "csv", "text/csv").get(e);
        assert Page.mimeTypes(new String[]{"image/*,video/*"}, ext).equals(Arrays.asList("image/*", "video/*"));
        assert Page.mimeTypes(new String[]{".zip"}, ext).equals(Arrays.asList("application/zip"));
        assert Page.mimeTypes(new String[]{".json", ".threebot.json"}, ext).isEmpty() : "an unknown extension allows any file";
        assert Page.mimeTypes(new String[]{".csv", "text/csv"}, ext).equals(Arrays.asList("text/csv"));
        assert Page.mimeTypes(new String[]{""}, ext).isEmpty() && Page.mimeTypes(null, ext).isEmpty();
        assert Page.imagesOnly(Arrays.asList("image/*")) && !Page.imagesOnly(Arrays.asList("image/*", "video/*"));
        assert !Page.imagesOnly(Arrays.asList());
        assert Page.themeColor("#000000") == 0 && Page.themeColor("#fff") == 0xffffff;
        assert Page.themeColor("\"#AD93FF\"") == 0xad93ff && Page.themeColor("rgb(16, 16, 17)") == 0x101011;
        assert Page.themeColor("#ad93ff80") == 0xad93ff && Page.themeColor("red") == null && Page.themeColor("rgb(300,0,0)") == null;
        assert Page.isDark(0x101011) && !Page.isDark(0xffffff) && !Page.isDark(0xad93ff);
        assert Page.sharedText("  \n ") == null && Page.sharedText(null) == null && Page.sharedText(" hi ").equals("hi");
        assert Page.sharedText("x".repeat(Page.SHARE_LIMIT + 5)).length() == Page.SHARE_LIMIT;
        String message = Page.shareMessage("a \"b\"\n");
        Map<?, ?> parsed = (Map<?, ?>) Json.parse(message);
        assert parsed.get("type").equals("threebot.share") && parsed.get("text").equals("a \"b\"\n") && parsed.size() == 2;
    }

    static void shareState() {
        String g1 = "https://one.example.com", g2 = "https://two.example.com";

        // Preview truncation preserves surrogate pairs and ignores empty input.
        assert ShareState.preview("hi").equals("hi");
        assert ShareState.preview("a".repeat(ShareState.PREVIEW_LIMIT)).length() == ShareState.PREVIEW_LIMIT;
        String withEmoji = "a".repeat(ShareState.PREVIEW_LIMIT - 1) + "\uD83D\uDE00tail";
        String cut = ShareState.preview(withEmoji);
        assert cut.equals("a".repeat(ShareState.PREVIEW_LIMIT - 1) + "…") : "must not split high surrogate";

        ShareState s = new ShareState();
        assert !s.receive(null) && !s.receive("") && s.phase() == ShareState.Phase.EMPTY;

        // Share arriving before a gateway is chosen waits for gateway, then asks for confirmation.
        assert s.receive("first") && s.pendingPrompt() == null;
        s.setGateway(g1);
        s.setPage(1);
        ShareState.Prompt p1 = s.pendingPrompt();
        assert p1 != null && p1.gateway.equals(g1) && p1.text.equals("first");
        assert !s.confirm(p1.shareId + 1, g1) && !s.confirm(p1.shareId, g2) && !s.decline(p1.shareId + 1);
        assert s.beginCheck(g1, 1) == null : "unconfirmed share cannot check";
        assert s.confirm(p1.shareId, g1) && s.pendingPrompt() == null;

        // Switching gateway while a check is in flight resets consent and never blocks the new gateway's check.
        ShareState.Attempt g1Check = s.beginCheck(g1, 1);
        assert g1Check != null && s.beginCheck(g1, 1) == null : "duplicate check blocked while checking";
        s.setGateway(g2);
        s.setPage(2);
        ShareState.Prompt p1ForG2 = s.pendingPrompt();
        assert p1ForG2 != null && p1ForG2.gateway.equals(g2) && p1ForG2.shareId == p1.shareId;
        assert s.confirm(p1ForG2.shareId, g2);
        ShareState.Attempt g2Check = s.beginCheck(g2, 2);
        assert g2Check != null : "stale G1 check must not block G2 check";
        assert s.onCheckResult(g1Check, true, g2, 2).kind == ShareState.CheckOutcome.Kind.IGNORED;
        assert s.onCheckResult(g1Check, false, g2, 2).kind == ShareState.CheckOutcome.Kind.IGNORED;
        ShareState.CheckOutcome g2Settle = s.onCheckResult(g2Check, true, g2, 2);
        assert g2Settle.kind == ShareState.CheckOutcome.Kind.SETTLE;
        // Same-gateway update preserves state.
        s.setGateway(g2);
        assert s.phase() == ShareState.Phase.SETTLING;

        // Replacing share A (even with identical text) invalidates A's delayed handoff and in-flight check.
        assert s.receive("first");
        ShareState.Prompt p2 = s.pendingPrompt();
        assert p2 != null && p2.shareId != p1.shareId && !p2.sameQuestion(p1);
        assert !s.decline(p1.shareId) && !s.confirm(p1.shareId, g2) : "old dialog cannot act on replacement";
        assert s.confirm(p2.shareId, g2);
        assert !s.beginPost(g2Settle.handoff, g2, 2) : "late delayed handoff for A cannot post B";
        ShareState.Attempt checkA = s.beginCheck(g2, 2);
        assert checkA != null;
        assert s.receive("second");
        ShareState.Prompt p3 = s.pendingPrompt();
        assert p3 != null && s.confirm(p3.shareId, g2);
        ShareState.Attempt checkB = s.beginCheck(g2, 2);
        assert checkB != null : "in-flight check for A must not block B";
        assert s.onCheckResult(checkA, true, g2, 2).kind == ShareState.CheckOutcome.Kind.IGNORED;
        assert s.onCheckResult(checkA, false, g2, 2).kind == ShareState.CheckOutcome.Kind.IGNORED;
        ShareState.CheckOutcome settleB = s.onCheckResult(checkB, true, g2, 2);
        assert settleB.kind == ShareState.CheckOutcome.Kind.SETTLE;

        // Page change invalidates settling handoff; fresh check on new page succeeds once and prevents duplicate posting.
        s.setPage(3);
        assert s.phase() == ShareState.Phase.CONFIRMED;
        assert !s.beginPost(settleB.handoff, g2, 3) && !s.beginPost(settleB.handoff, g2, 2);
        ShareState.Attempt checkPage3 = s.beginCheck(g2, 3);
        ShareState.CheckOutcome settlePage3 = s.onCheckResult(checkPage3, true, g2, 3);
        assert settlePage3.kind == ShareState.CheckOutcome.Kind.SETTLE;
        assert s.beginCheck(g2, 3) == null : "no duplicate check while settling";
        assert s.onInteraction(g2, 3) == null : "interaction does not disturb settling";
        assert s.beginPost(settlePage3.handoff, g2, 3) && s.isPosting();
        assert !s.beginPost(settlePage3.handoff, g2, 3) : "cannot post twice";
        assert s.beginCheck(g2, 3) == null && s.onInteraction(g2, 3) == null;
        assert s.finishPost(settlePage3.handoff, g2, 3) && s.phase() == ShareState.Phase.EMPTY;
        assert !s.finishPost(settlePage3.handoff, g2, 3) : "duplicate reply/timeout ignored";

        // In-page sign-in without navigation: bounded retries stop when idle, then interaction wakes a bounded burst.
        assert s.receive("after-login");
        ShareState.Prompt loginPrompt = s.pendingPrompt();
        assert s.confirm(loginPrompt.shareId, g2);
        ShareState.Attempt firstCheck = s.beginCheck(g2, 3);
        ShareState.CheckOutcome wait = s.onCheckResult(firstCheck, false, g2, 3);
        assert wait.kind == ShareState.CheckOutcome.Kind.WAIT_SIGN_IN && wait.showSignInNotice && wait.retry != null;
        assert wait.retry.delayMs == ShareState.SIGN_IN_RETRY_MS[0];
        ShareState.Retry currentRetry = wait.retry;
        for (int i = 0; i < ShareState.SIGN_IN_RETRY_MS.length; i++) {
            assert currentRetry != null && currentRetry.delayMs == ShareState.SIGN_IN_RETRY_MS[i];
            ShareState.Attempt retryCheck = s.beginRetry(currentRetry.attempt, g2, 3);
            assert retryCheck != null;
            assert s.beginRetry(currentRetry.attempt, g2, 3) == null : "retry token single-use";
            ShareState.CheckOutcome next = s.onCheckResult(retryCheck, false, g2, 3);
            assert next.kind == ShareState.CheckOutcome.Kind.WAIT_SIGN_IN && !next.showSignInNotice;
            currentRetry = next.retry;
        }
        assert currentRetry == null : "must stop polling once idle";
        assert s.onInteraction(g1, 3) == null && s.onInteraction(g2, 4) == null;
        // User interacts (e.g. taps Sign in in-page): wakes bounded burst starting at step 0, coalescing rapid taps.
        ShareState.Retry woke = s.onInteraction(g2, 3);
        assert woke != null && woke.delayMs == ShareState.SIGN_IN_RETRY_MS[0];
        assert s.onInteraction(g2, 3) == null : "rapid taps reuse imminent step-0 retry";
        // Interaction during a slower backoff step (step 1) pulls retry back to step 0 and invalidates old step 1.
        ShareState.Attempt wokeCheck = s.beginRetry(woke.attempt, g2, 3);
        ShareState.CheckOutcome step1 = s.onCheckResult(wokeCheck, false, g2, 3);
        assert step1.retry != null && step1.retry.delayMs == ShareState.SIGN_IN_RETRY_MS[1];
        ShareState.Retry pulled = s.onInteraction(g2, 3);
        assert pulled != null && pulled.delayMs == ShareState.SIGN_IN_RETRY_MS[0];
        assert s.beginRetry(step1.retry.attempt, g2, 3) == null : "superseded slow retry invalidated";
        // Interaction during the final in-flight retry resets the bounded burst instead of going idle.
        ShareState.Attempt lastInFlight = null;
        ShareState.Retry cursor = pulled;
        for (int i = 0; i < ShareState.SIGN_IN_RETRY_MS.length; i++) {
            lastInFlight = s.beginRetry(cursor.attempt, g2, 3);
            if (i == ShareState.SIGN_IN_RETRY_MS.length - 1) assert s.onInteraction(g2, 3) == null;
            cursor = s.onCheckResult(lastInFlight, false, g2, 3).retry;
        }
        assert cursor != null && cursor.delayMs == ShareState.SIGN_IN_RETRY_MS[0] : "interaction during final retry wakes fresh burst";
        // Stale pauseIfActive does not disrupt active delivery; active pauseIfActive reverts to CONFIRMED.
        s.pauseIfActive(woke.attempt);
        assert s.phase() == ShareState.Phase.WAITING_SIGN_IN;
        // In-page sign-in succeeds without navigation!
        ShareState.Attempt signedInCheck = s.beginRetry(cursor.attempt, g2, 3);
        ShareState.CheckOutcome ready = s.onCheckResult(signedInCheck, true, g2, 3);
        assert ready.kind == ShareState.CheckOutcome.Kind.SETTLE;
        s.pauseIfActive(signedInCheck);
        assert s.phase() == ShareState.Phase.SETTLING : "stale check cannot pause active settle";
        assert s.beginPost(ready.handoff, g2, 3) && s.finishPost(ready.handoff, g2, 3);

        // Pause cancels pending check/retry without losing consent or re-showing sign-in toast; Forget wipes everything.
        assert s.receive("pause-and-forget");
        ShareState.Prompt pf = s.pendingPrompt();
        assert s.confirm(pf.shareId, g2);
        ShareState.Attempt c1 = s.beginCheck(g2, 3);
        ShareState.CheckOutcome w1 = s.onCheckResult(c1, false, g2, 3);
        assert w1.showSignInNotice && w1.retry != null;
        s.pauseIfActive(w1.retry.attempt);
        assert s.phase() == ShareState.Phase.CONFIRMED;
        assert s.beginRetry(w1.retry.attempt, g2, 3) == null : "paused retry invalidated";
        ShareState.Attempt resumedCheck = s.beginCheck(g2, 3);
        ShareState.CheckOutcome w2 = s.onCheckResult(resumedCheck, false, g2, 3);
        assert !w2.showSignInNotice : "notice shown only once per share+gateway";
        ShareState.Attempt beforePauseSettle = s.beginRetry(w2.retry.attempt, g2, 3);
        ShareState.Attempt pausedHandoff = s.onCheckResult(beforePauseSettle, true, g2, 3).handoff;
        s.pauseDelivery();
        assert s.phase() == ShareState.Phase.CONFIRMED && !s.beginPost(pausedHandoff, g2, 3);
        // Forget invalidates even an in-flight POSTING handoff and clears text so reconnecting to same gateway stays empty.
        ShareState.Attempt beforeForgetCheck = s.beginCheck(g2, 3);
        ShareState.Attempt beforeForgetHandoff = s.onCheckResult(beforeForgetCheck, true, g2, 3).handoff;
        assert s.beginPost(beforeForgetHandoff, g2, 3);
        s.forget();
        assert s.phase() == ShareState.Phase.EMPTY && s.pendingPrompt() == null;
        s.setGateway(g2);
        s.setPage(4);
        assert s.pendingPrompt() == null;
        assert !s.finishPost(beforeForgetHandoff, g2, 3) && !s.finishPost(beforeForgetHandoff, g2, 4);

        // Page change or gateway change while POSTING clears the share so it cannot duplicate-post.
        assert s.receive("no-dup-on-nav");
        assert s.confirm(s.pendingPrompt().shareId, g2);
        ShareState.Attempt navHandoff = s.onCheckResult(s.beginCheck(g2, 4), true, g2, 4).handoff;
        assert s.beginPost(navHandoff, g2, 4);
        s.setPage(5);
        assert s.phase() == ShareState.Phase.EMPTY && !s.finishPost(navHandoff, g2, 5);

        assert s.receive("no-dup-on-switch");
        assert s.confirm(s.pendingPrompt().shareId, g2);
        ShareState.Attempt switchHandoff = s.onCheckResult(s.beginCheck(g2, 5), true, g2, 5).handoff;
        assert s.beginPost(switchHandoff, g2, 5);
        s.setGateway(g1);
        assert s.phase() == ShareState.Phase.EMPTY && s.pendingPrompt() == null && !s.finishPost(switchHandoff, g1, 5);
    }

    static GatewayHttp.Failure.Kind failure(GatewayHttp http, String cookie) {
        try { http.bots(cookie); return null; } catch (GatewayHttp.Failure f) { return f.kind; }
    }

    static List<String> names(List<Bots.Bot> bots) {
        List<String> out = new java.util.ArrayList<>();
        for (Bots.Bot bot : bots) out.add(bot.slug);
        return out;
    }
}
