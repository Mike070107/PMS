package cn.prsznh.pms.staff;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.*;
import android.net.Uri;
import android.os.*;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.*;
import android.widget.*;
import cn.prsznh.pms.staff.PatrolVisual.Tone;
import java.io.*;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

public class MainActivity extends Activity {
  static volatile boolean visible;
  LinearLayout root, body, nav;
  TextView status;
  TextView brand;
  TextView updateSummary;
  JSONObject wxTicket;
  long wxDeadline;
  final Runnable pollWechat = this::pollWechat;
  SharedPreferences p;
  ExecutorService io = Executors.newSingleThreadExecutor();
  JSONArray tasks = new JSONArray();
  JSONObject task, report;
  int photoPoint = -1;
  boolean profile = false;
  int generation = 0;
  boolean busy;
  boolean checkingUpdate;
  final Handler handler = new Handler(Looper.getMainLooper());
  final Runnable tick =
      new Runnable() {
        public void run() {
          if (!profile && !busy && task != null) loadReport();
          handler.postDelayed(this, 15000);
        }
      };

  interface Call {
    Object run() throws Exception;
  }

  interface Success {
    void done(Object result) throws Exception;
  }

  void action(Call call, Success success) {
    if (busy) return;
    busy = true;
    status.setText("正在处理…");
    int seq = generation;
    io.execute(
        () -> {
          try {
            Object result = call.run();
            runOnUiThread(
                () -> {
                  busy = false;
                  if (seq != generation || isFinishing()) return;
                  status.setText("");
                  try {
                    success.done(result);
                  } catch (Exception e) {
                    error(e);
                  }
                });
          } catch (Exception e) {
            runOnUiThread(
                () -> {
                  busy = false;
                  error(e);
                });
          }
        });
  }

  void error(Exception e) {
    if (e instanceof Net.Failure
        && ((Net.Failure) e).status == 403
        && !p.getString("token", "").isEmpty()
        && p.getInt("run", 0) == 0) {
      mine();
    }
    status.setText("未完成：" + e.getMessage() + "。请检查后重试。");
  }

  int dp(int n) {
    return Math.round(n * getResources().getDisplayMetrics().density);
  }

  TextView text(LinearLayout parent, String s, int size) {
    TextView t = new TextView(this);
    t.setTextColor(size >= 20 ? 0xff173b57 : 0xff455e6e);
    if (size >= 20) t.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
    t.setTextSize(size);
    t.setPadding(dp(6), dp(5), dp(6), dp(5));
    t.setText(s);
    parent.addView(t);
    return t;
  }

  Button button(LinearLayout parent, String s, Runnable run) {
    Button b = new Button(this);
    b.setText(s);
    b.setTextSize(17);
    b.setMinHeight(dp(48));
    b.setMinimumHeight(dp(48));
    b.setAllCaps(false);
    b.setPadding(dp(14), dp(10), dp(14), dp(10));
    styleButton(b, 0xffffffff, 0xff183e59);
    b.setOnClickListener(v -> run.run());
    if (parent == nav) {
      boolean current = profile ? s.equals("我的") : s.equals("巡检");
      PatrolVisual.nav(b, s.equals("我的") ? R.drawable.ic_person : R.drawable.ic_route, current);
      b.setSelected(current);
      parent.addView(b, new LinearLayout.LayoutParams(0, -2, 1));
    } else {
      LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
      lp.setMargins(0, dp(5), 0, dp(5));
      parent.addView(b, lp);
    }
    return b;
  }

  android.graphics.drawable.GradientDrawable surface(int color) {
    android.graphics.drawable.GradientDrawable d = new android.graphics.drawable.GradientDrawable();
    d.setColor(color);
    d.setCornerRadius(dp(14));
    d.setStroke(dp(1), color == 0xffffffff ? 0xffcbd9de : color);
    return d;
  }

  void styleButton(Button b, int background, int ink) {
    b.setBackgroundTintList(null);
    b.setBackground(
        new android.graphics.drawable.RippleDrawable(
            android.content.res.ColorStateList.valueOf(0x3375a0ae), surface(background), null));
    b.setTextColor(ink);
  }

