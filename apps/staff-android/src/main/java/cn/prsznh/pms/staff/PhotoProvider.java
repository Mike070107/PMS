package cn.prsznh.pms.staff;

import android.content.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.*;
import java.io.*;

public class PhotoProvider extends ContentProvider {
  public boolean onCreate() {
    return true;
  }

  public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
    if (!"/capture.jpg".equals(uri.getPath())) throw new FileNotFoundException();
    return ParcelFileDescriptor.open(
        new File(getContext().getCacheDir(), "capture.jpg"), ParcelFileDescriptor.parseMode(mode));
  }

  public String getType(Uri u) {
    return "image/jpeg";
  }

  public Cursor query(Uri u, String[] a, String b, String[] c, String d) {
    return null;
  }

  public Uri insert(Uri u, ContentValues v) {
    throw new UnsupportedOperationException();
  }

  public int delete(Uri u, String s, String[] a) {
    throw new UnsupportedOperationException();
  }

  public int update(Uri u, ContentValues v, String s, String[] a) {
    throw new UnsupportedOperationException();
  }
}
