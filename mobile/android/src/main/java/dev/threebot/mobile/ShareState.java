package dev.threebot.mobile;

import java.util.Objects;

/**
 * Per-share consent and delivery state, kept free of Android types so its transitions and stale
 * callback guards are tested on the JDK.
 *
 * Every confirmation prompt, session check, bounded sign-in retry, delayed handoff and in-flight
 * post is bound to one share, gateway origin and page generation. Replacing the share, changing or
 * forgetting the gateway, or leaving the page invalidates older work.
 */
final class ShareState {
    /** Bounded backoff while waiting for an in-page sign-in, after a check or user interaction. */
    static final long[] SIGN_IN_RETRY_MS = {800, 2_000, 4_000, 8_000};
    static final int PREVIEW_LIMIT = 280;

    enum Phase { EMPTY, UNCONFIRMED, CONFIRMED, CHECKING, WAITING_SIGN_IN, SETTLING, POSTING }

    static final class Prompt {
        final long shareId;
        final String gateway;
        final String text;
        final String preview;

        Prompt(long shareId, String gateway, String text, String preview) {
            this.shareId = shareId;
            this.gateway = gateway;
            this.text = text;
            this.preview = preview;
        }

        boolean sameQuestion(Prompt other) {
            return other != null && shareId == other.shareId && gateway.equals(other.gateway);
        }
    }

    static final class Attempt {
        final long shareId;
        final String gateway;
        final long page;
        final long token;
        final String text;

        Attempt(long shareId, String gateway, long page, long token, String text) {
            this.shareId = shareId;
            this.gateway = gateway;
            this.page = page;
            this.token = token;
            this.text = text;
        }
    }

    static final class Retry {
        final Attempt attempt;
        final long delayMs;

        Retry(Attempt attempt, long delayMs) {
            this.attempt = attempt;
            this.delayMs = delayMs;
        }
    }

    static final class CheckOutcome {
        enum Kind { IGNORED, SETTLE, WAIT_SIGN_IN }

        static final CheckOutcome IGNORED = new CheckOutcome(Kind.IGNORED, null, false, null);

        final Kind kind;
        final Attempt handoff;
        final boolean showSignInNotice;
        final Retry retry;

        private CheckOutcome(Kind kind, Attempt handoff, boolean showSignInNotice, Retry retry) {
            this.kind = kind;
            this.handoff = handoff;
            this.showSignInNotice = showSignInNotice;
            this.retry = retry;
        }

        static CheckOutcome settle(Attempt handoff) {
            return new CheckOutcome(Kind.SETTLE, handoff, false, null);
        }

        static CheckOutcome waitSignIn(boolean showSignInNotice, Retry retry) {
            return new CheckOutcome(Kind.WAIT_SIGN_IN, null, showSignInNotice, retry);
        }
    }

    private long nextShareId;
    private long nextToken;

    private String gateway;
    private long page;

    private Phase phase = Phase.EMPTY;
    private long shareId;
    private String text;
    private String confirmedGateway;
    private long activePage;
    private long activeToken;
    private boolean signInNoticed;
    private int retryIndex;
    private int scheduledRetryIndex = -1;
    private boolean interactionDuringCheck;

    static String preview(String text) {
        int end = Math.min(text.length(), PREVIEW_LIMIT);
        if (end < text.length() && Character.isHighSurrogate(text.charAt(end - 1))) end--;
        return end < text.length() ? text.substring(0, end) + "…" : text;
    }

    Phase phase() { return phase; }

    boolean isPosting() { return phase == Phase.POSTING; }

    /** Replaces any existing share (and invalidates all work for the previous one). */
    boolean receive(String sharedText) {
        if (sharedText == null || sharedText.isEmpty()) return false;
        clearShare();
        shareId = ++nextShareId;
        text = sharedText;
        phase = Phase.UNCONFIRMED;
        return true;
    }