  LinearLayout card(LinearLayout parent) {
    LinearLayout box = new LinearLayout(this);
    box.setOrientation(1);
    box.setBackground(surface(0xffffffff));
    box.setPadding(dp(12), dp(10), dp(12), dp(10));
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
    lp.setMargins(0, dp(6), 0, dp(6));
    parent.addView(box, lp);
    return box;
  }

  public void onCreate(Bundle state) {
    super.onCreate(state);
    p = Net.prefs(this);
    MaintenanceJob.schedule(this);
    root = new LinearLayout(this);
    root.setBackgroundColor(0xfff5f8f8);
    root.setOrientation(1);
    root.setPadding(dp(12), dp(8), dp(12), dp(8));
    root.setOnApplyWindowInsetsListener(
        (v, insets) -> {
          v.setPadding(
              dp(12) + insets.getSystemWindowInsetLeft(),
              dp(8) + insets.getSystemWindowInsetTop(),
              dp(12) + insets.getSystemWindowInsetRight(),
              dp(8) + insets.getSystemWindowInsetBottom());
          return insets;
        });
    setContentView(root);
    brand = text(root, getString(R.string.app_name), 22);
    status = text(root, "", 15);
    status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    status.setMinHeight(0);
    status.setPadding(dp(4), 0, dp(4), 0);
    ScrollView scroll = new ScrollView(this);
    root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
    body = new LinearLayout(this);
    body.setOrientation(1);
    scroll.addView(body);
    nav = new LinearLayout(this);
    root.addView(nav);
    if (state != null) photoPoint = state.getInt("photo", -1);
    if (p.getString("token", "").isEmpty()) login();
    else refreshAccess();
    io.execute(
        () -> {
          try {
            String msg = Updates.check(this, false);
            p.edit().putString("updateStatus", msg).apply();
          } catch (Exception e) {
            p.edit().putString("updateStatus", e.getMessage()).apply();
          }
        });
  }

  protected void onResume() {
    super.onResume();
    visible = true;
    handler.postDelayed(tick, 15000);
  }

  protected void onPause() {
    handler.removeCallbacks(tick);
    visible = false;
    super.onPause();
  }

  protected void onDestroy() {
    handler.removeCallbacks(pollWechat);
    io.shutdown();
    super.onDestroy();
  }

  protected void onSaveInstanceState(Bundle b) {
    super.onSaveInstanceState(b);
    b.putInt("photo", photoPoint);
  }

  void login() {
    wxTicket = null;
    handler.removeCallbacks(pollWechat);
    brand.setVisibility(View.GONE);
    status.setText("");
    body.removeAllViews();
    nav.removeAllViews();
    FrameLayout banner = new FrameLayout(this);
    ImageView picture = new ImageView(this);
    picture.setScaleType(ImageView.ScaleType.CENTER_CROP);
    picture.setImageResource(R.drawable.patrol_header);
    banner.addView(picture, new FrameLayout.LayoutParams(-1, -1));
    TextView title = new TextView(this);
    title.setText("PMS\n物业员工端");
    title.setTextSize(22);
    title.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
    title.setTextColor(Color.WHITE);
    title.setPadding(dp(20), dp(18), 0, 0);
    banner.addView(title);
    body.addView(banner, new LinearLayout.LayoutParams(-1, dp(168)));
    LinearLayout panel = card(body);
    text(panel, "员工登录", 30);
    text(panel, "使用已绑定员工账号的微信登录。", 16);
    PatrolVisual.action(
        button(panel, "微信登录", this::beginWechat), R.drawable.ic_chat, Tone.GREEN, true);
    PatrolVisual.action(
        button(panel, "使用账号密码", this::passwordLogin), R.drawable.ic_key, Tone.BLUE, false);
    text(panel, "首次使用？请联系管理员开通员工账号。", 15);
    PatrolVisual.action(
        button(body, "检查 App 更新", this::checkUpdate), R.drawable.ic_update, Tone.TEAL, false);
  }

