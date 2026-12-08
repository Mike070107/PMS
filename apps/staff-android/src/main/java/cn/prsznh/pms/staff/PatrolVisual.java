package cn.prsznh.pms.staff;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.widget.*;

final class PatrolVisual {
  enum Tone {
    BLUE(0xff244fc1, 0xffe9efff),
    GREEN(0xff086548, 0xffdff5e9),
    AMBER(0xff824304, 0xffffefd0),
    RED(0xffa6313d, 0xffffe7e9),
    TEAL(0xff096578, 0xffdff4f6),
    VIOLET(0xff673ca6, 0xfff1eafa);
    final int ink, wash;

    Tone(int ink, int wash) {
      this.ink = ink;
      this.wash = wash;
    }
  }

  static int dp(Context c, int n) {
    return Math.round(c.getResources().getDisplayMetrics().density * n);
  }

  static GradientDrawable rounded(Context c, int color, int radius) {
    GradientDrawable d = new GradientDrawable();
    d.setColor(color);
    d.setCornerRadius(dp(c, radius));
    return d;
  }

  static Drawable glyph(Context c, int resource, int color, int size) {
    Drawable d = c.getDrawable(resource).mutate();
    d.setTint(color);
    int px = dp(c, size);
    d.setBounds(0, 0, px, px);
    return d;
  }

  static void action(Button b, int icon, Tone tone, boolean primary) {
    Context c = b.getContext();
    b.setMinHeight(dp(c, 60));
    b.setGravity(Gravity.CENTER);
    b.setCompoundDrawablesRelative(
        glyph(c, icon, primary ? Color.WHITE : tone.ink, 34), null, null, null);
    b.setCompoundDrawablePadding(dp(c, 10));
    b.setTextColor(primary ? Color.WHITE : tone.ink);
    b.setBackground(
        new android.graphics.drawable.RippleDrawable(
            android.content.res.ColorStateList.valueOf(0x337e9aac),
            rounded(c, primary ? tone.ink : tone.wash, 14),
            null));
  }

  static void nav(Button b, int resource, boolean selected) {
    Context c = b.getContext();
    int ink = selected ? Tone.BLUE.ink : 0xff566677;
    b.setBackground(rounded(c, selected ? Tone.BLUE.wash : Color.WHITE, 14));
    b.setTextColor(ink);
    b.setTextSize(14);
    b.setPadding(dp(c, 4), dp(c, 4), dp(c, 4), dp(c, 4));
    b.setCompoundDrawables(null, glyph(c, resource, ink, 32), null, null);
  }

  static LinearLayout heading(
      LinearLayout parent, int icon, Tone tone, String title, String sub, boolean dark) {
    Context c = parent.getContext();
    LinearLayout row = new LinearLayout(c);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(dp(c, 14), dp(c, 15), dp(c, 14), dp(c, 15));
    row.setBackground(rounded(c, dark ? 0xff183658 : tone.wash, 18));
    LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(-1, -2);
    rowParams.setMargins(0, dp(c, 5), 0, dp(c, 5));
    parent.addView(row, rowParams);
    FrameLayout tile = new FrameLayout(c);
    tile.setBackground(rounded(c, dark ? 0xffc7f292 : Color.WHITE, 16));
    row.addView(tile, new LinearLayout.LayoutParams(dp(c, 62), dp(c, 62)));
    ImageView image = new ImageView(c);
    image.setImageDrawable(glyph(c, icon, dark ? 0xff214c42 : tone.ink, 42));
    image.setImportantForAccessibility(android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    tile.addView(image, new FrameLayout.LayoutParams(dp(c, 42), dp(c, 42), Gravity.CENTER));
    LinearLayout words = new LinearLayout(c);
    words.setOrientation(1);
    words.setPadding(dp(c, 13), 0, 0, 0);
    row.addView(words, new LinearLayout.LayoutParams(0, -2, 1));
    TextView name = new TextView(c);
    name.setText(title);
    name.setTextSize(22);
    name.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
    name.setTextColor(dark ? Color.WHITE : tone.ink);
    words.addView(name);
    if (!sub.isEmpty()) {
      TextView desc = new TextView(c);
      desc.setText(sub);
      desc.setTextSize(16);
      desc.setTextColor(dark ? 0xffd5e3f2 : 0xff354c60);
      words.addView(desc);
    }
    return row;
  }

  static int pointIcon(String state, boolean photo, int seconds) {
    if (state.equals("已完成")) return R.drawable.ic_check;
    if (state.equals("缺照片")) return R.drawable.ic_camera;
    if (state.equals("停留不足")) return R.drawable.ic_clock;
    if (state.equals("待打卡") || state.equals("未到点") || state.equals("定位待核实"))
      return R.drawable.ic_pin;
    return photo ? R.drawable.ic_camera : seconds > 0 ? R.drawable.ic_clock : R.drawable.ic_pin;
  }

  static Tone pointTone(String state, boolean closed) {
    if (state.equals("已完成")) return Tone.GREEN;
    if (closed) return Tone.RED;
    return state.equals("待到达") ? Tone.BLUE : Tone.AMBER;
  }
}