    /** Updates the chosen gateway. Switching gateways invalidates consent and old work. */
    void setGateway(String origin) {
        if (Objects.equals(gateway, origin)) return;
        gateway = origin;
        if (origin == null) {
            clearShare();
            return;
        }
        if (phase == Phase.EMPTY) return;
        if (phase == Phase.POSTING) {
            // Already posted to the old gateway: never re-ask or re-post to another gateway.
            clearShare();
            return;
        }
        // Any unposted share must be confirmed anew for the new gateway.
        phase = Phase.UNCONFIRMED;
        confirmedGateway = null;
        clearDelivery();
        signInNoticed = false;
    }

    /** Clears gateway, text and all in-flight share work. */
    void forget() {
        gateway = null;
        clearShare();
    }

    /** Advances the current page generation, invalidating page-bound checks, retries and handoffs. */
    void setPage(long pageId) {
        if (page == pageId) return;
        page = pageId;
        if (phase == Phase.POSTING) {
            // The posted page is gone; clear so it can never be posted a second time.
            clearShare();
        } else if (phase == Phase.CHECKING || phase == Phase.WAITING_SIGN_IN || phase == Phase.SETTLING) {
            phase = Phase.CONFIRMED;
            clearDelivery();
        }
    }

    /** Pauses checks, retries and settle delays while backgrounded or covered by Setup. */
    void pauseDelivery() {
        if (phase == Phase.CHECKING || phase == Phase.WAITING_SIGN_IN || phase == Phase.SETTLING) {
            phase = Phase.CONFIRMED;
            clearDelivery();
        }
    }

    /** Reverts to CONFIRMED only if {@code attempt} is still the active delivery step. */
    void pauseIfActive(Attempt attempt) {
        if (matchesActive(attempt, gateway, page)
            && (phase == Phase.CHECKING || phase == Phase.WAITING_SIGN_IN || phase == Phase.SETTLING)) {
            pauseDelivery();
        }
    }

    /** The confirmation question to ask for the current gateway, or null if none is needed. */
    Prompt pendingPrompt() {
        if (phase != Phase.UNCONFIRMED || gateway == null || text == null) return null;
        return new Prompt(shareId, gateway, text, preview(text));
    }

    /** Records consent only for the exact current share and gateway. */
    boolean confirm(long id, String gatewayOrigin) {
        if (phase != Phase.UNCONFIRMED || shareId != id || gateway == null || !gateway.equals(gatewayOrigin)) return false;
        phase = Phase.CONFIRMED;
        confirmedGateway = gatewayOrigin;
        clearDelivery();
        signInNoticed = false;
        return true;
    }

    /** Discards an unconfirmed share only if {@code id} still matches it. */
    boolean decline(long id) {
        if (phase != Phase.UNCONFIRMED || shareId != id) return false;
        clearShare();
        return true;
    }

    /** Starts an immediate session check when confirmed and not already checking, settling or posting. */
    Attempt beginCheck(String gatewayOrigin, long pageId) {
        if (phase != Phase.CONFIRMED && phase != Phase.WAITING_SIGN_IN) return null;
        if (gateway == null || !gateway.equals(gatewayOrigin) || confirmedGateway == null || !confirmedGateway.equals(gatewayOrigin)) return null;
        if (pageId == 0 || page != pageId) return null;
        phase = Phase.CHECKING;
        activePage = pageId;
        activeToken = ++nextToken;
        retryIndex = 0;
        scheduledRetryIndex = -1;
        interactionDuringCheck = false;
        return new Attempt(shareId, confirmedGateway, pageId, activeToken, text);
    }

    /** Starts a scheduled bounded retry only if it still matches the current share, gateway and page. */
    Attempt beginRetry(Attempt scheduled, String gatewayOrigin, long pageId) {
        if (phase != Phase.WAITING_SIGN_IN || scheduledRetryIndex < 0) return null;
        if (!matchesActive(scheduled, gatewayOrigin, pageId)) return null;
        phase = Phase.CHECKING;
        retryIndex = scheduledRetryIndex + 1;
        scheduledRetryIndex = -1;
        activeToken = ++nextToken;
        interactionDuringCheck = false;
        return new Attempt(shareId, confirmedGateway, pageId, activeToken, text);
    }

