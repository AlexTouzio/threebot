package dev.threebot.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.graphics.Rect;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.provider.MediaStore;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.net.http.SslError;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Threebot for Android: the gateway's own web app in a WebView, with native parts only where the page
 * can't do the job — choosing the gateway, the Bot directory, back, failures, files, the microphone,
 * links that leave the app and text shared from other apps.
 *
 * The page gets no JavaScript interface. The app reads the page's address and (after a load, a tap,
 * Back, resume or a light/dark change, never on an idle timer) its theme colour, loads
 * gateway URLs into it, and (only after the person shares text and confirms) posts one WebMessage to
 * the gateway's exact origin.
 */
public final class MainActivity extends Activity {
    private static final String PREFS = "threebot", KEY_GATEWAY = "gateway", STATE_URL = "url";
    private static final int REQUEST_FILES = 1, REQUEST_CAMERA = 2, REQUEST_MIC = 3;
    private static final long SHARE_TIMEOUT_MS = 10_000, SHARE_SETTLE_MS = 800;
    /** After something that may change the page's theme colour, read it a few times while the page settles. */
    private static final long[] THEME_READS_MS = {250, 1_000, 3_000};
    private static final String THEME_SCRIPT =
        "(function(){var m=document.querySelector('meta[name=\"theme-color\"]');return m?m.getAttribute('content'):null})()";

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newFixedThreadPool(3);
    private final List<WebView> popups = new ArrayList<>();
    /** Downloads started this run, so Forget can stop the ones still fetching with the old session. */
    private final List<Long> downloads = new ArrayList<>();

    private FrameLayout root, stage;
    private WebView web;
    private ProgressBar progress;
    private View handle, setup, failure;
    private BotSheet sheet;
    private Gateway gateway;
    private GatewayHttp http;
    private String userAgent;

    private boolean destroyed, resumed, imeVisible, pageLoading, signingIn, lastGesture, offlineFailure;
    private Integer pageColor;
    private ValueCallback<Uri[]> fileCallback;
    private Uri captureUri;
    private File captureFile;
    private PermissionRequest micRequest;
    /** A threebot:// link that arrived before a gateway was chosen. */
    private String pendingLink;
    /** Per-share consent and delivery state, kept in memory only and bound to gateway and page. */
    private final ShareState share = new ShareState();
    private AlertDialog shareDialog;
    private ShareState.Prompt shareDialogPrompt;
    private Runnable shareTimer, shareTimeout;
    private WebMessagePort sharePort;
    private long pageId;
    private OnBackInvokedCallback backCallback;
    private boolean backRegistered;
    private ConnectivityManager.NetworkCallback networkCallback;
    private int nightMode, lastError;

    private final Runnable themeRead = () -> { if (resumed) readTheme(); };

    // ---- Lifecycle -------------------------------------------------------------------------------

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        userAgent = WebSettings.getDefaultUserAgent(this) + " ThreebotAndroid/" + BuildConfig.VERSION_NAME;
        root = new FrameLayout(this);
        root.setBackgroundColor(Ui.color(this, R.color.background));
        stage = new FrameLayout(this);
        root.addView(stage, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        edgeToEdge();
        sheet = new BotSheet(this);
        nightMode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        if (Build.VERSION.SDK_INT >= 33) backCallback = this::goBack;
        watchNetwork();
        io.execute(() -> CaptureProvider.prune(this));

        gateway = Gateway.parse(prefs().getString(KEY_GATEWAY, null), BuildConfig.DEBUG);
        if (gateway != null) {
            http = new GatewayHttp(gateway, userAgent);
            share.setGateway(gateway.origin);
        }
        String restore = saved == null ? null : saved.getString(STATE_URL);
        if (saved == null) restore = handleIntent(getIntent());
        if (gateway == null) showSetup(false); else startWeb(restore);
        confirmShare();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String target = handleIntent(intent);
        if (gateway == null) return;
        if (target != null) {
            hideSetup();
            load(target);
        }
        confirmShare();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (web != null) web.onResume();
        watchTheme();
        deliverShare();
    }

    @Override protected void onPause() {
        resumed = false;
        main.removeCallbacks(themeRead);
        cancelShareTimer();
        share.pauseDelivery();
        if (web != null) web.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (web != null && gateway != null && gateway.owns(web.getUrl())) out.putString(STATE_URL, web.getUrl());
    }

