package dev.threebot.mobile;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;

/** Framework-only view helpers, so the native screens share one look without AndroidX. */
final class Ui {
    private Ui() { }

    static int dp(Context context, float value) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.getResources().getDisplayMetrics()));
    }

    static int color(Context context, int id) { return context.getColor(id); }

    static GradientDrawable round(int color, float radiusPx) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(color);
        shape.setCornerRadius(radiusPx);
        return shape;
    }

    static TextView text(Context context, CharSequence value, float sp, int colorId, boolean bold) {
        TextView view = new TextView(context);
        view.setText(value);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        view.setTextColor(color(context, colorId));
        if (bold) view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return view;
    }

    /** A filled accent button when primary, otherwise a quiet text button. Both are at least 48dp tall. */
    static Button button(Context context, int textId, boolean primary) {
        Button button = new Button(context);
        button.setText(textId);
        button.setAllCaps(false);
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        button.setMinHeight(dp(context, 48));
        button.setStateListAnimator(null);
        button.setGravity(Gravity.CENTER);
        int accent = color(context, R.color.accent);
        int ripple = (accent & 0x00ffffff) | 0x33000000;
        if (primary) {
            button.setTextColor(color(context, R.color.on_accent));
            button.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            button.setBackground(new RippleDrawable(ColorStateList.valueOf(ripple), round(accent, dp(context, 14)), null));
        } else {
            button.setTextColor(accent);
            button.setBackground(new RippleDrawable(ColorStateList.valueOf(ripple), null, round(0xff000000, dp(context, 14))));
        }
        return button;
    }

    static void pad(View view, Context context, int horizontalDp, int verticalDp) {
        int h = dp(context, horizontalDp), v = dp(context, verticalDp);
        view.setPadding(h, v, h, v);
    }
}