  void beginWechat() {
    action(
        () -> Net.raw("auth/employee-app-wechat/ticket", new JSONObject(), ""),
        result -> {
          JSONObject ticket = (JSONObject) result;
          Uri link = Uri.parse(ticket.optString("launchScheme"));
          if (!"weixin".equals(link.getScheme())) throw new IOException("暂时无法唤起微信，请使用账号密码登录");
          Intent launch = new Intent(Intent.ACTION_VIEW, link).setPackage("com.tencent.mm");
          startActivity(launch);
          wxTicket = ticket;
          wxDeadline = SystemClock.elapsedRealtime() + ticket.getInt("expiresIn") * 1000L;
          body.removeAllViews();
          text(body, "等待微信确认", 28);
          text(body, "在「邻修管理」确认登录后，请返回 PMS。", 17);
          button(
              body,
              "取消并返回",
              () -> {
                generation++;
                login();
              });
          handler.postDelayed(pollWechat, 1500);
        });
  }

  void pollWechat() {
    final JSONObject ticket = wxTicket;
    if (ticket == null || isDestroyed()) return;
    if (SystemClock.elapsedRealtime() >= wxDeadline) {
      login();
      status.setText("微信确认已过期，请重新登录");
      return;
    }
    if (!visible || busy) {
      handler.postDelayed(pollWechat, 1500);
      return;
    }
    io.execute(
        () -> {
          try {
            JSONObject reply =
                (JSONObject)
                    Net.raw(
                        "auth/employee-app-wechat/status",
                        new JSONObject().put("ticket", ticket.getString("ticket")),
                        "",
                        ticket.getString("binding"));
            runOnUiThread(
                () -> {
                  if (wxTicket != ticket || isDestroyed()) return;
                  try {
                    String state = reply.getString("status");
                    if ("confirmed".equals(state)) {
                      wxTicket = null;
                      acceptLogin(reply, "员工");
                    } else if ("cancelled".equals(state) || "expired".equals(state)) {
                      login();
                      status.setText("微信登录已取消或过期，可重新登录");
                    } else handler.postDelayed(pollWechat, 1800);
                  } catch (Exception e) {
                    login();
                    status.setText(e.getMessage());
                  }
                });
          } catch (Exception e) {
            runOnUiThread(
                () -> {
                  if (wxTicket != ticket || isDestroyed()) return;
                  if (e instanceof IOException && !(e instanceof Net.Failure)) {
                    status.setText("连接中断，正在重试…");
                    handler.postDelayed(pollWechat, 2400);
                  } else {
                    login();
                    status.setText("微信登录未完成：" + e.getMessage());
                  }
                });
          }
        });
  }

  void passwordLogin() {
    body.removeAllViews();
    nav.removeAllViews();
    button(body, "返回登录方式", this::login);
    text(body, "账号密码登录", 28);
    EditText user = new EditText(this), pw = new EditText(this);
    user.setHint("PMS 员工账号");
    pw.setHint("密码");
    pw.setInputType(129);
    user.setId(View.generateViewId());
    text(body, "员工账号", 16).setLabelFor(user.getId());
    body.addView(user);
    pw.setId(View.generateViewId());
    text(body, "密码", 16).setLabelFor(pw.getId());
    body.addView(pw);
    button(
        body,
        "登录",
        () -> {
          String name = user.getText().toString().trim(), password = pw.getText().toString();
          if (name.isEmpty()) user.setError("请输入员工账号");
          if (password.isEmpty()) pw.setError("请输入密码");
          if (name.isEmpty() || password.isEmpty()) {
            (name.isEmpty() ? user : pw).requestFocus();
            return;
          }
          action(
              () ->
                  Net.raw(
                      "auth/employee-app-login",
                      new JSONObject().put("account", name).put("password", password),
                      ""),
              o -> acceptLogin((JSONObject) o, name));
        });
  }

  void acceptLogin(JSONObject v, String name) throws Exception {
    JSONObject employee = v.getJSONObject("user");
    p.edit()
        .putString("token", v.getString("accessToken"))
        .putString("refresh", v.getString("refreshToken"))
        .putString("owner", employee.getString("id"))
        .putString("name", employee.optString("nickname", name))
        .putBoolean("patrol", v.optBoolean("patrol"))
        .apply();
    refreshAccess();
    permissions();
  }

