package cn.prsznh.pms.staff;

import android.content.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import org.json.*;

class Net {
  static final String BASE = "https://prsznh.cn/api/v1/";

  static SharedPreferences prefs(Context c) {
    return c.getSharedPreferences("staff", 0);
  }

  static HttpURLConnection connection(URL url) throws Exception {
    HttpURLConnection h = (HttpURLConnection) url.openConnection();
    h.setConnectTimeout(12000);
    h.setReadTimeout(25000);
    h.setInstanceFollowRedirects(false);
    h.setUseCaches(false);
    return h;
  }

  static String read(InputStream s) throws IOException {
    try (BufferedReader b = new BufferedReader(new InputStreamReader(s, StandardCharsets.UTF_8))) {
      StringBuilder out = new StringBuilder();
      String line;
      while ((line = b.readLine()) != null) out.append(line);
      return out.toString();
    }
  }

  static class Failure extends IOException {
    final int status;

    Failure(int status, String msg) {
      super(msg);
      this.status = status;
    }
  }

  static Object raw(String path, JSONObject body, String token) throws Exception {
    return raw(path, body, token, "");
  }

  static Object raw(String path, JSONObject body, String token, String binding) throws Exception {
    HttpURLConnection h = connection(new URL(BASE + path));
    try {
      if (!token.isEmpty()) h.setRequestProperty("Authorization", "Bearer " + token);
      if (!binding.isEmpty()) h.setRequestProperty("X-PMS-Ticket-Binding", binding);
      if (body != null) {
        h.setRequestMethod("POST");
        h.setDoOutput(true);
        h.setRequestProperty("Content-Type", "application/json");
        try (OutputStream o = h.getOutputStream()) {
          o.write(body.toString().getBytes(StandardCharsets.UTF_8));
        }
      }
      int status = h.getResponseCode();
      if (status < 200 || status >= 300) {
        String message = "服务器返回 " + status;
        try {
          message = new JSONObject(read(h.getErrorStream())).optString("message", message);
        } catch (Exception ignored) {
        }
        throw new Failure(status, message);
      }
      Object parsed = new JSONTokener(read(h.getInputStream())).nextValue();
      if (parsed instanceof JSONObject
          && ((JSONObject) parsed).has("code")
          && ((JSONObject) parsed).has("data")) return ((JSONObject) parsed).get("data");
      return parsed;
    } finally {
      h.disconnect();
    }
  }

  static synchronized Object api(Context c, String path, JSONObject body) throws Exception {
    SharedPreferences p = prefs(c);
    String token = p.getString("token", "");
    try {
      return raw(path, body, token);
    } catch (Failure e) {
      if (e.status != 401 || p.getString("refresh", "").isEmpty()) throw e;
      JSONObject fresh =
          (JSONObject)
              raw(
                  "auth/refresh",
                  new JSONObject().put("refreshToken", p.getString("refresh", "")),
                  "");
      p.edit()
          .putString("token", fresh.getString("accessToken"))
          .putString("refresh", fresh.getString("refreshToken"))
          .commit();
      return raw(path, body, fresh.getString("accessToken"));
    }
  }

  static String taskPath(int id, String suffix) {
    return "patrol/mobile/tasks/" + id + "/" + suffix;
  }
}
