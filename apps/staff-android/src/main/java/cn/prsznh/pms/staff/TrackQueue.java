package cn.prsznh.pms.staff;

import android.content.*;
import android.database.*;
import android.database.sqlite.*;
import org.json.*;

class TrackQueue extends SQLiteOpenHelper {
  TrackQueue(Context c) {
    super(c, "patrol-events.db", null, 1);
  }

  public void onCreate(SQLiteDatabase db) {
    db.execSQL(
        "CREATE TABLE events (id INTEGER PRIMARY KEY, run INTEGER NOT NULL, kind TEXT NOT NULL,"
            + " payload TEXT NOT NULL)");
  }

  public void onUpgrade(SQLiteDatabase db, int old, int next) {}

  void put(int run, String kind, JSONObject event) {
    ContentValues v = new ContentValues();
    v.put("run", run);
    v.put("kind", kind);
    v.put("payload", event.toString());
    getWritableDatabase().insertOrThrow("events", null, v);
  }

  static synchronized boolean flush(Context c) throws Exception {
    SharedPreferences p = Net.prefs(c);
    int run = p.getInt("run", 0);
    if (run == 0) return true;
    try (TrackQueue q = new TrackQueue(c)) {
      for (int batch = 0; batch < 10; batch++) {
        JSONArray samples = new JSONArray(), events = new JSONArray();
        long last = 0;
        try (Cursor rows =
            q.getReadableDatabase()
                .rawQuery(
                    "SELECT id,kind,payload FROM events WHERE run=? ORDER BY id LIMIT 100",
                    new String[] {String.valueOf(run)})) {
          while (rows.moveToNext()) {
            last = rows.getLong(0);
            JSONObject item = new JSONObject(rows.getString(2));
            if (rows.getString(1).equals("gps")) samples.put(item);
            else events.put(item);
            if (events.length() >= 1) break;
          }
        }
        boolean finish = p.getBoolean("ending", false) && last == 0;

        JSONObject result =
            (JSONObject)
                Net.api(
                    c,
                    Net.taskPath(p.getInt("task", 0), "record"),
                    new JSONObject()
                        .put("runId", run)
                        .put("samples", samples)
                        .put("events", events)
                        .put("finish", finish));
        if (last > 0)
          q.getWritableDatabase()
              .delete(
                  "events",
                  "run=? AND id<=?",
                  new String[] {String.valueOf(run), String.valueOf(last)});
        if (!result.isNull("winner") && !result.optBoolean("closed")) {
          p.edit().putBoolean("ending", true).commit();
          c.stopService(new Intent(c, TrackService.class));
        }
        if (last == 0 && !finish && result.isNull("winner")) return true;
        if (result.optBoolean("closed")) {
          q.getWritableDatabase().delete("events", "run=?", new String[] {String.valueOf(run)});
          p.edit().remove("run").remove("ending").apply();
          c.stopService(new Intent(c, TrackService.class));
          return true;
        }
      }
      return false;
    }
  }
}
