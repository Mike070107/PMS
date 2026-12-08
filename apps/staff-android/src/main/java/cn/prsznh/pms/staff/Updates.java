package cn.prsznh.pms.staff;

import android.app.*;
import android.content.*;
import android.content.pm.*;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import java.io.*;
import java.net.*;
import java.security.MessageDigest;
import java.util.Arrays;
import org.json.*;

class Updates {
  static final String SOURCE = "https://prsznh.cn/downloads/pms-staff-android/";

  static String digest(byte[] b) {
    StringBuilder s = new StringBuilder();
    for (byte x : b) s.append(String.format(java.util.Locale.ROOT, "%02x", x & 255));
    return s.toString();
  }

  static synchronized String check(Context c, boolean interactive) throws Exception {
    HttpURLConnection h = Net.connection(new URL(SOURCE + "latest.json"));
    JSONObject m;
    try {
      m = new JSONObject(Net.read(h.getInputStream()));
    } finally {
      h.disconnect();
    }
    PackageManager pm = c.getPackageManager();
    PackageInfo self =
        pm.getPackageInfo(c.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
    if (m.getInt("schema") != 1) throw new IOException("版本清单格式错误");
    if (!c.getPackageName().equals(m.getString("packageName"))) throw new IOException("更新源包名不符");
    long remoteCode = m.getLong("versionCode");
    if (remoteCode <= self.getLongVersionCode())
      return VersionFeedback.noUpgrade(
          self.getLongVersionCode(),
          self.versionName,
          remoteCode,
          remoteCode == 0 ? "" : m.getString("versionName"));
    String file = m.getString("file"), expected = m.getString("sha256");
    long bytes = m.getLong("bytes"), version = m.getLong("versionCode");
    if (!file.matches("[A-Za-z0-9_-]+\\.apk")
        || !expected.matches("[a-f0-9]{64}")
        || bytes <= 0
        || bytes > 250000000) throw new IOException("安装包清单无效");
    File apk = new File(c.getCacheDir(), "pms-staff-" + version + ".apk");
    MessageDigest sha = MessageDigest.getInstance("SHA-256");
    byte[] buf = new byte[65536];
    boolean cached = false;
    if (apk.isFile() && apk.length() == bytes) {
      try (InputStream in = new FileInputStream(apk)) {
        int n;
        while ((n = in.read(buf)) != -1) sha.update(buf, 0, n);
      }
      cached = digest(sha.digest()).equals(expected);
    }
    if (!cached) {
      HttpURLConnection download = Net.connection(new URL(SOURCE + file));
      long count = 0;
      try (InputStream in = download.getInputStream();
          OutputStream out = new FileOutputStream(apk)) {
        int n;
        while ((n = in.read(buf)) != -1) {
          count += n;
          if (count > bytes) throw new IOException("下载长度异常");
          out.write(buf, 0, n);
          sha.update(buf, 0, n);
        }
      } finally {
        download.disconnect();
      }
      if (count != bytes || !digest(sha.digest()).equals(expected)) {
        apk.delete();
        throw new IOException("更新包校验失败");
      }
    }
    PackageInfo incoming =
        pm.getPackageArchiveInfo(apk.getPath(), PackageManager.GET_SIGNING_CERTIFICATES);
    if (incoming == null
        || incoming.signingInfo == null
        || !c.getPackageName().equals(incoming.packageName)
        || incoming.getLongVersionCode() != version
        || !Arrays.equals(
            self.signingInfo.getApkContentsSigners(), incoming.signingInfo.getApkContentsSigners()))
      throw new IOException("安装包身份、版本或签名不匹配");
    if (Net.prefs(c).getInt("run", 0) > 0) return "新版本已下载，本次巡检结束后安装";
    if (!pm.canRequestPackageInstalls()) {
      if (interactive && c instanceof Activity)
        c.startActivity(
            new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + c.getPackageName())));
      return "更新已下载，请在我的页面允许安装更新";
    }
    PackageInstaller pi = pm.getPackageInstaller();
    for (PackageInstaller.SessionInfo s : pi.getMySessions())
      if (c.getPackageName().equals(s.getAppPackageName())) {
        if (interactive && s.getSessionId() == Net.prefs(c).getInt("pendingInstall", -1))
          pi.abandonSession(s.getSessionId());
        else return "已有更新等待系统处理";
      }
    PackageInstaller.SessionParams params =
        new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
    params.setAppPackageName(c.getPackageName());
    params.setSize(bytes);
    if (Build.VERSION.SDK_INT >= 31)
      params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
    int id = pi.createSession(params);
    try (PackageInstaller.Session s = pi.openSession(id)) {
      try (InputStream in = new FileInputStream(apk);
          OutputStream out = s.openWrite("base.apk", 0, bytes)) {
        int n;
        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        s.fsync(out);
      }
      PendingIntent result =
          PendingIntent.getBroadcast(
              c,
              id,
              new Intent(c, InstallResult.class),
              PendingIntent.FLAG_UPDATE_CURRENT
                  | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0));
      s.commit(result.getIntentSender());
    } catch (Exception e) {
      pi.abandonSession(id);
      throw e;
    }
    return "更新已提交系统安装";
  }
}
