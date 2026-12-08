package cn.prsznh.pms.staff;

final class VersionFeedback {
  static String noUpgrade(long local, String installed, long remote, String available) {
    if (remote == 0) return "当前尚无可下载的新版本。本机版本 " + installed + "。";
    if (remote < local) return "本机版本 " + installed + " 高于更新源版本 " + available + "，无需更新。";
    return "当前已是最新版本：" + installed;
  }
}
