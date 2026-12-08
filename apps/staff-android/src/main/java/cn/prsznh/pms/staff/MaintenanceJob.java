package cn.prsznh.pms.staff;

import android.app.job.*;
import android.content.*;
import org.json.*;

public class MaintenanceJob extends JobService {
  static void schedule(Context c) {
    JobScheduler js = c.getSystemService(JobScheduler.class);
    js.schedule(
        new JobInfo.Builder(901, new ComponentName(c, MaintenanceJob.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPeriodic(15 * 60 * 1000L)
            .setPersisted(true)
            .build());
  }

  public boolean onStartJob(JobParameters p) {
    new Thread(
            () -> {
              try {
                TrackQueue.flush(this);
              } catch (Exception ignored) {
              }
              try {
                Updates.check(this, false);
              } catch (Exception e) {
                Net.prefs(this).edit().putString("updateStatus", e.getMessage()).apply();
              }
              try {
                if (!Net.prefs(this).getString("token", "").isEmpty())
                  Reminder.schedule(this, (JSONArray) Net.api(this, "patrol/mobile/tasks", null));
              } catch (Exception ignored) {
              }
              jobFinished(p, false);
            })
        .start();
    return true;
  }

  public boolean onStopJob(JobParameters p) {
    return true;
  }
}