    /** Handles a session check result, ignoring late callbacks for superseded work. */
    CheckOutcome onCheckResult(Attempt check, boolean signedIn, String currentGateway, long currentPage) {
        if (phase != Phase.CHECKING || !matchesActive(check, currentGateway, currentPage)) return CheckOutcome.IGNORED;
        if (signedIn) {
            phase = Phase.SETTLING;
            activeToken = ++nextToken;
            scheduledRetryIndex = -1;
            interactionDuringCheck = false;
            return CheckOutcome.settle(new Attempt(shareId, confirmedGateway, currentPage, activeToken, text));
        }
        phase = Phase.WAITING_SIGN_IN;
        boolean notify = !signInNoticed;
        signInNoticed = true;
        if (interactionDuringCheck) {
            retryIndex = 0;
            interactionDuringCheck = false;
        }
        if (retryIndex < SIGN_IN_RETRY_MS.length) {
            scheduledRetryIndex = retryIndex;
            activeToken = ++nextToken;
            Attempt next = new Attempt(shareId, confirmedGateway, currentPage, activeToken, text);
            return CheckOutcome.waitSignIn(notify, new Retry(next, SIGN_IN_RETRY_MS[retryIndex]));
        }
        scheduledRetryIndex = -1;
        activeToken = 0;
        return CheckOutcome.waitSignIn(notify, null);
    }

    /**
     * Wakes bounded sign-in checks after user interaction (tap, focus return, keyboard dismiss)
     * without polling while idle or disturbing active settles/posts.
     */
    Retry onInteraction(String currentGateway, long currentPage) {
        if (phase != Phase.WAITING_SIGN_IN && phase != Phase.CHECKING) return null;
        if (gateway == null || !gateway.equals(currentGateway) || confirmedGateway == null || !confirmedGateway.equals(currentGateway)) return null;
        if (currentPage == 0 || page != currentPage || activePage != currentPage) return null;
        if (phase == Phase.CHECKING) {
            interactionDuringCheck = true;
            return null;
        }
        if (scheduledRetryIndex == 0 && activeToken != 0) return null;
        retryIndex = 0;
        scheduledRetryIndex = 0;
        activeToken = ++nextToken;
        return new Retry(new Attempt(shareId, confirmedGateway, currentPage, activeToken, text), SIGN_IN_RETRY_MS[0]);
    }

    /** Transitions a valid settling handoff into POSTING once, preventing duplicate posting. */
    boolean beginPost(Attempt handoff, String currentGateway, long currentPage) {
        if (phase != Phase.SETTLING || !matchesActive(handoff, currentGateway, currentPage)) return false;
        phase = Phase.POSTING;
        return true;
    }

    /** Completes an in-flight post once, ignoring late or superseded replies and timeouts. */
    boolean finishPost(Attempt handoff, String currentGateway, long currentPage) {
        if (phase != Phase.POSTING || !matchesActive(handoff, currentGateway, currentPage)) return false;
        clearShare();
        return true;
    }

    private boolean matchesActive(Attempt attempt, String currentGateway, long currentPage) {
        return attempt != null
            && shareId != 0 && shareId == attempt.shareId
            && gateway != null && gateway.equals(currentGateway) && gateway.equals(attempt.gateway)
            && confirmedGateway != null && confirmedGateway.equals(attempt.gateway)
            && page != 0 && page == currentPage && activePage == currentPage && page == attempt.page
            && activeToken != 0 && activeToken == attempt.token;
    }

    private void clearShare() {
        phase = Phase.EMPTY;
        shareId = 0;
        text = null;
        confirmedGateway = null;
        clearDelivery();
        signInNoticed = false;
    }

    private void clearDelivery() {
        activePage = 0;
        activeToken = 0;
        retryIndex = 0;
        scheduledRetryIndex = -1;
        interactionDuringCheck = false;
    }
}
