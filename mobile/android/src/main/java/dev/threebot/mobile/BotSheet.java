package dev.threebot.mobile;

import android.app.Dialog;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Outline;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewOutlineProvider;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.PopupMenu;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The native Bot directory: the gateway's live Bot list from {@code GET /api/bots}, asked with the
 * page's own cookies, so there is no second sign-in. Main Bot first, then pinned, then the rest; hidden
 * Bots only in search. Tapping a Bot opens {@code /?bot=<slug>}; a long press shares its link.
 */
final class BotSheet {
    enum State { LOADING, READY, SIGNED_OUT, FAILED }

    private final MainActivity activity;
    private final Dialog dialog;
    private final EditText search;
    private final ListView list;
    private final LinearLayout status;
    private final TextView statusText;
    private final Button retry;
    private final TextView subtitle;
    private final Adapter adapter = new Adapter();
    /** Kept between openings, so the list shows at once and refreshes underneath. Cleared with the gateway. */
    private List<Bots.Bot> bots = new ArrayList<>();
    private final Map<String, Bitmap> avatars = new HashMap<>();
    private final Set<String> requested = new HashSet<>();
    private State state = State.LOADING;
    private int generation;
    /** Bumped when the gateway changes, so a late avatar from the old one is dropped. */
    private int epoch;

    @SuppressWarnings("deprecation") // getSystemWindowInsetBottom, only below Android 11
    BotSheet(MainActivity activity) {
        this.activity = activity;
        dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout sheet = new LinearLayout(activity);
        sheet.setOrientation(LinearLayout.VERTICAL);
        float radius = Ui.dp(activity, 22);
        GradientDrawable background = new GradientDrawable();
        background.setColor(Ui.color(activity, R.color.surface));
        background.setCornerRadii(new float[]{radius, radius, radius, radius, 0, 0, 0, 0});
        sheet.setBackground(background);
        sheet.setOnApplyWindowInsetsListener((view, insets) -> {
            int bottom = android.os.Build.VERSION.SDK_INT >= 30
                ? insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime()).bottom
                : insets.getSystemWindowInsetBottom();
            view.setPadding(0, 0, 0, bottom);
            return insets;
        });

        View grabber = new View(activity);
        grabber.setBackground(Ui.round(Ui.color(activity, R.color.line), Ui.dp(activity, 2)));
        LinearLayout.LayoutParams grabberSize = new LinearLayout.LayoutParams(Ui.dp(activity, 36), Ui.dp(activity, 4));
        grabberSize.gravity = Gravity.CENTER_HORIZONTAL;
        grabberSize.topMargin = Ui.dp(activity, 10);
        sheet.addView(grabber, grabberSize);