    @Override protected void onDestroy() {
        destroyed = true;
        main.removeCallbacksAndMessages(null);
        cancelShareWork();
        dismissShareDialog();
        share.forget();
        finishFiles(null);
        if (micRequest != null) { micRequest.deny(); micRequest = null; }
        if (networkCallback != null) {
            try { getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback); } catch (RuntimeException ignored) { }
        }
        sheet.dismiss();
        for (WebView popup : new ArrayList<>(popups)) closePopup(popup);
        destroyWeb();
        io.shutdownNow();
        super.onDestroy();
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        int night = config.uiMode & Configuration.UI_MODE_NIGHT_MASK;
        if (night != nightMode) {
            // Light or dark changed without a restart (the page keeps its state): rebuild the native screens in the new colours.
            nightMode = night;
            sheet.dismiss();
            sheet = new BotSheet(this);
            if (setup != null) showSetup(gateway != null && web != null);
            if (failure != null && web != null) showFailure(web.getUrl(), lastError);
            // The page follows prefers-color-scheme and sets its theme colour a moment later.
            watchTheme();
        }
        applyBars();
    }

    /** A tap or key on the page may change its theme (Settings, a Bot's colour) or finish an in-page sign-in. */
    @Override public void onUserInteraction() {
        super.onUserInteraction();
        watchTheme();
        shareInteraction();
    }

    /** Back from a page dialog, autofill, the Bot directory or another app. */
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            watchTheme();
            shareInteraction();
        }
    }

    /** Reads an app link or shared text. Returns a gateway URL to open, or null. */
    private String handleIntent(Intent intent) {
        // Reopened from Recents after the process ended: the old link or share was already handled.
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return null;
        if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            String link = intent.getDataString();
            if (gateway == null) { pendingLink = link; return null; }
            return gateway.appLink(link);
        }
        if (Intent.ACTION_SEND.equals(intent.getAction()) && "text/plain".equals(intent.getType())) {
            String text = Page.sharedText(intent.getCharSequenceExtra(Intent.EXTRA_TEXT));
            if (text == null) toast(R.string.share_empty);
            else receiveShare(text);
        }
        return null;
    }

    // ---- Window: edge to edge, insets, keyboard, bar colours ----------------------------------------

    @SuppressWarnings("deprecation")
    private void edgeToEdge() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            if (Build.VERSION.SDK_INT < 35) {
                getWindow().setStatusBarColor(0);
                getWindow().setNavigationBarColor(0);
            }
            getWindow().setNavigationBarContrastEnforced(false);
            // The page and the native screens sit inside the system bars, the display cutout and the keyboard.
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                setIme(insets.isVisible(WindowInsets.Type.ime()));
                return WindowInsets.CONSUMED;
            });
        } else {
            // Older Android fits the window to the bars itself and resizes it for the keyboard (adjustResize).
            root.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
                Rect visible = new Rect();
                root.getWindowVisibleDisplayFrame(visible);
                setIme(root.getRootView().getHeight() - visible.bottom > Ui.dp(this, 120));
            });
        }
        applyBars();
    }

    private void setIme(boolean visible) {
        if (imeVisible == visible) return;
        imeVisible = visible;
        updateHandle();
        if (!visible) shareInteraction();
    }

    /** Paints behind the bars with the page's theme colour (or the app's), and picks light or dark bar icons. */
    @SuppressWarnings("deprecation")
    private void applyBars() {
        int color = pageColor != null && web != null && setup == null && failure == null ? 0xff000000 | pageColor : Ui.color(this, R.color.background);
        root.setBackgroundColor(color);
        if (web != null) web.setBackgroundColor(color);
        boolean lightIcons = Page.isDark(color & 0xffffff);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(lightIcons ? 0 : light, light);
            }
        } else {
            getWindow().setStatusBarColor(color);
            getWindow().setNavigationBarColor(color);
            int flags = getWindow().getDecorView().getSystemUiVisibility()
                & ~(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
            if (!lightIcons) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            getWindow().getDecorView().setSystemUiVisibility(flags);
        }
    }

    private void watchTheme() {
        main.removeCallbacks(themeRead);
        if (!resumed || web == null) return;
        for (long delay : THEME_READS_MS) main.postDelayed(themeRead, delay);
    }

    private void readTheme() {
        if (web == null || gateway == null || !gateway.owns(web.getUrl())) return;
        WebView asked = web;
        asked.evaluateJavascript(THEME_SCRIPT, value -> {
            if (asked != web) return;
            Integer color = null;
            try {
                Object parsed = Json.parse(value);
                if (parsed instanceof String) color = Page.themeColor((String) parsed);
            } catch (IllegalArgumentException ignored) { }
            if (color != null && !color.equals(pageColor)) {
                pageColor = color;
                applyBars();
            }
        });
    }

    // ---- Setup: choose, check and save the gateway ---------------------------------------------------

    private SharedPreferences prefs() { return getSharedPreferences(PREFS, MODE_PRIVATE); }

    private void showSetup(boolean cancellable) {
        hideSetup();
        hideFailure();
        sheet.dismiss();
        dismissShareDialog();
        cancelShareTimer();
        share.pauseDelivery();
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Ui.color(this, R.color.background));
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER_HORIZONTAL | Gravity.CENTER_VERTICAL);
        Ui.pad(column, this, 28, 32);
        scroll.addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ImageView icon = new ImageView(this);
        icon.setImageResource(R.drawable.threebot);
        icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        icon.setClipToOutline(true);
        icon.setBackground(Ui.round(0, Ui.dp(this, 20)));
        column.addView(icon, new LinearLayout.LayoutParams(Ui.dp(this, 84), Ui.dp(this, 84)));

        TextView title = Ui.text(this, getString(R.string.setup_title), 24, R.color.text, true);
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, Ui.dp(this, 20), 0, Ui.dp(this, 6));
        column.addView(title);
        TextView message = Ui.text(this, getString(R.string.setup_message), 15, R.color.text_secondary, false);
        message.setGravity(Gravity.CENTER);
        column.addView(message, wide(0, 20));

        EditText address = new EditText(this);
        address.setHint(R.string.setup_hint);
        address.setSingleLine(true);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        address.setTextColor(Ui.color(this, R.color.text));
        address.setHintTextColor(Ui.color(this, R.color.text_secondary));
        address.setBackground(Ui.round(Ui.color(this, R.color.field), Ui.dp(this, 14)));
        address.setMinHeight(Ui.dp(this, 52));
        Ui.pad(address, this, 16, 10);
        String previous = gateway != null ? gateway.display() : prefs().getString(KEY_GATEWAY, "");
        if (previous != null) address.setText(previous.replaceFirst("^https://", "").replaceFirst("/$", ""));
        column.addView(address, wide(0, 8));

        TextView error = Ui.text(this, "", 14, R.color.error, false);
        error.setVisibility(View.GONE);
        error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        column.addView(error, wide(0, 8));

        Button connect = Ui.button(this, R.string.setup_connect, true);
        column.addView(connect, wide(8, 4));
        Button anyway = Ui.button(this, R.string.setup_anyway, false);
        anyway.setVisibility(View.GONE);
        column.addView(anyway, wide(0, 0));
        if (cancellable) {
            Button cancel = Ui.button(this, android.R.string.cancel, false);
            cancel.setOnClickListener(v -> cancelSetup());
            column.addView(cancel, wide(0, 0));
        }

        Runnable check = () -> {
            Gateway chosen = Gateway.parse(address.getText().toString(), BuildConfig.DEBUG);
            anyway.setVisibility(View.GONE);
            if (chosen == null) { showError(error, getString(R.string.error_invalid)); return; }
            error.setVisibility(View.GONE);
            connect.setEnabled(false);
            connect.setText(R.string.setup_checking);
            GatewayHttp probe = new GatewayHttp(chosen, userAgent);
            io.execute(() -> {
                GatewayHttp.Probe result = null;
                try { result = probe.probe(); } catch (GatewayHttp.Failure unreachable) { /* reported below */ }
                GatewayHttp.Probe answer = result;
                foreground(() -> {
                    if (setup != scroll) return;
                    connect.setEnabled(true);
                    connect.setText(R.string.setup_connect);
                    if (answer == null) {
                        showError(error, getString(R.string.error_unreachable, chosen.display()));
                        anyway.setVisibility(View.VISIBLE);
                        anyway.setOnClickListener(v -> useGateway(chosen));
                    } else if (answer == GatewayHttp.Probe.NOT_THREEBOT) {
                        showError(error, getString(R.string.error_not_threebot));
                    } else {
                        useGateway(chosen);
                    }
                });
            });
        };
        connect.setOnClickListener(v -> check.run());
        address.setOnEditorActionListener((v, action, event) -> {
            boolean enter = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN;
            if (action == EditorInfo.IME_ACTION_GO || enter) { if (connect.isEnabled()) check.run(); return true; }
            return false;
        });

        setup = scroll;
        stage.addView(scroll, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (!cancellable) address.requestFocus();
        applyBars();
        updateHandle();
        updateBack();
    }

    private LinearLayout.LayoutParams wide(int topDp, int bottomDp) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = Ui.dp(this, topDp);
        params.bottomMargin = Ui.dp(this, bottomDp);
        return params;
    }

    private static void showError(TextView view, String message) {
        view.setText(message);
        view.setVisibility(View.VISIBLE);
    }

    private void hideSetup() {
        if (setup == null) return;
        stage.removeView(setup);
        setup = null;
        if (getCurrentFocus() != null) getSystemService(android.view.inputmethod.InputMethodManager.class)
            .hideSoftInputFromWindow(root.getWindowToken(), 0);
        applyBars();
        updateHandle();
        updateBack();
    }

    private void cancelSetup() {
        hideSetup();
        confirmShare();
        deliverShare();
    }

    private void useGateway(Gateway chosen) {
        prefs().edit().putString(KEY_GATEWAY, chosen.origin).apply();
        boolean same = gateway != null && gateway.origin.equals(chosen.origin) && web != null;
        String target = pendingLink != null ? chosen.appLink(pendingLink) : null;
        pendingLink = null;
        if (!same) {
            destroyWeb();
            sheet.reset();
            // Text confirmed for the old gateway is asked about again for the new one.
            cancelShareWork();
            dismissShareDialog();
            gateway = chosen;
            http = new GatewayHttp(chosen, userAgent);
            share.setGateway(chosen.origin);
        }
        hideSetup();
        if (same) {
            if (target != null) load(target);
            else deliverShare();
        } else {
            startWeb(target);
        }
        confirmShare();
    }

    private void forgetGateway() {
        if (gateway == null) return;
        new AlertDialog.Builder(this)
            .setTitle(getString(R.string.forget_title, gateway.display()))
            .setMessage(R.string.forget_message)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.forget_confirm, (d, w) -> {
                prefs().edit().remove(KEY_GATEWAY).apply();
                // One gateway at a time: its session and stored data go with it.
                CookieManager.getInstance().removeAllCookies(null);
                CookieManager.getInstance().flush();
                WebStorage.getInstance().deleteAllData();
                if (web != null) web.clearCache(true);
                destroyWeb();
                sheet.reset();
                stopDownloads();
                gateway = null;
                http = null;
                cancelShareWork();
                dismissShareDialog();
                share.forget();
                showSetup(false);
            })
            .show();
    }

    // ---- The page ------------------------------------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled")
    private void startWeb(String url) {
        destroyWeb();
        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        // Voice replies play without a second tap.
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(true);
        // Popups (Connect Apps) need a tap, as in a browser.
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setUserAgentString(userAgent);
        CookieManager.getInstance().setAcceptCookie(true);
        web.setWebViewClient(new PageClient());
        web.setWebChromeClient(new PageChrome());
        web.setDownloadListener(this::download);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        stage.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setProgressTintList(android.content.res.ColorStateList.valueOf(Ui.color(this, R.color.accent)));
        progress.setVisibility(View.GONE);
        stage.addView(progress, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Ui.dp(this, 3), Gravity.TOP));

        handle = buildHandle();
        stage.addView(handle, new FrameLayout.LayoutParams(Ui.dp(this, 28), Ui.dp(this, 88), Gravity.END | Gravity.CENTER_VERTICAL));

        pageColor = null;
        pageLoading = true;
        signingIn = false;
        advancePage();
        applyBars();
        web.loadUrl(url != null && gateway.owns(url) ? url : gateway.origin + "/");
        updateHandle();
        updateBack();
    }

    private void destroyWeb() {
        hideFailure();
        pageLoading = false;
        advancePage();
        if (progress != null) { stage.removeView(progress); progress = null; }
        if (handle != null) { stage.removeView(handle); handle = null; }
        if (web == null) return;
        WebView old = web;
        web = null;
        stage.removeView(old);
        old.stopLoading();
        old.setWebChromeClient(null);
        old.setWebViewClient(new WebViewClient());
        old.destroy();
        pageColor = null;
        updateBack();
    }

    /** A slim tab on the right edge, away from the page's own left-edge back swipe, that opens the Bot directory. */
    private View buildHandle() {
        FrameLayout target = new FrameLayout(this);
        target.setContentDescription(getString(R.string.bots_handle));
        target.setFocusable(true);
        target.setClickable(true);
        View pill = new View(this);
        pill.setBackground(Ui.round(0x80888890, Ui.dp(this, 3)));
        FrameLayout.LayoutParams pillSize = new FrameLayout.LayoutParams(Ui.dp(this, 5), Ui.dp(this, 44), Gravity.END | Gravity.CENTER_VERTICAL);
        pillSize.setMarginEnd(Ui.dp(this, 4));
        target.addView(pill, pillSize);
        target.setOnClickListener(v -> openSheet());
        return target;
    }

    private void updateHandle() {
        if (handle == null) return;
        boolean show = web != null && setup == null && failure == null && !imeVisible && gateway != null && gateway.owns(web.getUrl());
        handle.setVisibility(show ? View.VISIBLE : View.GONE);
    }

    private void openSheet() {
        if (gateway != null && !isFinishing()) sheet.show();
    }

    void load(String url) {
        if (gateway == null || !gateway.owns(url)) return;
        hideFailure();
        if (web == null) startWeb(url); else web.loadUrl(url);
    }

    private void retry() {
        hideFailure();
        if (web == null) { startWeb(null); return; }
        String url = web.getUrl();
        web.loadUrl(gateway.owns(url) ? url : gateway.origin + "/");
    }

    private void openInBrowser() {
        if (gateway == null) return;
        String url = web != null && gateway.owns(web.getUrl()) ? web.getUrl() : gateway.origin + "/";
        openExternal(url);
    }

    private boolean goBackNow() {
        if (setup != null && gateway != null && web != null) { cancelSetup(); return true; }
        if (failure != null && web != null && web.canGoBack()) { hideFailure(); web.goBack(); return true; }
        if (web != null && setup == null && web.canGoBack()) { web.goBack(); return true; }
        return false;
    }

    private void goBack() { goBackNow(); updateBack(); }

    /** Android 12 and older only: from Android 13 the OnBackInvokedCallback above handles Back (enableOnBackInvokedCallback). */
    @SuppressLint("GestureBackNavigation")
    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        if (!goBackNow()) super.onBackPressed();
    }

    /** Android 13+: claim Back only while the page or setup can use it, so the system's own back animation works otherwise. */
    private void updateBack() {
        if (Build.VERSION.SDK_INT < 33 || backCallback == null) return;
        boolean want = (setup != null && gateway != null && web != null) || (web != null && setup == null && web.canGoBack());
        if (want == backRegistered) return;
        if (want) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        else getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        backRegistered = want;
    }

    // ---- Failures and connectivity -------------------------------------------------------------------

    private void watchNetwork() {
        ConnectivityManager connectivity = getSystemService(ConnectivityManager.class);
        if (connectivity == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) {
                foreground(() -> { if (failure != null && offlineFailure) retry(); });
            }
        };
        try { connectivity.registerDefaultNetworkCallback(networkCallback); } catch (RuntimeException unavailable) { networkCallback = null; }
    }

    private boolean offline() {
        ConnectivityManager connectivity = getSystemService(ConnectivityManager.class);
        if (connectivity == null) return false;
        Network network = connectivity.getActiveNetwork();
        NetworkCapabilities caps = network == null ? null : connectivity.getNetworkCapabilities(network);
        return caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private void showFailure(String failedUrl, int errorCode) {
        if (web == null || setup != null) return;
        hideFailure();
        advancePage();
        lastError = errorCode;
        String host = Uri.parse(failedUrl == null ? gateway.origin : failedUrl).getHost();
        if (host == null) host = gateway.display();
        offlineFailure = offline();
        String title, message;
        if (offlineFailure) {
            title = getString(R.string.failure_offline_title);
            message = getString(R.string.failure_offline);
        } else {
            title = getString(R.string.failure_title);
            switch (errorCode) {
                case WebViewClient.ERROR_HOST_LOOKUP: case WebViewClient.ERROR_CONNECT: case WebViewClient.ERROR_TIMEOUT:
                case WebViewClient.ERROR_IO: case WebViewClient.ERROR_PROXY_AUTHENTICATION:
                    message = getString(R.string.failure_unreachable, host); break;
                case WebViewClient.ERROR_FAILED_SSL_HANDSHAKE:
                    message = getString(R.string.failure_ssl, host); break;
                default:
                    message = getString(R.string.failure_other, host);
            }
        }
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        column.setBackgroundColor(Ui.color(this, R.color.background));
        column.setClickable(true);
        Ui.pad(column, this, 32, 32);
        TextView heading = Ui.text(this, title, 22, R.color.text, true);
        heading.setGravity(Gravity.CENTER);
        heading.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        column.addView(heading, wide(0, 8));
        TextView body = Ui.text(this, message, 15, R.color.text_secondary, false);
        body.setGravity(Gravity.CENTER);
        column.addView(body, wide(0, 24));
        Button again = Ui.button(this, R.string.retry, true);
        again.setOnClickListener(v -> retry());
        column.addView(again, wide(0, 4));
        Button change = Ui.button(this, R.string.change_server, false);
        change.setOnClickListener(v -> showSetup(true));
        column.addView(change, wide(0, 0));
        Button browser = Ui.button(this, R.string.open_browser, false);
        browser.setOnClickListener(v -> openInBrowser());
        column.addView(browser, wide(0, 0));
        failure = column;
        stage.addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (progress != null) progress.setVisibility(View.GONE);
        applyBars();
        updateHandle();
    }

    private void hideFailure() {
        if (failure == null) return;
        stage.removeView(failure);
        failure = null;
        offlineFailure = false;
        applyBars();
        updateHandle();
    }

    // ---- Links that leave the app, new windows, downloads -------------------------------------------

    private void openExternal(String url) {
        String action = Policy.externalAction(Policy.scheme(url));
        if (action == null) return;
        Intent intent = new Intent(action, Uri.parse(url));
        if (Intent.ACTION_VIEW.equals(action)) intent.addCategory(Intent.CATEGORY_BROWSABLE);
        try { startActivity(intent); } catch (ActivityNotFoundException | SecurityException none) { toast(R.string.no_app); }
    }

    private void route(Policy.Decision decision, String url) {
        switch (decision) {
            case ALLOW: case LOAD_IN_MAIN: load(url); break;
            case EXTERNAL: openExternal(url); break;
            default:
                if ("blob".equals(Policy.scheme(url)) || "data".equals(Policy.scheme(url))) toast(R.string.download_unsupported);
        }
    }

    private void closePopup(WebView popup) {
        if (!popups.remove(popup)) return;
        popup.stopLoading();
        popup.setWebViewClient(new WebViewClient());
        popup.destroy();
    }

    private void download(String url, String agent, String disposition, String mime, long length) {
        String scheme = Policy.scheme(url);
        boolean fetchable = scheme.equals("https") || scheme.equals("http");
        if (!fetchable) { toast(R.string.download_unsupported); return; }
        if (gateway == null || !gateway.owns(url)) { openExternal(url); return; }
        String name = URLUtil.guessFileName(url, disposition, mime);
        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) request.addRequestHeader("Cookie", cookie);
            request.addRequestHeader("User-Agent", agent != null ? agent : userAgent);
            if (mime != null) request.setMimeType(mime);
            request.setTitle(name);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            if (Build.VERSION.SDK_INT >= 29) request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            else request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name);
            downloads.add(getSystemService(DownloadManager.class).enqueue(request));
            Toast.makeText(this, getString(R.string.download_started, name), Toast.LENGTH_SHORT).show();
        } catch (RuntimeException failed) {
            toast(R.string.download_failed);
        }
    }

    /** Stops this run's gateway downloads that haven't finished; finished files stay in Downloads. */
    private void stopDownloads() {
        if (downloads.isEmpty()) return;
        long[] ids = new long[downloads.size()];
        for (int i = 0; i < ids.length; i++) ids[i] = downloads.get(i);
        downloads.clear();
        DownloadManager manager = getSystemService(DownloadManager.class);
        background(() -> {
            DownloadManager.Query unfinished = new DownloadManager.Query().setFilterById(ids)
                .setFilterByStatus(DownloadManager.STATUS_PENDING | DownloadManager.STATUS_RUNNING | DownloadManager.STATUS_PAUSED);
            try (Cursor cursor = manager.query(unfinished)) {
                int column = cursor == null ? -1 : cursor.getColumnIndex(DownloadManager.COLUMN_ID);
                while (column >= 0 && cursor.moveToNext()) manager.remove(cursor.getLong(column));
            } catch (RuntimeException ignored) { /* the download service is unavailable */ }
        });
    }

    // ---- Files and camera ----------------------------------------------------------------------------

    private boolean chooseFiles(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        // A picker left open (or never answered) would block the next one: always answer the old callback.
        finishFiles(null);
        fileCallback = callback;
        List<String> types = Page.mimeTypes(params.getAcceptTypes(), ext -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext));
        if (params.isCaptureEnabled() && Page.imagesOnly(types) && startCamera()) return true;
        Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE);
        if (types.size() == 1) pick.setType(types.get(0));
        else {
            pick.setType("*/*");
            if (!types.isEmpty()) pick.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
        }
        if (params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        try {
            startActivityForResult(pick, REQUEST_FILES);
        } catch (ActivityNotFoundException none) {
            finishFiles(null);
            toast(R.string.picker_failed);
        }
        return true;
    }

    private boolean startCamera() {
        File directory = CaptureProvider.directory(this);
        if (!directory.isDirectory() && !directory.mkdirs()) return false;
        String name = "photo-" + System.currentTimeMillis() + ".jpg";
        captureFile = new File(directory, name);
        captureUri = CaptureProvider.uri(this, name);
        Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        camera.putExtra(MediaStore.EXTRA_OUTPUT, captureUri);
        camera.setClipData(ClipData.newRawUri("", captureUri));
        camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(camera, REQUEST_CAMERA);
            return true;
        } catch (ActivityNotFoundException | SecurityException none) {
            captureUri = null;
            captureFile = null;
            return false;
        }
    }

    private void finishFiles(Uri[] files) {
        if (fileCallback == null) return;
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        callback.onReceiveValue(files);
    }

    @SuppressWarnings("deprecation")
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == REQUEST_FILES) {
            List<Uri> picked = new ArrayList<>();
            if (result == RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) if (clip.getItemAt(i).getUri() != null) picked.add(clip.getItemAt(i).getUri());
                if (picked.isEmpty() && data.getData() != null) picked.add(data.getData());
            }
            finishFiles(picked.isEmpty() ? null : picked.toArray(new Uri[0]));
        } else if (request == REQUEST_CAMERA) {
            boolean taken = result == RESULT_OK && captureFile != null && captureFile.length() > 0;
            if (!taken && captureFile != null && captureFile.exists() && !captureFile.delete()) captureFile.deleteOnExit();
            finishFiles(taken ? new Uri[]{captureUri} : null);
            captureUri = null;
            captureFile = null;
        }
    }

    // ---- Microphone ----------------------------------------------------------------------------------

    private void askMicrophone(PermissionRequest request) {
        String[] resources = request.getResources();
        boolean audioOnly = resources.length > 0;
        for (String resource : resources) audioOnly &= PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource);
        // Only the gateway's own page may use the microphone; frames from other sites and the camera are refused.
        if (gateway == null || !audioOnly || !gateway.owns(request.getOrigin().toString())) { request.deny(); return; }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) { request.grant(resources); return; }
        if (micRequest != null) micRequest.deny();
        micRequest = request;
        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQUEST_MIC);
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request != REQUEST_MIC || micRequest == null) return;
        PermissionRequest pending = micRequest;
        micRequest = null;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) pending.grant(pending.getResources());
        else {
            pending.deny();
            if (!shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)) toast(R.string.mic_denied);
        }
    }

    // ---- Text shared from other apps -----------------------------------------------------------------

    private void receiveShare(String text) {
        cancelShareWork();
        dismissShareDialog();
        share.receive(text);
    }

    private void advancePage() {
        pageId++;
        cancelShareTimer();
        if (share.isPosting()) cancelSharePost();
        share.setPage(pageId);
    }

    private boolean pageReady() {
        return resumed && !destroyed && web != null && gateway != null && http != null
            && setup == null && failure == null && !pageLoading
            && gateway.owns(web.getUrl());
    }

    private void confirmShare() {
        ShareState.Prompt prompt = share.pendingPrompt();
        if (prompt == null || gateway == null || setup != null || isFinishing() || destroyed) return;
        if (shareDialog != null && shareDialog.isShowing()) {
            if (prompt.sameQuestion(shareDialogPrompt)) return;
            // Newer text (or another gateway) replaces the question on screen.
            dismissShareDialog();
        }
        Runnable decline = () -> share.decline(prompt.shareId);
        shareDialogPrompt = prompt;
        AlertDialog dialog = new AlertDialog.Builder(this)
            .setTitle(R.string.share_title)
            .setMessage(getString(R.string.share_message, gateway.display()) + "\n\n" + prompt.preview)
            .setNegativeButton(android.R.string.cancel, (d, w) -> decline.run())
            .setOnCancelListener(d -> decline.run())
            .setPositiveButton(R.string.share_send, (d, w) -> {
                if (share.confirm(prompt.shareId, prompt.gateway)) deliverShare();
            })
            .create();
        dialog.setOnDismissListener(d -> {
            if (shareDialog == d) {
                shareDialog = null;
                shareDialogPrompt = null;
            }
        });
        shareDialog = dialog;
        dialog.show();
    }

    private void dismissShareDialog() {
        AlertDialog open = shareDialog;
        shareDialog = null;
        shareDialogPrompt = null;
        if (open != null && open.isShowing()) open.dismiss();
    }

    private void cancelShareTimer() {
        if (shareTimer == null) return;
        main.removeCallbacks(shareTimer);
        shareTimer = null;
    }

    private void cancelSharePost() {
        if (shareTimeout != null) {
            main.removeCallbacks(shareTimeout);
            shareTimeout = null;
        }
        if (sharePort != null) {
            try { sharePort.close(); } catch (RuntimeException ignored) { }
            sharePort = null;
        }
    }

    private void cancelShareWork() {
        cancelShareTimer();
        cancelSharePost();
    }

    /** Waits for a loaded gateway page whose session is signed in, then hands the text over. */
    private void deliverShare() {
        if (!pageReady()) return;
        ShareState.Attempt check = share.beginCheck(gateway.origin, pageId);
        if (check != null) runShareCheck(check);
    }

    private void shareInteraction() {
        if (!pageReady()) return;
        ShareState.Retry retry = share.onInteraction(gateway.origin, pageId);
        if (retry != null) scheduleShareRetry(retry);
    }

    private void runShareCheck(ShareState.Attempt check) {
        cancelShareTimer();
        GatewayHttp client = http;
        if (client == null) {
            share.pauseIfActive(check);
            return;
        }
        String cookie = cookie("/api/session");
        background(() -> {
            boolean signedIn;
            try { signedIn = client.signedIn(cookie); } catch (GatewayHttp.Failure failed) { signedIn = false; }
            boolean ready = signedIn;
            foreground(() -> {
                if (!pageReady()) {
                    share.pauseIfActive(check);
                    return;
                }
                ShareState.CheckOutcome outcome = share.onCheckResult(check, ready, gateway.origin, pageId);
                if (outcome.kind == ShareState.CheckOutcome.Kind.IGNORED) return;
                if (outcome.kind == ShareState.CheckOutcome.Kind.SETTLE) {
                    scheduleSharePost(outcome.handoff);
                } else {
                    if (outcome.showSignInNotice) toast(R.string.share_sign_in);
                    if (outcome.retry != null) scheduleShareRetry(outcome.retry);
                }
            });
        });
    }

    private void scheduleShareTimer(Runnable action, long delayMs) {
        cancelShareTimer();
        Runnable task = () -> { shareTimer = null; action.run(); };
        shareTimer = task;
        main.postDelayed(task, delayMs);
    }

    private void scheduleShareRetry(ShareState.Retry retry) {
        scheduleShareTimer(() -> {
            if (!pageReady()) { share.pauseIfActive(retry.attempt); return; }
            ShareState.Attempt check = share.beginRetry(retry.attempt, gateway.origin, pageId);
            if (check != null) runShareCheck(check);
        }, retry.delayMs);
    }

    private void scheduleSharePost(ShareState.Attempt handoff) {
        scheduleShareTimer(() -> postShare(handoff), SHARE_SETTLE_MS);
    }

    private void postShare(ShareState.Attempt handoff) {
        if (!pageReady()) { share.pauseIfActive(handoff); return; }
        if (!share.beginPost(handoff, gateway.origin, pageId)) return;
        cancelSharePost();
        WebMessagePort[] ports = web.createWebMessageChannel();
        WebMessagePort ours = ports[0];
        Runnable timeout = () -> {
            if (finishSharePost(handoff)) shareFailed(handoff.text, R.string.share_no_answer);
        };
        ours.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort port, WebMessage message) {
                if (!finishSharePost(handoff)) return;
                if (message != null && "ok".equals(message.getData())) toast(R.string.share_done);
                else shareFailed(handoff.text, R.string.share_failed);
            }
        }, main);
        sharePort = ours;
        shareTimeout = timeout;
        // Delivered only if the page is on the gateway's exact origin.
        web.postWebMessage(new WebMessage(Page.shareMessage(handoff.text), new WebMessagePort[]{ports[1]}), Uri.parse(handoff.gateway));
        main.postDelayed(timeout, SHARE_TIMEOUT_MS);
    }

    private boolean finishSharePost(ShareState.Attempt handoff) {
        String currentGateway = gateway == null ? null : gateway.origin;
        if (!share.finishPost(handoff, currentGateway, pageId)) return false;
        cancelSharePost();
        return true;
    }

    private void shareFailed(String text, int message) {
        if (destroyed || isFinishing()) return;
        new AlertDialog.Builder(this)
            .setMessage(message)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.copy_text, (d, w) -> {
                getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Threebot", text));
                if (Build.VERSION.SDK_INT < 33) toast(R.string.copied);
            })
            .show();
    }

    // ---- Used by the Bot directory -------------------------------------------------------------------

    Gateway gateway() { return gateway; }
    GatewayHttp http() { return http; }

    /** The Cookie header the page itself would send to a gateway path. Never logged. */
    String cookie(String path) {
        return gateway == null ? null : CookieManager.getInstance().getCookie(gateway.origin + path);
    }

    String currentBot() { return web == null || gateway == null ? null : gateway.bot(web.getUrl()); }

    void openBot(String slug) {
        if (gateway == null) return;
        hideSetup();
        load(gateway.chat(slug));
    }

    void shareLink(String slug, String name) {
        if (gateway == null) return;
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, gateway.chat(slug));
        if (name != null) send.putExtra(Intent.EXTRA_TITLE, name);
        try { startActivity(Intent.createChooser(send, getString(R.string.share_link))); } catch (ActivityNotFoundException none) { toast(R.string.no_app); }
    }

    void menu(int id) {
        if (id == R.string.reload) retry();
        else if (id == R.string.open_browser) openInBrowser();
        else if (id == R.string.change_server) showSetup(true);
        else if (id == R.string.forget_server) forgetGateway();
        else if (id == R.string.notifications) {
            new AlertDialog.Builder(this)
                .setTitle(R.string.notifications)
                .setMessage(R.string.notifications_note)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.open_browser, (d, w) -> openInBrowser())
                .show();
        }
    }

    void background(Runnable task) {
        try { io.execute(task); } catch (RuntimeException shutDown) { /* the activity is going away */ }
    }

    void foreground(Runnable task) {
        main.post(() -> { if (!destroyed) task.run(); });
    }

    private void toast(int message) {
        if (!destroyed) Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }

    // ---- WebView callbacks ---------------------------------------------------------------------------

    private final class PageClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (view != web) return true;
            String url = request.getUrl().toString();
            boolean mainFrame = request.isForMainFrame();
            // A server redirect keeps the tap that started it.
            if (mainFrame && !request.isRedirect()) lastGesture = request.hasGesture();
            boolean gesture = request.hasGesture() || (request.isRedirect() && lastGesture);
            if (mainFrame && Gateway.isSignIn(url)) signingIn = true;
            Policy.Decision decision = Policy.decide(gateway, url, mainFrame, false, gesture, signingIn);
            if (decision == Policy.Decision.ALLOW) return false;
            if (decision == Policy.Decision.EXTERNAL) openExternal(url);
            return true;
        }

        @Override public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (view != web) return;
            pageLoading = true;
            advancePage();
            if (gateway.owns(url)) signingIn = false;
            if (progress != null) progress.setVisibility(View.VISIBLE);
            updateHandle();
        }

        @Override public void onPageCommitVisible(WebView view, String url) {
            if (view == web && failure != null && !offlineFailure) hideFailure();
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (view != web) return;
            pageLoading = false;
            if (progress != null) progress.setVisibility(View.GONE);
            updateHandle();
            updateBack();
            watchTheme();
            deliverShare();
        }

        @Override public void doUpdateVisitedHistory(WebView view, String url, boolean reload) {
            if (view != web) return;
            updateHandle();
            updateBack();
            watchTheme();
            deliverShare();
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view != web || !request.isForMainFrame()) return;
            if (error.getErrorCode() == ERROR_UNSUPPORTED_SCHEME) return;
            pageLoading = false;
            showFailure(request.getUrl().toString(), error.getErrorCode());
        }

        @SuppressLint("WebViewClientOnReceivedSslError")
        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // Never proceed past a certificate error.
            handler.cancel();
            if (view == web && gateway != null && (gateway.owns(error.getUrl()) || error.getUrl().equals(view.getUrl()))) {
                showFailure(error.getUrl(), ERROR_FAILED_SSL_HANDSHAKE);
            }
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != web) { closePopup(view); return true; }
            // The page's process ended (memory pressure or a crash): start a fresh page where it was.
            String last = view.getUrl();
            web = null;
            stage.removeView(view);
            view.destroy();
            startWeb(last);
            return true;
        }
    }

    private final class PageChrome extends WebChromeClient {
        @Override public void onProgressChanged(WebView view, int value) {
            if (view == web && progress != null) progress.setProgress(value);
        }

        @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (view != web) return false;
            return chooseFiles(callback, params);
        }

        @Override public void onPermissionRequest(PermissionRequest request) {
            askMicrophone(request);
        }

        @Override public void onPermissionRequestCanceled(PermissionRequest request) {
            if (request == micRequest) micRequest = null;
        }

        @Override public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
            callback.invoke(origin, false, false);
        }

        /** A page opening a window: its first destination decides, as a navigation the person asked for. */
        @SuppressLint("SetJavaScriptEnabled")
        @Override public boolean onCreateWindow(WebView view, boolean dialog, boolean userGesture, Message result) {
            if (view != web || !userGesture || gateway == null) return false;
            WebView popup = new WebView(MainActivity.this);
            popup.setWebViewClient(new WebViewClient() {
                boolean decided;

                void decide(WebView child, String url) {
                    if (decided || url == null || url.isEmpty() || url.equals("about:blank")) return;
                    decided = true;
                    child.stopLoading();
                    route(Policy.decide(gateway, url, true, true, true, false), url);
                    main.post(() -> closePopup(child));
                }

                @Override public boolean shouldOverrideUrlLoading(WebView child, WebResourceRequest request) {
                    decide(child, request.getUrl().toString());
                    return true;
                }

                @Override public void onPageStarted(WebView child, String url, Bitmap favicon) { decide(child, url); }
            });
            popups.add(popup);
            ((WebView.WebViewTransport) result.obj).setWebView(popup);
            result.sendToTarget();
            main.postDelayed(() -> closePopup(popup), 60_000);
            return true;
        }

        @Override public void onCloseWindow(WebView window) { closePopup(window); }

        @Override public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            if (!dialogsAllowed(view, url)) { result.cancel(); return true; }
            new AlertDialog.Builder(MainActivity.this).setMessage(message)
                .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                .setOnCancelListener(d -> result.cancel())
                .show();
            return true;
        }

        // Memory's Forget asks with confirm().
        @Override public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            if (!dialogsAllowed(view, url)) { result.cancel(); return true; }
            new AlertDialog.Builder(MainActivity.this).setMessage(message)
                .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                .setOnCancelListener(d -> result.cancel())
                .show();
            return true;
        }

        // The sidebar names a new section with prompt().
        @Override public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
            if (!dialogsAllowed(view, url)) { result.cancel(); return true; }
            EditText input = new EditText(MainActivity.this);
            input.setSingleLine(true);
            if (defaultValue != null) input.setText(defaultValue);
            FrameLayout box = new FrameLayout(MainActivity.this);
            Ui.pad(box, MainActivity.this, 20, 4);
            box.addView(input);
            new AlertDialog.Builder(MainActivity.this).setMessage(message).setView(box)
                .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm(input.getText().toString()))
                .setOnCancelListener(d -> result.cancel())
                .show();
            return true;
        }

        private boolean dialogsAllowed(WebView view, String url) {
            return view == web && gateway != null && gateway.owns(url) && !isFinishing() && !destroyed;
        }
    }
}