  void checkUpdate() {
    if (checkingUpdate) {
      Toast.makeText(this, "正在检查更新，请稍候", Toast.LENGTH_SHORT).show();
      return;
    }
    checkingUpdate = true;
    AlertDialog dialog =
        new AlertDialog.Builder(this)
            .setTitle("检查 App 更新")
            .setMessage("正在连接更新源…")
            .setPositiveButton("关闭", null)
            .create();
    dialog.show();
    io.execute(
        () -> {
          String message;
          boolean failed = false;
          try {
            message = Updates.check(this, true);
          } catch (Exception e) {
            failed = true;
            message =
                "检查失败，请确认网络连接后重试。"
                    + (e.getLocalizedMessage() == null ? "" : "\n" + e.getLocalizedMessage());
          }
          final String result = message;
          final boolean retry = failed;
          p.edit().putString("updateStatus", result).apply();
          runOnUiThread(
              () -> {
                checkingUpdate = false;
                if (isDestroyed() || isFinishing()) return;
                status.setText(result);
                if (updateSummary != null && updateSummary.isAttachedToWindow())
                  updateSummary.setText(result);
                if (dialog.isShowing()) {
                  dialog.setMessage(result);
                  if (retry) {
                    Button confirm = dialog.getButton(AlertDialog.BUTTON_POSITIVE);
                    confirm.setText("重试");
                    confirm.setOnClickListener(
                        v -> {
                          dialog.dismiss();
                          checkUpdate();
                        });
                  }
                }
              });
        });
  }

  void refreshAccess() {
    menu();
    body.removeAllViews();
    button(body, "重新读取员工授权", this::refreshAccess);
    if (p.getInt("run", 0) > 0) button(body, "停止巡检并同步", this::finishRun);
    action(
        () -> Net.api(this, "patrol/mobile/access", null),
        o -> {
          JSONObject grants = (JSONObject) o;
          p.edit()
              .putBoolean("patrol", grants.optBoolean("patrol"))
              .putBoolean("execute", grants.optBoolean("execute"))
              .apply();
          home();
        });
  }

  void menu() {
    brand.setVisibility(View.VISIBLE);
    nav.removeAllViews();
    if (p.getBoolean("patrol", false))
      button(
          nav,
          "巡检",
          () -> {
            if (!busy) home();
          });
    button(
        nav,
        "我的",
        () -> {
          if (!busy) mine();
        });
  }

