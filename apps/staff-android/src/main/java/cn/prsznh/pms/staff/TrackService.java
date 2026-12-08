package cn.prsznh.pms.staff;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.location.*;
import android.os.*;
import java.util.concurrent.*;
import org.json.*;

public class TrackService extends Service implements LocationListener {
  LocationManager lm;
  TrackQueue queue;
  ScheduledExecutorService sync;

  public int onStartCommand(Intent i, int flags, int id) {
    NotificationManager nm = getSystemService(NotificationManager.class);
    nm.createNotificationChannel(
        new NotificationChannel("active", "巡检定位", NotificationManager.IMPORTANCE_LOW));
    startForeground(
        411,
        new Notification.Builder(this, "active")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setContentTitle("巡检中 · 正在记录位置")
            .setContentText("点此返回任务，结束巡检后停止定位")
            .setContentIntent(
                PendingIntent.getActivity(
                    this, 411, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE))
            .build());
    if (Net.prefs(this).getInt("run", 0) == 0
        || Net.prefs(this).getBoolean("ending", false)
        || checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
            != PackageManager.PERMISSION_GRANTED) {
      stopSelf();
      return START_NOT_STICKY;
    }
    if (lm != null) return START_STICKY;
    lm = getSystemService(LocationManager.class);
    queue = new TrackQueue(this);
    for (String provider :
        new String[] {LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER})
      if (lm.isProviderEnabled(provider)) lm.requestLocationUpdates(provider, 4000, 0, this);
    sync = Executors.newSingleThreadScheduledExecutor();
    sync.scheduleWithFixedDelay(
        () -> {
          try {
            if ((System.currentTimeMillis() + Net.prefs(this).getLong("offset", 0))
                > Net.prefs(this).getLong("deadline", 0)) {
              Net.prefs(this).edit().putBoolean("ending", true).commit();
              stopSelf();
            }
            TrackQueue.flush(this);
          } catch (Exception e) {
            if (e instanceof Net.Failure && ((Net.Failure) e).status == 403) {
              Net.prefs(this).edit().putBoolean("ending", true).apply();
              stopSelf();
            }
            Net.prefs(this).edit().putString("syncStatus", e.getMessage()).apply();
          }
        },
        0,
        10,
        TimeUnit.SECONDS);
    return START_STICKY;
  }

  public void onLocationChanged(Location l) {
    SharedPreferences p = Net.prefs(this);
    int run = p.getInt("run", 0);
    if (run == 0
        || p.getBoolean("ending", false)
        || l.getTime() + p.getLong("offset", 0) < p.getLong("started", 0)
        || l.getTime() + p.getLong("offset", 0) > p.getLong("deadline", 0)
        || !l.hasAccuracy()
        || l.isFromMockProvider()) return;
    try {
      queue.put(
          run,
          "gps",
          new JSONObject()
              .put("lat", l.getLatitude())
              .put("lng", l.getLongitude())
              .put("time", l.getTime() + p.getLong("offset", 0))
              .put("accuracy", l.getAccuracy()));
      p.edit()
          .putString(
              "lastFix",
              l.getLatitude() + ", " + l.getLongitude() + " ±" + Math.round(l.getAccuracy()) + "m")
          .putLong("lastFixTime", l.getTime())
          .apply();
    } catch (Exception e) {
      p.edit().putString("syncStatus", "本机记录失败：" + e.getMessage()).apply();
    }
  }

  public void onProviderEnabled(String p) {}

  public void onProviderDisabled(String p) {}

  public void onStatusChanged(String p, int s, Bundle b) {}

  public void onDestroy() {
    if (lm != null) lm.removeUpdates(this);
    if (sync != null) sync.shutdown();
    if (queue != null) queue.close();
    stopForeground(true);
    super.onDestroy();
  }

  public IBinder onBind(Intent i) {
    return null;
  }
}
