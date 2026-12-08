package cn.prsznh.pms.staff;

import android.app.*;
import android.content.*;
import android.content.pm.PackageInstaller;

public class InstallResult extends BroadcastReceiver {
  public void onReceive(Context c, Intent intent) {
    int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -999);
    if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
      Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
      if (confirm != null) {
        Net.prefs(c)
            .edit()
            .putInt("pendingInstall", intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1))
            .apply();
        confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (MainActivity.visible) {
          c.startActivity(confirm);
          return;
        }
        PendingIntent tap =
            PendingIntent.getActivity(
                c, 905, confirm, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Reminder.notify(c, 905, "员工 App 更新", "点此确认安装已校验的新版本", tap);
      }
    } else
      Net.prefs(c)
          .edit()
          .putString(
              "updateStatus", status == PackageInstaller.STATUS_SUCCESS ? "更新成功" : "安装未完成，请重新检查更新")
          .apply();
  }
}