  void mine() {
    profile = true;
    body.removeAllViews();
    menu();
    LinearLayout account = card(body);
    PatrolVisual.heading(
        account,
        R.drawable.ic_person,
        Tone.BLUE,
        p.getString("name", "员工"),
        "PMS 员工端　" + version(),
        true);
    text(body, "版本更新", 20);
    updateSummary = text(body, p.getString("updateStatus", "尚未检查更新"), 15);
    PatrolVisual.action(
        button(body, "检查更新并安装", this::checkUpdate), R.drawable.ic_update, Tone.BLUE, false);
    text(body, "账号与权限", 20);
    PatrolVisual.action(
        button(body, "检查定位和通知权限", this::permissions), R.drawable.ic_shield, Tone.TEAL, false);
    button(body, "刷新员工授权", this::refreshAccess);
    if (!getPackageManager().canRequestPackageInstalls())
      button(
          body,
          "允许本 App 安装更新",
          () ->
              startActivity(
                  new Intent(
                      Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                      Uri.parse("package:" + getPackageName()))));
    button(
        body,
        "系统权限设置",
        () ->
            startActivity(
                new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName()))));
    button(
        body,
        "退出登录",
        () -> {
          if (p.getInt("run", 0) != 0) {
            status.setText("请先结束巡检并同步记录");
            return;
          }
          generation++;
          p.edit().clear().commit();
          task = null;
          report = null;
          login();
        });
  }

  String version() {
    try {
      return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
    } catch (Exception e) {
      return "";
    }
  }

  void permissions() {
    ArrayList<String> list = new ArrayList<>();
    if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
        != PackageManager.PERMISSION_GRANTED) {
      list.add(Manifest.permission.ACCESS_COARSE_LOCATION);
      list.add(Manifest.permission.ACCESS_FINE_LOCATION);
    }
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED) list.add(Manifest.permission.POST_NOTIFICATIONS);
    if (!list.isEmpty()) requestPermissions(list.toArray(new String[0]), 10);
  }

  void home() {
    profile = false;
    task = null;
    report = null;
    menu();
    body.removeAllViews();
    if (!p.getBoolean("patrol", false)) {
      mine();
      return;
    }
    PatrolVisual.heading(body, R.drawable.ic_route, Tone.BLUE, "班组巡检", "任一组员完成，本班任务即完成。", true);
    if (p.getInt("run", 0) > 0)
      button(
          body,
          p.getBoolean("ending", false) ? "重试同步记录" : "结束当前巡检并同步",
          () ->
              new AlertDialog.Builder(this)
                  .setMessage("结束本次巡检并同步已保存记录？")
                  .setNegativeButton("返回", null)
                  .setPositiveButton("确认", (d, w) -> finishRun())
                  .show());
    Button refreshTasks = button(body, "刷新任务", this::home);
    action(
        () -> {
          if (p.getInt("run", 0) != 0) TrackQueue.flush(this);
          return Net.api(this, "patrol/mobile/tasks", null);
        },
        o -> {
          body.removeView(refreshTasks);
          tasks = (JSONArray) o;
          Reminder.schedule(this, tasks);
          if (tasks.length() == 0) text(body, "当前没有班组任务", 18);
          for (int i = 0; i < tasks.length(); i++) {
            JSONObject t = tasks.getJSONObject(i), plan = t.getJSONObject("plan");
            String state =
                t.isNull("winner")
                    ? (System.currentTimeMillis() > t.getLong("end") ? "已截止" : "待完成")
                    : "班组已完成";
            LinearLayout tile = card(body);
            boolean recording = t.getInt("id") == p.getInt("task", 0) && p.getInt("run", 0) > 0;
            boolean closed = "已截止".equals(state), won = !t.isNull("winner");
            Tone tone = won ? Tone.GREEN : closed ? Tone.RED : Tone.BLUE;
            String phase = recording && !won && !closed ? "巡检中" : state;
            PatrolVisual.heading(
                tile,
                won ? R.drawable.ic_check : closed ? R.drawable.ic_alert : R.drawable.ic_route,
                tone,
                plan.getString("name"),
                phase
                    + "　"
                    + t.getString("date")
                    + "　"
                    + plan.getString("start")
                    + "–"
                    + plan.getString("end"),
                false);
            button(
                tile,
                t.isNull("winner") ? "查看任务和点位" : "查看完成报告",
                () -> {
                  task = t;
                  report = null;
                  loadReport();
                });
            if (t.getInt("id") == getIntent().getIntExtra("task", -1)) {
              getIntent().removeExtra("task");
              task = t;
            }
          }
          if (task != null) loadReport();
          else button(body, "刷新任务", this::home);
        });
  }

  void loadReport() {
    if (task == null) return;
    final int id = task.optInt("id");
    action(
        () -> Net.api(this, Net.taskPath(id, "report"), null),
        o -> {
          report = (JSONObject) o;
          detail();
        });
  }

  String time(long n) {
    return new java.text.SimpleDateFormat("HH:mm:ss", Locale.CHINA).format(new Date(n));
  }

  void detail() throws Exception {
    body.removeAllViews();
    menu();
    int id = task.getInt("id");
    JSONObject plan = report.getJSONObject("plan"),
        rule = plan.getJSONObject("rule"),
        instance = report.getJSONObject("task");
    JSONArray runs = report.getJSONArray("runs"), points = rule.getJSONArray("points");
    boolean won = !instance.isNull("winner");
    JSONObject current = null;
    for (int i = 0; i < runs.length(); i++) {
      JSONObject r = runs.getJSONObject(i);
      if ((won && r.getInt("id") == instance.optInt("winner"))
          || (!won && current == null && r.getString("employee").equals(p.getString("owner", ""))))
        current = r;
    }
    boolean active =
        p.getInt("run", 0) > 0
            && p.getInt("task", 0) == id
            && !won
            && !p.getBoolean("ending", false);
    boolean closed = won || System.currentTimeMillis() > task.getLong("end");
    PatrolVisual.heading(
        body,
        closed ? R.drawable.ic_report : R.drawable.ic_route,
        Tone.BLUE,
        closed ? "巡检报告" : "巡检任务",
        task.getString("date") + "　" + plan.getString("start") + "–" + plan.getString("end"),
        true);
    LinearLayout summary = card(body);
    text(summary, plan.getString("name"), 25);
    text(
        summary,
        (won
                ? (current == null ? "班组已完成" : "班组已由 " + current.getString("employeeName") + " 完成")
                : "本班任一成员完成即可")
            + "\n线路 "
            + (current == null ? "0" : current.optDouble("coverage"))
            + "% ／ 要求 "
            + rule.getInt("coverage")
            + "%",
        18);
    ProgressBar coverage = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
    coverage.setMax(100);
    coverage.setProgress(current == null ? 0 : (int) Math.round(current.optDouble("coverage", 0)));
    coverage.setProgressTintList(android.content.res.ColorStateList.valueOf(Tone.GREEN.ink));
    summary.addView(coverage, new LinearLayout.LayoutParams(-1, dp(12)));
    int completed = 0, firstPending = -1;
    for (int i = 0; i < points.length(); i++) {
      JSONObject result = current == null ? null : current.getJSONArray("points").optJSONObject(i);
      if (result != null && "已完成".equals(result.optString("status"))) completed++;
      else if (firstPending < 0) firstPending = i;
    }
    if (closed) {
      body.removeView(summary);
      int missing = points.length() - completed;
      PatrolVisual.heading(
          body,
          won ? R.drawable.ic_check : R.drawable.ic_alert,
          won ? Tone.GREEN : Tone.RED,
          won ? "班组已完成" : "本班未完成",
          "点位完成 "
              + completed
              + " / "
              + points.length()
              + (missing > 0 ? "　待核对 " + missing + " 项" : ""),
          false);
    } else if (active && firstPending >= 0) {
      JSONObject next = points.getJSONObject(firstPending);
      JSONObject result =
          current == null ? null : current.getJSONArray("points").optJSONObject(firstPending);
      String state = result == null ? "待到达" : result.optString("status");
      String hint =
          "缺照片".equals(state)
              ? "拍摄现场照片"
              : "待打卡".equals(state)
                  ? "到点确认"
                  : "停留不足".equals(state) ? "继续停留" : "定位待核实".equals(state) ? "核对定位" : "前往点位";
      LinearLayout nextAction =
          PatrolVisual.heading(
              body,
              PatrolVisual.pointIcon(state, next.optBoolean("photo"), next.optInt("seconds")),
              Tone.AMBER,
              hint,
              next.getString("name"),
              false);
      final int index = firstPending;
      if ("缺照片".equals(state) || "待打卡".equals(state)) {
        nextAction.setFocusable(true);
        nextAction.setContentDescription(hint + "，" + next.getString("name"));
        nextAction.setOnClickListener(
            v -> {
              if ("缺照片".equals(state)) capture(index);
              else evidence(index, "confirm", null);
            });
      }
    }
    if (p.getBoolean("execute", false)
        && !active
        && !won
        && p.getInt("run", 0) == 0
        && System.currentTimeMillis() <= task.getLong("end"))
      PatrolVisual.action(
          button(body, "开始巡检", () -> startRun(id)), R.drawable.ic_route, Tone.BLUE, true);
    text(body, "任务点位清单　" + completed + " / " + points.length(), 22);
    for (int i = 0; i < points.length(); i++) {
      final int index = i;
      JSONObject pt = points.getJSONObject(i),
          h = current == null ? null : current.getJSONArray("points").getJSONObject(i);
      String state = h == null ? (closed ? "未到点" : "待到达") : h.getString("status");
      if (!closed && state.equals("未到点")) state = "待到达";
      LinearLayout pointCard = card(body);
      PatrolVisual.heading(
          pointCard,
          PatrolVisual.pointIcon(state, pt.optBoolean("photo"), pt.optInt("seconds")),
          PatrolVisual.pointTone(state, closed),
          (i + 1) + ". " + pt.getString("name"),
          state,
          false);
      text(
          pointCard,
          "到达 "
              + (h == null || h.isNull("first") ? "—" : time(h.getLong("first")))
              + "　停留 "
              + (h == null ? 0 : h.getInt("dwell"))
              + " / "
              + pt.getInt("seconds")
              + " 秒"
              + (pt.getBoolean("photo") ? "　必拍" : ""),
          16);
      if (active && pt.getBoolean("confirm"))
        PatrolVisual.action(
            button(pointCard, "确认此点已巡", () -> evidence(index, "confirm", null)),
            R.drawable.ic_pin,
            Tone.TEAL,
            false);
      if (active && pt.getBoolean("photo"))
        PatrolVisual.action(
            button(pointCard, "拍摄现场照片", () -> capture(index)),
            R.drawable.ic_camera,
            Tone.VIOLET,
            true);
      if (h != null && !h.isNull("photoEvidence")) {
        String image = h.getString("photoEvidence");
        button(
            pointCard,
            "查看水印照片",
            () -> {
              byte[] data = Base64.decode(image.substring(image.indexOf(',') + 1), Base64.DEFAULT);
              ImageView v = new ImageView(this);
              v.setImageBitmap(BitmapFactory.decodeByteArray(data, 0, data.length));
              new AlertDialog.Builder(this).setView(v).setPositiveButton("关闭", null).show();
            });
      }
    }
    if (active) {
      text(body, "正在记录位置　" + p.getString("lastFix", "等待卫星定位"), 16);
      button(body, "继续采集位置", () -> startForegroundService(new Intent(this, TrackService.class)));
      button(
          body,
          "结束并提交记录",
          () ->
              new AlertDialog.Builder(this)
                  .setMessage("结束后停止定位，缺项将保留，其他组员仍可完成任务。")
                  .setNegativeButton("继续巡检", null)
                  .setPositiveButton("结束并同步", (d, w) -> finishRun())
                  .show());
    }
    if (closed) body.addView(summary);
    text(body, "计划线路与实走进度", 20);
    body.addView(
        new RouteView(
            this,
            rule.getJSONArray("route"),
            points,
            current == null ? new JSONArray() : current.getJSONArray("segments")),
        new LinearLayout.LayoutParams(-1, dp(165)));
    text(body, "黄虚线为计划，绿线为已走线路", 15);
    button(body, "刷新完成情况", this::loadReport);
    button(body, "返回任务列表", this::home);
  }

  void startRun(int id) {
    if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
        != PackageManager.PERMISSION_GRANTED) {
      permissions();
      status.setText("开始前请选择精确位置");
      return;
    }
    action(
        () -> Net.api(this, Net.taskPath(id, "start"), new JSONObject()),
        o -> {
          p.edit()
              .putInt("run", ((JSONObject) o).getInt("id"))
              .putInt("task", id)
              .putLong(
                  "offset", ((JSONObject) o).getLong("serverTime") - System.currentTimeMillis())
              .putLong("started", ((JSONObject) o).getLong("started"))
              .putLong("deadline", task.getLong("end"))
              .remove("lastFix")
              .remove("lastFixTime")
              .remove("ending")
              .commit();
          startForegroundService(new Intent(this, TrackService.class));
          loadReport();
        });
  }

  void finishRun() {
    p.edit().putBoolean("ending", true).commit();
    stopService(new Intent(this, TrackService.class));
    action(
        () -> TrackQueue.flush(this),
        o -> {
          if (task != null) loadReport();
          else home();
        });
  }

  void evidence(int index, String kind, String image) {
    try {
      int run = p.getInt("run", 0);
      long observed = System.currentTimeMillis() + p.getLong("offset", 0);
      if (run != 0 && observed > p.getLong("deadline", 0)) {
        status.setText("班次已截止，请同步已有记录");
        return;
      }
      if (run == 0 || p.getBoolean("ending", false)) return;
      JSONObject e = new JSONObject().put("point", index).put("kind", kind).put("time", observed);
      if (image != null) e.put("image", image);
      try (TrackQueue q = new TrackQueue(this)) {
        q.put(run, "event", e);
      }
      status.setText("现场证据已保存，正在等待定位与同步");
    } catch (Exception e) {
      error(e);
    }
  }

  void capture(int index) {
    try {
      photoPoint = index;
      p.edit()
          .putInt("cameraRun", p.getInt("run", 0))
          .putString(
              "cameraPoint",
              report
                  .getJSONObject("plan")
                  .getJSONObject("rule")
                  .getJSONArray("points")
                  .getJSONObject(index)
                  .getString("name"))
          .putString("cameraPlan", report.getJSONObject("plan").getString("name"))
          .apply();
      File f = new File(getCacheDir(), "capture.jpg");
      if (f.exists() && !f.delete()) throw new IOException("无法准备相机");
      Uri uri = Uri.parse("content://" + getPackageName() + ".photos/capture.jpg");
      Intent camera =
          new Intent(MediaStore.ACTION_IMAGE_CAPTURE)
              .putExtra(MediaStore.EXTRA_OUTPUT, uri)
              .addFlags(
                  Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
      camera.setClipData(ClipData.newRawUri("现场拍摄", uri));
      startActivityForResult(camera, 92);
    } catch (Exception e) {
      error(e);
    }
  }

  protected void onActivityResult(int req, int result, Intent data) {
    super.onActivityResult(req, result, data);
    if (req != 92
        || result != RESULT_OK
        || photoPoint < 0
        || p.getInt("run", 0) != p.getInt("cameraRun", -1)) return;
    try {
      File f = new File(getCacheDir(), "capture.jpg");
      BitmapFactory.Options opts = new BitmapFactory.Options();
      opts.inJustDecodeBounds = true;
      BitmapFactory.decodeFile(f.getPath(), opts);
      int sample = 1;
      while (Math.max(opts.outWidth, opts.outHeight) / sample > 1400) sample *= 2;
      opts.inJustDecodeBounds = false;
      opts.inSampleSize = sample;
      Bitmap b = BitmapFactory.decodeFile(f.getPath(), opts);
      if (b == null) throw new IOException("相机没有返回照片");
      int width = 720,
          height = Math.max(240, (int) (width * (double) b.getHeight() / b.getWidth()));
      Bitmap stamped = Bitmap.createBitmap(width, height + 104, Bitmap.Config.ARGB_8888);
      Canvas canvas = new Canvas(stamped);
      canvas.drawColor(0xff16372b);
      Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
      canvas.drawBitmap(b, null, new Rect(0, 0, width, height), paint);
      paint.setColor(-1);
      paint.setTextSize(20);
      canvas.drawText(
          "PMS　" + p.getString("cameraPlan", "") + "　" + p.getString("cameraPoint", ""),
          12,
          height + 26,
          paint);
      canvas.drawText(
          p.getString("name", "")
              + "　"
              + new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.CHINA)
                  .format(new Date()),
          12,
          height + 58,
          paint);
      canvas.drawText(
          System.currentTimeMillis() - p.getLong("lastFixTime", 0) < 30000
              ? p.getString("lastFix", "定位未知")
              : "当前定位未知",
          12,
          height + 88,
          paint);
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      for (int quality = 80; quality >= 15; quality -= 10) {
        out.reset();
        stamped.compress(Bitmap.CompressFormat.JPEG, quality, out);
        if (out.size() <= 65000) break;
      }
      if (out.size() > 65000) throw new IOException("照片超出大小，请重拍");
      evidence(
          photoPoint,
          "photo",
          "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
      f.delete();
      photoPoint = -1;
    } catch (Exception e) {
      error(e);
    }
  }
}
