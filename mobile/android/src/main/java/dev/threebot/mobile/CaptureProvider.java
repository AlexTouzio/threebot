package dev.threebot.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.util.List;

/**
 * Hands the camera app one file to write a photo into, for a page's {@code capture} file input. Only
 * {@code cache/capture/photo-<n>.jpg} is reachable, it is not exported, and access is granted per
 * capture through the intent. This avoids the CAMERA permission and keeps photos out of the gallery.
 */
public final class CaptureProvider extends ContentProvider {
    static final String DIR = "capture";
    private static final long MAX_AGE_MS = 24L * 60 * 60 * 1000;

    static Uri uri(Context context, String name) {
        return new Uri.Builder().scheme("content").authority(context.getPackageName() + ".capture").appendPath(name).build();
    }

    static File directory(Context context) { return new File(context.getCacheDir(), DIR); }

    /** Removes photos from earlier captures that are old enough to have been uploaded or abandoned. */
    static void prune(Context context) {
        File[] files = directory(context).listFiles();
        if (files == null) return;
        long now = System.currentTimeMillis();
        for (File file : files) if (now - file.lastModified() > MAX_AGE_MS && !file.delete()) file.deleteOnExit();
    }

    private File file(Uri uri) throws FileNotFoundException {
        List<String> path = uri.getPathSegments();
        if (getContext() == null || path.size() != 1 || !path.get(0).matches("photo-[0-9]{1,19}\\.jpg")) throw new FileNotFoundException();
        return new File(directory(getContext()), path.get(0));
    }

    @Override public boolean onCreate() { return true; }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = file(uri);
        File parent = file.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs()) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode));
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        File file;
        try { file = file(uri); } catch (FileNotFoundException missing) { return null; }
        String[] columns = projection != null ? projection : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns, 1);
        Object[] row = new Object[columns.length];
        for (int i = 0; i < columns.length; i++) {
            if (OpenableColumns.DISPLAY_NAME.equals(columns[i])) row[i] = file.getName();
            else if (OpenableColumns.SIZE.equals(columns[i])) row[i] = file.length();
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override public String getType(Uri uri) { return "image/jpeg"; }
    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
    @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
}
