package cn.prsznh.pms.staff;

import android.app.*;
import android.content.*;
import org.json.*;

public class Reminder extends BroadcastReceiver {
  static void notify(Context c, int id, String title, String text, PendingIntent tap) {
    NotificationManager nm = c.getSystemService(NotificationManager.class);
    nm.createNotificationChannel(
        new NotificationChannel("staff-notices", "员工任务与更新", NotificationManager.IMPORTANCE_HIGH));
    nm.notify(
        id,
        new Notification.Builder(c, "staff-notices")
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(tap)
            .setAutoCancel(true)
            .build());
  }

  static void schedule(Context c, JSONArray tasks) throws Exception {
    AlarmManager am = c.getSystemService(AlarmManager.class);
    long now = System.currentTimeMillis();
    for (int i = 0; i < tasks.length(); i++) {
      JSONObject t = tasks.getJSONObject(i);
      int id = t.getInt("id");
      Intent intent =
          new Intent(c, Reminder.class)
              .putExtra("task", id)
              .putExtra("title", t.getJSONObject("plan").getString("name"))
              .putExtra("owner", Net.prefs(c).getString("owner", ""));
      PendingIntent alarm =
          PendingIntent.getBroadcast(
              c, id, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
      if (!t.isNull("winner") || t.getLong("end") < now) {
        am.cancel(alarm);
        continue;
      }
      if (t.getLong("start") > now)
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t.getLong("start"), alarm);
      else if (!Net.prefs(c).getBoolean("noticed-" + id, false))
        new Reminder().onReceive(c, intent);
    }
  }

  public void onReceive(Context c, Intent i) {
    if (Net.prefs(c).getString("token", "").isEmpty()
        || !Net.prefs(c).getString("owner", "").equals(i.getStringExtra("owner"))) return;
    int id = i.getIntExtra("task", 0);
    Net.prefs(c).edit().putBoolean("noticed-" + id, true).apply();
    notify(
        c,
        id,
        "巡检时间到了",
        i.getStringExtra("title"),
        PendingIntent.getActivity(
            c,
            id,
            new Intent(c, MainActivity.class).putExtra("task", id),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
  }
}
