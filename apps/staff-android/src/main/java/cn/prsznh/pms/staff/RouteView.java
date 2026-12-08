package cn.prsznh.pms.staff;

import android.content.Context;
import android.graphics.*;
import android.view.View;
import org.json.*;

/** Plan and observed GPS share WGS84. Missing sections are separate paths. */
final class RouteView extends View {
  private final JSONArray route, points, segments;
  private final Paint pen = new Paint(Paint.ANTI_ALIAS_FLAG);

  RouteView(Context c, JSONArray route, JSONArray points, JSONArray segments) {
    super(c);
    this.route = route;
    this.points = points;
    this.segments = segments;
    setContentDescription("计划路线、任务点和已走轨迹");
  }

  protected void onDraw(Canvas c) {
    c.drawColor(0xffeaf1ea);
    if (route.length() == 0) return;
    double minX = 181, maxX = -181, minY = 91, maxY = -91;
    for (int i = 0; i < route.length(); i++) {
      JSONObject p = route.optJSONObject(i);
      minX = Math.min(minX, p.optDouble("lng"));
      maxX = Math.max(maxX, p.optDouble("lng"));
      minY = Math.min(minY, p.optDouble("lat"));
      maxY = Math.max(maxY, p.optDouble("lat"));
    }
    double ratio = Math.cos((minY + maxY) * Math.PI / 360),
        scale =
            Math.min(
                (getWidth() - 60) / Math.max(.0001, (maxX - minX) * ratio),
                (getHeight() - 60) / Math.max(.0001, maxY - minY));
    double ox = (maxX + minX) / 2, oy = (maxY + minY) / 2;
    drawLine(c, route, ox, oy, ratio, scale, 0xffb7851d, true);
    for (int s = 0; s < segments.length(); s++)
      drawLine(c, segments.optJSONArray(s), ox, oy, ratio, scale, 0xff117a55, false);
    for (int i = 0; i < points.length(); i++) {
      JSONObject v = route.optJSONObject(points.optJSONObject(i).optInt("vertex"));
      if (v == null) continue;
      float x = (float) ((v.optDouble("lng") - ox) * ratio * scale + getWidth() / 2.),
          y = (float) ((oy - v.optDouble("lat")) * scale + getHeight() / 2.);
      pen.setStyle(Paint.Style.FILL);
      pen.setColor(0xff124c39);
      c.drawCircle(x, y, 15, pen);
      pen.setColor(-1);
      pen.setTextSize(20);
      pen.setTextAlign(Paint.Align.CENTER);
      c.drawText("" + (i + 1), x, y + 7, pen);
    }
  }

  void drawLine(
      Canvas c,
      JSONArray line,
      double ox,
      double oy,
      double ratio,
      double scale,
      int color,
      boolean dashed) {
    if (line == null) return;
    Path path = new Path();
    for (int i = 0; i < line.length(); i++) {
      JSONObject p = line.optJSONObject(i);
      float x = (float) ((p.optDouble("lng") - ox) * ratio * scale + getWidth() / 2.),
          y = (float) ((oy - p.optDouble("lat")) * scale + getHeight() / 2.);
      if (i == 0) path.moveTo(x, y);
      else path.lineTo(x, y);
    }
    pen.setColor(color);
    pen.setStrokeWidth(5);
    pen.setStyle(Paint.Style.STROKE);
    pen.setPathEffect(dashed ? new DashPathEffect(new float[] {12, 6}, 0) : null);
    c.drawPath(path, pen);
    pen.setPathEffect(null);
  }
}