        LinearLayout header = new LinearLayout(activity);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(Ui.dp(activity, 20), Ui.dp(activity, 8), Ui.dp(activity, 8), Ui.dp(activity, 4));
        LinearLayout titles = new LinearLayout(activity);
        titles.setOrientation(LinearLayout.VERTICAL);
        titles.addView(Ui.text(activity, activity.getString(R.string.bots_title), 20, R.color.text, true));
        subtitle = Ui.text(activity, "", 13, R.color.text_secondary, false);
        subtitle.setSingleLine(true);
        subtitle.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        titles.addView(subtitle);
        header.addView(titles, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        ImageButton more = new ImageButton(activity);
        more.setImageResource(R.drawable.ic_more);
        more.setImageTintList(android.content.res.ColorStateList.valueOf(Ui.color(activity, R.color.text)));
        more.setBackground(Ui.button(activity, R.string.more, false).getBackground());
        more.setContentDescription(activity.getString(R.string.more));
        more.setOnClickListener(this::menu);
        header.addView(more, new LinearLayout.LayoutParams(Ui.dp(activity, 48), Ui.dp(activity, 48)));
        sheet.addView(header);

        search = new EditText(activity);
        search.setHint(R.string.bots_search);
        search.setSingleLine(true);
        search.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        search.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        search.setTextColor(Ui.color(activity, R.color.text));
        search.setHintTextColor(Ui.color(activity, R.color.text_secondary));
        search.setBackground(Ui.round(Ui.color(activity, R.color.field), Ui.dp(activity, 12)));
        search.setMinHeight(Ui.dp(activity, 44));
        Ui.pad(search, activity, 14, 8);
        search.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) { }
            @Override public void afterTextChanged(Editable s) { render(); }
        });
        LinearLayout.LayoutParams searchSize = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        searchSize.setMargins(Ui.dp(activity, 16), Ui.dp(activity, 4), Ui.dp(activity, 16), Ui.dp(activity, 8));
        sheet.addView(search, searchSize);

        FrameLayout body = new FrameLayout(activity);
        list = new ListView(activity);
        list.setDivider(null);
        list.setAdapter(adapter);
        list.setOnItemClickListener((parent, view, position, id) -> {
            Bots.Bot bot = adapter.shown.get(position);
            dialog.dismiss();
            activity.openBot(bot.slug);
        });
        list.setOnItemLongClickListener((parent, view, position, id) -> {
            Bots.Bot bot = adapter.shown.get(position);
            activity.shareLink(bot.slug, bot.name);
            return true;
        });
        body.addView(list);
        status = new LinearLayout(activity);
        status.setOrientation(LinearLayout.VERTICAL);
        status.setGravity(Gravity.CENTER_HORIZONTAL);
        Ui.pad(status, activity, 32, 32);
        statusText = Ui.text(activity, "", 15, R.color.text_secondary, false);
        statusText.setGravity(Gravity.CENTER);
        status.addView(statusText);
        retry = Ui.button(activity, R.string.retry, false);
        retry.setOnClickListener(v -> refresh());
        status.addView(retry, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        body.addView(status, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP));
        sheet.addView(body, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));

        dialog.setContentView(sheet);
        dialog.setCanceledOnTouchOutside(true);
    }

    @SuppressWarnings("deprecation") // SOFT_INPUT_ADJUST_RESIZE still resizes dialogs below Android 11
    void show() {
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(0));
            int height = Math.round(activity.getResources().getDisplayMetrics().heightPixels * 0.78f);
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, height);
            window.setGravity(Gravity.BOTTOM);
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE | WindowManager.LayoutParams.SOFT_INPUT_STATE_HIDDEN);
        }
        Gateway gateway = activity.gateway();
        subtitle.setText(gateway == null ? "" : gateway.display());
        search.setText("");
        render();
        dialog.show();
        refresh();
    }

    void dismiss() { if (dialog.isShowing()) dialog.dismiss(); }

    /** Forgets everything learned from the previous gateway. */
    void reset() {
        generation++;
        epoch++;
        bots = new ArrayList<>();
        avatars.clear();
        requested.clear();
        state = State.LOADING;
        dismiss();
    }

    private void refresh() {
        Gateway gateway = activity.gateway();
        if (gateway == null) return;
        if (bots.isEmpty() || state != State.READY) state = State.LOADING;
        render();
        int asked = ++generation;
        GatewayHttp http = activity.http();
        String cookie = activity.cookie("/api/bots");
        activity.background(() -> {
            List<Bots.Bot> result = null;
            State next;
            try {
                result = http.bots(cookie);
                next = State.READY;
            } catch (GatewayHttp.Failure failure) {
                next = failure.kind == GatewayHttp.Failure.Kind.SIGNED_OUT ? State.SIGNED_OUT : State.FAILED;
            }
            List<Bots.Bot> loaded = result;
            State finished = next;
            activity.foreground(() -> {
                if (asked != generation) return;
                state = finished;
                if (loaded != null) bots = loaded;
                if (finished == State.SIGNED_OUT) bots = new ArrayList<>();
                render();
            });
        });
    }

    private void render() {
        String query = search.getText().toString();
        adapter.shown = Bots.search(bots, query);
        adapter.current = activity.currentBot();
        adapter.notifyDataSetChanged();
        boolean empty = adapter.shown.isEmpty();
        String message = null;
        boolean canRetry = false;
        if (state == State.SIGNED_OUT) message = activity.getString(R.string.bots_signed_out);
        else if (empty && state == State.LOADING) message = activity.getString(R.string.bots_loading);
        else if (empty && state == State.FAILED) { message = activity.getString(R.string.bots_failed); canRetry = true; }
        else if (empty && !query.trim().isEmpty()) message = activity.getString(R.string.bots_no_match, query.trim());
        else if (empty) message = activity.getString(R.string.bots_empty);
        status.setVisibility(message == null ? View.GONE : View.VISIBLE);
        statusText.setText(message);
        retry.setVisibility(canRetry ? View.VISIBLE : View.GONE);
    }

    private void menu(View anchor) {
        PopupMenu popup = new PopupMenu(activity, anchor);
        String current = activity.currentBot();
        if (current != null) popup.getMenu().add(0, R.string.share_link, 0, R.string.share_link);
        popup.getMenu().add(0, R.string.reload, 1, R.string.reload);
        popup.getMenu().add(0, R.string.open_browser, 2, R.string.open_browser);
        popup.getMenu().add(0, R.string.notifications, 3, R.string.notifications);
        popup.getMenu().add(0, R.string.change_server, 4, R.string.change_server);
        popup.getMenu().add(0, R.string.forget_server, 5, R.string.forget_server);
        popup.getMenu().add(0, R.string.about_version, 6, activity.getString(R.string.about_version, BuildConfig.VERSION_NAME)).setEnabled(false);
        popup.setOnMenuItemClickListener(item -> {
            int id = item.getItemId();
            if (id == R.string.share_link && current != null) {
                activity.shareLink(current, null);
                return true;
            }
            dialog.dismiss();
            activity.menu(id);
            return true;
        });
        popup.show();
    }

    private void loadAvatar(String slug) {
        if (!requested.add(slug)) return;
        int asked = epoch;
        GatewayHttp http = activity.http();
        String cookie = activity.cookie("/api/bots/" + slug + "/avatar.png");
        int size = Ui.dp(activity, 40);
        activity.background(() -> {
            Bitmap bitmap = null;
            try { bitmap = decode(http.avatar(slug, cookie), size); } catch (GatewayHttp.Failure ignored) { }
            Bitmap loaded = bitmap;
            activity.foreground(() -> {
                if (loaded == null || asked != epoch) return;
                avatars.put(slug, loaded);
                adapter.notifyDataSetChanged();
            });
        });
    }

    private static Bitmap decode(byte[] data, int size) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = 1;
        while (bounds.outWidth / (options.inSampleSize * 2) >= size && bounds.outHeight / (options.inSampleSize * 2) >= size) options.inSampleSize *= 2;
        return BitmapFactory.decodeByteArray(data, 0, data.length, options);
    }

    private final class Adapter extends BaseAdapter {
        List<Bots.Bot> shown = new ArrayList<>();
        String current;

        @Override public int getCount() { return shown.size(); }
        @Override public Object getItem(int position) { return shown.get(position); }
        @Override public long getItemId(int position) { return shown.get(position).slug.hashCode(); }

        @Override public View getView(int position, View convert, ViewGroup parent) {
            Row row = convert != null ? (Row) convert.getTag() : new Row();
            Bots.Bot bot = shown.get(position);
            row.name.setText(bot.name);
            row.label.setText(bot.label);
            row.label.setVisibility(bot.label.isEmpty() ? View.GONE : View.VISIBLE);
            Bitmap avatar = avatars.get(bot.slug);
            row.image.setImageBitmap(avatar);
            row.image.setVisibility(avatar == null ? View.GONE : View.VISIBLE);
            row.initial.setText(bot.initial());
            row.initial.setVisibility(avatar == null ? View.VISIBLE : View.GONE);
            if (avatar == null) loadAvatar(bot.slug);
            boolean open = bot.slug.equals(current);
            row.mark.setText(open ? activity.getString(R.string.bots_current) : bot.hidden ? activity.getString(R.string.bots_hidden) : "");
            row.mark.setTextColor(Ui.color(activity, open ? R.color.accent : R.color.text_secondary));
            row.mark.setVisibility(open || bot.hidden ? View.VISIBLE : View.GONE);
            row.root.setSelected(open);
            return row.root;
        }
    }

    private final class Row {
        final LinearLayout root = new LinearLayout(activity);
        final ImageView image = new ImageView(activity);
        final TextView initial = Ui.text(activity, "", 16, R.color.text_secondary, true);
        final TextView name = Ui.text(activity, "", 16, R.color.text, false);
        final TextView label = Ui.text(activity, "", 13, R.color.text_secondary, false);
        final TextView mark = Ui.text(activity, "", 13, R.color.text_secondary, true);

        Row() {
            root.setTag(this);
            root.setGravity(Gravity.CENTER_VERTICAL);
            root.setMinimumHeight(Ui.dp(activity, 60));
            Ui.pad(root, activity, 20, 8);
            FrameLayout avatar = new FrameLayout(activity);
            int size = Ui.dp(activity, 40);
            avatar.setBackground(Ui.round(Ui.color(activity, R.color.field), size / 2f));
            avatar.setOutlineProvider(new ViewOutlineProvider() {
                @Override public void getOutline(View view, Outline outline) { outline.setOval(0, 0, view.getWidth(), view.getHeight()); }
            });
            avatar.setClipToOutline(true);
            avatar.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            image.setScaleType(ImageView.ScaleType.CENTER_CROP);
            avatar.addView(image, new FrameLayout.LayoutParams(size, size));
            initial.setGravity(Gravity.CENTER);
            avatar.addView(initial, new FrameLayout.LayoutParams(size, size));
            root.addView(avatar, new LinearLayout.LayoutParams(size, size));
            LinearLayout texts = new LinearLayout(activity);
            texts.setOrientation(LinearLayout.VERTICAL);
            texts.setPadding(Ui.dp(activity, 14), 0, Ui.dp(activity, 8), 0);
            name.setSingleLine(true);
            name.setEllipsize(TextUtils.TruncateAt.END);
            label.setSingleLine(true);
            label.setEllipsize(TextUtils.TruncateAt.END);
            texts.addView(name);
            texts.addView(label);
            root.addView(texts, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
            root.addView(mark);
        }
    }
}
