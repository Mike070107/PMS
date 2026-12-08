package cn.prsznh.pms.staff;

public class VersionFeedbackTest {
  public static void main(String[] args) {
    expect("当前已是最新版本：1.0.3", VersionFeedback.noUpgrade(4, "1.0.3", 4, "1.0.3"));
    expect("本机版本 1.0.3 高于更新源版本 1.0.0，无需更新。", VersionFeedback.noUpgrade(4, "1.0.3", 1, "1.0.0"));
    expect("当前尚无可下载的新版本。本机版本 1.0.3。", VersionFeedback.noUpgrade(4, "1.0.3", 0, ""));
  }

  static void expect(String expected, String actual) {
    if (!expected.equals(actual)) throw new AssertionError(actual);
  }
}
