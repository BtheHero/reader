package com.ilyasbt.reader;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Message;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import android.provider.DocumentsContract;
import android.provider.Settings;
import android.provider.MediaStore;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.MimeTypeMap;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Reader for Android: the Reader website in a full-screen WebView, plus what a website can't do on its own:
 * blocking ads inside the embedded YouTube / X players, opening links in the right app, saving files,
 * fullscreen video, playing podcasts with the screen off, and the Music tab's folder (picked with Android's folder
 * picker, listed here, and each file served to the page at __music/?id=…, seeking included).
 */
public class MainActivity extends ComponentActivity {

    static final String HOME = "https://reader-359.pages.dev/";
    private static final String HOME_HOST = Uri.parse(HOME).getHost();

    private FrameLayout root;
    private WebView web;
    private ValueCallback<Uri[]> fileCallback;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private boolean askedForNotifications = false;
    /** BT Feeder is on screen (post alerts wait while it is) */
    static volatile boolean inFront = false;
    private TextToSpeech tts;
    private boolean ttsReady = false;
    private String ttsText, ttsLang;

    // The running screen, so the notification's buttons can reach the page's player
    private static WeakReference<MainActivity> current = new WeakReference<>(null);

    /** The in-app update's progress or outcome, for the page (window.ReaderUpdate in app.js) */
    static void updateStatus(String state, String detail) {
        MainActivity a = current.get();
        if (a == null) return;
        a.runOnUiThread(() -> a.web.evaluateJavascript("window.ReaderUpdate && window.ReaderUpdate.onStatus(" + JSONObject.quote(state) + "," + JSONObject.quote(detail) + ")", null));
    }

    private boolean installAfterPermission = false;

    // Download the new version and install it; first, once, Android's "allow installs from this app"
    private void startUpdate() {
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            installAfterPermission = true;
            updateStatus("permission", "");
            try {
                startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            } catch (ActivityNotFoundException e) {
                updateStatus("failed", "Allow BT Feeder to install apps in Android's settings");
            }
            return;
        }
        updateStatus("downloading", "0");
        io.execute(() -> {
            try {
                Updater.install(this, p -> updateStatus("downloading", String.valueOf(p)));
                updateStatus("installing", "");
            } catch (Exception e) {
                updateStatus("failed", String.valueOf(e.getMessage()));
            }
        });
    }

    @Override
    protected void onResume() {
        super.onResume();
        inFront = true;
        // Back from Android's "allow installs" screen
        if (installAfterPermission) {
            installAfterPermission = false;
            if (getPackageManager().canRequestPackageInstalls()) startUpdate();
            else updateStatus("cancelled", "");
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        inFront = false;
        AlertJob.prefs(this).edit().putLong("leftAt", System.currentTimeMillis()).apply();
    }

    // ---------- Opened from Android's Share menu, or from a post alert ----------

    /** An address shared to BT Feeder (Share → BT Feeder), or null */
    private static String sharedText(Intent i) {
        if (i == null || !Intent.ACTION_SEND.equals(i.getAction())) return null;
        String t = i.getStringExtra(Intent.EXTRA_TEXT);
        if (t == null) t = i.getStringExtra(Intent.EXTRA_SUBJECT);
        return t == null || t.trim().isEmpty() ? null : t.trim();
    }

    private static String startUrl(Intent i) {
        String shared = sharedText(i);
        if (shared != null) return HOME + "?follow=" + Uri.encode(shared);
        String open = i == null ? null : i.getStringExtra("open");
        if (open != null) return HOME + "?open=" + Uri.encode(open);
        return HOME;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String shared = sharedText(intent);
        String open = intent.getStringExtra("open");
        if (shared != null) web.evaluateJavascript("window.ReaderFollow && window.ReaderFollow(" + JSONObject.quote(shared) + ")", null);
        else if (open != null) web.evaluateJavascript("window.ReaderOpen && window.ReaderOpen(" + JSONObject.quote(open) + ")", null);
    }

    // ---------- Reading posts aloud (Android's text-to-speech) ----------

    private void speakNow(String text, String lang) {
        if (lang != null && !lang.isEmpty()) tts.setLanguage(Locale.forLanguageTag(lang));
        else tts.setLanguage(Locale.getDefault());
        // In pieces Android accepts, ending on a line or sentence where possible
        int max = Math.min(3000, TextToSpeech.getMaxSpeechInputLength() - 10);
        java.util.List<String> parts = new java.util.ArrayList<>();
        String rest = text;
        while (rest.length() > max) {
            int cut = rest.lastIndexOf('\n', max);
            if (cut < max / 2) cut = rest.lastIndexOf(". ", max) + 1;
            if (cut < max / 2) cut = max;
            parts.add(rest.substring(0, cut));
            rest = rest.substring(cut);
        }
        parts.add(rest);
        for (int k = 0; k < parts.size(); k++)
            tts.speak(parts.get(k), k == 0 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD, null, k == parts.size() - 1 ? "end" : "part" + k);
    }

    private void speechDone() {
        runOnUiThread(() -> web.evaluateJavascript("window.ReaderSpeak && window.ReaderSpeak.done()", null));
    }

    /** A notification / headphone button: tell Reader's podcast player (window.ReaderPod in app.js) */
    static void podcast(String command) {
        MainActivity a = current.get();
        if (a == null) return;
        a.runOnUiThread(() -> a.web.evaluateJavascript("window.ReaderPod && window.ReaderPod." + command + "()", null));
    }

    private final ActivityResultLauncher<String[]> pickFile = registerForActivityResult(
            new ActivityResultContracts.OpenDocument(), uri -> {
                if (fileCallback != null) fileCallback.onReceiveValue(uri != null ? new Uri[]{uri} : null);
                fileCallback = null;
            });

    private final ActivityResultLauncher<String> askNotifications = registerForActivityResult(
            new ActivityResultContracts.RequestPermission(), granted -> { });

    // ---------- Music folder ----------

    private static final Pattern AUDIO = Pattern.compile(".*\\.(mp3|m4a|m4b|mp4|aac|adts|flac|ogg|oga|opus|wav|wave|weba|webm|mka|wma|aif|aiff|aifc|caf|alac|3gp|amr|ape|wv|dsf|mpc)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern RANGE = Pattern.compile("bytes=(\\d*)-(\\d*)");
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private final ActivityResultLauncher<Uri> pickFolder = registerForActivityResult(
            new ActivityResultContracts.OpenDocumentTree(), uri -> {
                if (uri == null) { sendMusic("{\"cancelled\":true}"); return; }
                // Read, and write (songs from the Telegram bot are saved into the folder)
                try {
                    getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                } catch (SecurityException e) {
                    try { getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch (SecurityException e2) { /* still readable until the app closes */ }
                }
                Uri old = musicTree();
                if (old != null && !old.equals(uri)) {
                    releaseFolder(old);
                }
                prefs().edit().putString("musicTree", uri.toString()).apply();
                scanMusic();
            });

    private void releaseFolder(Uri tree) {
        try { getContentResolver().releasePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION); }
        catch (SecurityException e) {
            try { getContentResolver().releasePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch (SecurityException e2) { /* fine */ }
        }
    }

    /**
     * A song from the Telegram bot, downloaded straight into the music folder's "Telegram" folder. Answers
     * ReaderMusic.onSaved(id, { ok, id, path, name, size } | { error }); error "nowrite" when the folder was chosen
     * without write access (before this existed): the page keeps the song itself and asks to choose the folder again.
     */
    private void saveSong(String reqId, String url, String name) {
        io.execute(() -> {
            JSONObject res = new JSONObject();
            try {
                Uri tree = musicTree();
                if (tree == null) throw new IllegalStateException("No music folder");
                if (!url.startsWith("https://api.telegram.org/file/bot")) throw new IllegalArgumentException("Not a Telegram file");
                String rootId = DocumentsContract.getTreeDocumentId(tree);
                Uri dir = null;
                try (Cursor c = getContentResolver().query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, rootId),
                        new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
                    while (c != null && c.moveToNext()) {
                        if ("Telegram".equals(c.getString(1)) && DocumentsContract.Document.MIME_TYPE_DIR.equals(c.getString(2))) { dir = DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0)); break; }
                    }
                }
                Uri doc;
                try {
                    if (dir == null) dir = DocumentsContract.createDocument(getContentResolver(), DocumentsContract.buildDocumentUriUsingTree(tree, rootId), DocumentsContract.Document.MIME_TYPE_DIR, "Telegram");
                    String ext = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT) : "";
                    String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                    doc = dir == null ? null : DocumentsContract.createDocument(getContentResolver(), dir, mime != null ? mime : "audio/mpeg", name);
                } catch (SecurityException e) {
                    doc = null;
                    res.put("error", "nowrite");
                }
                if (doc == null) {
                    if (!res.has("error")) res.put("error", "Couldn't create the file");
                } else {
                    long size = 0;
                    java.net.HttpURLConnection http = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                    http.setConnectTimeout(15000);
                    http.setReadTimeout(30000);
                    try (InputStream in = http.getInputStream(); OutputStream out = getContentResolver().openOutputStream(doc)) {
                        if (out == null) throw new IOException("Couldn't write the file");
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) { out.write(buf, 0, n); size += n; }
                    } catch (IOException e) {
                        try { DocumentsContract.deleteDocument(getContentResolver(), doc); } catch (Exception e2) { /* fine */ }
                        throw e;
                    } finally {
                        http.disconnect();
                    }
                    String shown = name;
                    try (Cursor c = getContentResolver().query(doc, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                        if (c != null && c.moveToFirst() && c.getString(0) != null) shown = c.getString(0);
                    }
                    res.put("ok", true);
                    res.put("id", DocumentsContract.getDocumentId(doc));
                    res.put("path", "Telegram/" + shown);
                    res.put("name", shown);
                    res.put("size", size);
                }
            } catch (Exception e) {
                try { res.put("error", String.valueOf(e.getMessage())); } catch (Exception e2) { /* fine */ }
            }
            String json = res.toString();
            runOnUiThread(() -> web.evaluateJavascript("window.ReaderMusic && window.ReaderMusic.onSaved && window.ReaderMusic.onSaved("
                    + JSONObject.quote(reqId) + "," + JSONObject.quote(json) + ")", null));
        });
    }

    private SharedPreferences prefs() { return getSharedPreferences("reader", MODE_PRIVATE); }

    private Uri musicTree() {
        String t = prefs().getString("musicTree", null);
        return t == null ? null : Uri.parse(t);
    }

    private void sendMusic(String json) {
        runOnUiThread(() -> web.evaluateJavascript("window.ReaderMusic && window.ReaderMusic.onScan(" + JSONObject.quote(json) + ")", null));
    }

    /** Every music file in the folder and its subfolders: id (Android's document id), path in the folder, name, size, date */
    private void scanMusic() {
        Uri tree = musicTree();
        if (tree == null) { sendMusic("{\"error\":\"none\"}"); return; }
        io.execute(() -> {
            try {
                String rootId = DocumentsContract.getTreeDocumentId(tree);
                String folder = "Music";
                try (Cursor c = getContentResolver().query(DocumentsContract.buildDocumentUriUsingTree(tree, rootId),
                        new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                    if (c != null && c.moveToFirst() && c.getString(0) != null) folder = c.getString(0);
                }
                JSONArray files = new JSONArray();
                ArrayDeque<String[]> todo = new ArrayDeque<>();
                todo.add(new String[]{rootId, ""});
                String[] cols = {DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                        DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED};
                while (!todo.isEmpty() && files.length() < 50000) {
                    String[] dir = todo.poll();
                    try (Cursor c = getContentResolver().query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, dir[0]), cols, null, null, null)) {
                        while (c != null && c.moveToNext()) {
                            String id = c.getString(0), name = c.getString(1), mime = c.getString(2);
                            if (id == null || name == null || name.startsWith(".")) continue;
                            if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) { todo.add(new String[]{id, dir[1] + name + "/"}); continue; }
                            if (!AUDIO.matcher(name).matches()) continue;
                            JSONObject o = new JSONObject();
                            o.put("id", id);
                            o.put("path", dir[1] + name);
                            o.put("name", name);
                            o.put("size", c.isNull(3) ? 0 : c.getLong(3));
                            o.put("mtime", c.isNull(4) ? 0 : c.getLong(4));
                            files.put(o);
                        }
                    }
                }
                JSONObject out = new JSONObject();
                out.put("folder", folder);
                out.put("files", files);
                sendMusic(out.toString());
            } catch (SecurityException e) {
                sendMusic("{\"error\":\"BT Feeder can't open that folder any more. Choose it again.\"}");
            } catch (Exception e) {
                sendMusic("{\"error\":" + JSONObject.quote(String.valueOf(e.getMessage())) + "}");
            }
        });
    }

    /** One music file for the page, from the chosen folder only; a Range request gets just that part (for seeking) */
    private WebResourceResponse musicFile(WebResourceRequest request) {
        Uri tree = musicTree();
        String id = request.getUrl().getQueryParameter("id");
        if (tree == null || id == null) return status(404, "Not Found");
        try {
            Uri doc = DocumentsContract.buildDocumentUriUsingTree(tree, id);
            AssetFileDescriptor afd = getContentResolver().openAssetFileDescriptor(doc, "r");
            if (afd == null) return status(404, "Not Found");
            FileInputStream in = afd.createInputStream();
            long length = afd.getLength();
            if (length < 0) length = in.getChannel().size();
            long start = 0, end = length - 1;
            boolean partial = false;
            String range = null;
            for (Map.Entry<String, String> h : request.getRequestHeaders().entrySet()) if ("range".equalsIgnoreCase(h.getKey())) range = h.getValue();
            if (range != null) {
                Matcher m = RANGE.matcher(range.trim());
                if (m.matches() && (!m.group(1).isEmpty() || !m.group(2).isEmpty())) {
                    if (m.group(1).isEmpty()) start = Math.max(0, length - Long.parseLong(m.group(2)));
                    else { start = Long.parseLong(m.group(1)); if (!m.group(2).isEmpty()) end = Math.min(end, Long.parseLong(m.group(2))); }
                    partial = true;
                }
            }
            if (start >= length || start > end) { in.close(); afd.close(); return status(416, "Range Not Satisfiable"); }
            if (start > 0) in.getChannel().position(afd.getStartOffset() + start);
            Map<String, String> headers = new HashMap<>();
            headers.put("Accept-Ranges", "bytes");
            headers.put("Content-Length", String.valueOf(end - start + 1));
            headers.put("Cache-Control", "no-store");
            if (partial) headers.put("Content-Range", "bytes " + start + "-" + end + "/" + length);
            String mime = getContentResolver().getType(doc);
            if (mime == null || !mime.startsWith("audio/")) {
                String ext = id.contains(".") ? id.substring(id.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT) : "";
                String guess = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                mime = guess != null ? guess : "application/octet-stream";
            }
            return new WebResourceResponse(mime, null, partial ? 206 : 200, partial ? "Partial Content" : "OK", headers, new Part(in, end - start + 1, afd));
        } catch (SecurityException | IllegalArgumentException e) {
            return status(403, "Forbidden");
        } catch (Exception e) {
            return status(404, "Not Found");
        }
    }

    private static WebResourceResponse status(int code, String reason) {
        return new WebResourceResponse("text/plain", "utf-8", code, reason, Collections.<String, String>emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    /** At most n bytes of a file; closing it closes the file */
    private static final class Part extends FilterInputStream {
        private long left;
        private final AssetFileDescriptor afd;
        Part(InputStream in, long n, AssetFileDescriptor afd) { super(in); left = n; this.afd = afd; }
        @Override public int read() throws IOException { if (left <= 0) return -1; int b = super.read(); if (b >= 0) left--; return b; }
        @Override public int read(byte[] b, int off, int len) throws IOException {
            if (left <= 0) return -1;
            int n = super.read(b, off, (int) Math.min(len, left));
            if (n > 0) left -= n;
            return n;
        }
        @Override public long skip(long n) throws IOException { long s = super.skip(Math.min(n, left)); left -= s; return s; }
        @Override public int available() throws IOException { return (int) Math.min(super.available(), left); }
        @Override public void close() throws IOException { super.close(); afd.close(); }
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        // Draw behind the system bars and pad the page by their size, so nothing hides under them
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        root = new FrameLayout(this);
        root.setBackgroundColor(ContextCompat.getColor(this, R.color.bg));
        current = new WeakReference<>(this);
        // Keeps telling the page it's visible, so players don't pause with the screen off
        web = new ReaderWebView(this);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setUserAgentString(s.getUserAgentString() + " ReaderApp/1");
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, true);
        web.addJavascriptInterface(new Bridge(), "ReaderApp");
        web.setWebViewClient(new Client());
        web.setWebChromeClient(new Chrome());

        // Back: leave fullscreen, then let Reader close what's open (its overlays use browser history), then exit
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (fullscreenView != null) {
                    if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
                } else if (web.canGoBack()) {
                    web.goBack();
                } else {
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                }
            }
        });

        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else web.loadUrl(startUrl(getIntent()));
        AlertJob.schedule(this);
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    // Deliberately no web.onPause() in onPause: that would stop audio when the screen turns off
    @Override
    protected void onDestroy() {
        stopService(new Intent(this, PlaybackService.class));
        if (tts != null) tts.shutdown();
        io.shutdown();
        web.destroy();
        super.onDestroy();
    }

    private void openExternally(Uri uri) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, "No app can open this link", Toast.LENGTH_SHORT).show();
        }
    }

    private class Client extends WebViewClient {
        private final byte[] empty = new byte[0];

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri u = request.getUrl();
            if (HOME_HOST.equals(u.getHost()) && u.getPath() != null && u.getPath().endsWith("/__music/")) return musicFile(request);
            if (!AdBlock.blocked(u)) return null;
            return new WebResourceResponse("text/plain", "utf-8", 204, "No Content",
                    Collections.<String, String>emptyMap(), new ByteArrayInputStream(empty));
        }

        // Reader's own pages stay in the app; any other page opens in its app (YouTube, X…) or the browser
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame()) return false;
            if (HOME_HOST.equals(request.getUrl().getHost())) return false;
            openExternally(request.getUrl());
            return true;
        }
    }

    private class Chrome extends WebChromeClient {
        // Links that open a new window (target="_blank") go to their app or the browser
        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            WebView catcher = new WebView(MainActivity.this);
            catcher.setWebViewClient(new WebViewClient() {
                @Override
                public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                    openExternally(r.getUrl());
                    v.destroy();
                    return true;
                }
            });
            ((WebView.WebViewTransport) resultMsg.obj).setWebView(catcher);
            resultMsg.sendToTarget();
            return true;
        }

        // OPML import
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            pickFile.launch(new String[]{"*/*"});
            return true;
        }

        // Fullscreen video
        @Override
        public void onShowCustomView(View view, CustomViewCallback callback) {
            if (fullscreenView != null) { callback.onCustomViewHidden(); return; }
            fullscreenView = view;
            fullscreenCallback = callback;
            view.setBackgroundColor(Color.BLACK);
            root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            web.setVisibility(View.GONE);
            // Fullscreen video turns sideways by default (either landscape, by the sensor); a portrait video asks
            // for portrait through the bridge (videoOrientation) once the page knows its size
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            WindowInsetsControllerCompat c = new WindowInsetsControllerCompat(getWindow(), root);
            c.hide(WindowInsetsCompat.Type.systemBars());
            c.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
        }

        @Override
        public void onHideCustomView() {
            if (fullscreenView != null) root.removeView(fullscreenView);
            fullscreenView = null;
            fullscreenCallback = null;
            web.setVisibility(View.VISIBLE);
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
            new WindowInsetsControllerCompat(getWindow(), root).show(WindowInsetsCompat.Type.systemBars());
        }
    }

    /** What Reader's page can ask the app to do (window.ReaderApp in app.js) */
    private class Bridge {
        @JavascriptInterface
        public void saveFile(String name, String mime, String text) {
            runOnUiThread(() -> {
                try {
                    saveToDownloads(name, mime, text);
                    Toast.makeText(MainActivity.this, "Saved " + name + " to Downloads", Toast.LENGTH_SHORT).show();
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "Couldn't save the file", Toast.LENGTH_SHORT).show();
                }
            });
        }

        /**
         * The podcast player changed: open (with the episode, playing or paused) shows the media notification and
         * keeps Reader running in the background; closed removes it.
         */
        @JavascriptInterface
        public void mediaState(boolean active, boolean playing, String title, String subtitle) {
            runOnUiThread(() -> {
                Intent intent = new Intent(MainActivity.this, PlaybackService.class);
                if (!active) { stopService(intent); return; }
                if (Build.VERSION.SDK_INT >= 33 && !askedForNotifications
                        && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    askedForNotifications = true;
                    askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS);
                }
                intent.putExtra(PlaybackService.EXTRA_ACTIVE, true).putExtra(PlaybackService.EXTRA_PLAYING, playing)
                        .putExtra(PlaybackService.EXTRA_TITLE, title).putExtra(PlaybackService.EXTRA_SUBTITLE, subtitle);
                ContextCompat.startForegroundService(MainActivity.this, intent);
            });
        }

        /** Like mediaState; kind "music" gives the notification previous / next buttons instead of back 15 s / forward 30 s */
        @JavascriptInterface
        public void mediaState2(boolean active, boolean playing, String title, String subtitle, String kind) {
            runOnUiThread(() -> {
                Intent intent = new Intent(MainActivity.this, PlaybackService.class);
                if (!active) { stopService(intent); return; }
                if (Build.VERSION.SDK_INT >= 33 && !askedForNotifications
                        && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    askedForNotifications = true;
                    askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS);
                }
                intent.putExtra(PlaybackService.EXTRA_ACTIVE, true).putExtra(PlaybackService.EXTRA_PLAYING, playing)
                        .putExtra(PlaybackService.EXTRA_TITLE, title).putExtra(PlaybackService.EXTRA_SUBTITLE, subtitle)
                        .putExtra(PlaybackService.EXTRA_MUSIC, "music".equals(kind));
                ContextCompat.startForegroundService(MainActivity.this, intent);
            });
        }

        /** The screen stays on only while the page asks (a video you're watching), never for podcasts or music */
        @JavascriptInterface
        public void keepAwake(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        /** Music tab: choose the music folder (Android's folder picker); the files come back through ReaderMusic.onScan */
        /** A fullscreen video's shape: "portrait" for a vertical one, anything else for landscape */
        @JavascriptInterface
        public void videoOrientation(String shape) {
            runOnUiThread(() -> {
                if (fullscreenView == null) return;
                setRequestedOrientation("portrait".equals(shape)
                        ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
                        : ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            });
        }

        @JavascriptInterface
        public void musicPick() {
            runOnUiThread(() -> {
                try { pickFolder.launch(null); } catch (ActivityNotFoundException e) { Toast.makeText(MainActivity.this, "No folder picker on this device", Toast.LENGTH_SHORT).show(); }
            });
        }

        /** Music tab: list the chosen folder again (new and removed songs) */
        @JavascriptInterface
        public void musicScan() {
            scanMusic();
        }

        /** This app's build number (the GitHub Actions run that built it) */
        @JavascriptInterface
        public long appBuild() {
            return Updater.installedBuild(MainActivity.this);
        }

        /** Is a newer build published? Answers through ReaderUpdate.onCheck(installed, latest) (latest -1: couldn't check) */
        @JavascriptInterface
        public void checkUpdate() {
            io.execute(() -> {
                long latest;
                try { latest = Updater.latestBuild(); } catch (Exception e) { latest = -1; }
                long mine = Updater.installedBuild(MainActivity.this), l = latest;
                runOnUiThread(() -> web.evaluateJavascript("window.ReaderUpdate && window.ReaderUpdate.onCheck(" + mine + "," + l + ")", null));
            });
        }

        /** Download and install the newest build (progress through ReaderUpdate.onStatus) */
        @JavascriptInterface
        public void installUpdate() {
            runOnUiThread(MainActivity.this::startUpdate);
        }

        /** Music tab: save a song from the Telegram bot into the music folder (answers ReaderMusic.onSaved) */
        @JavascriptInterface
        public void musicSave(String reqId, String url, String name) {
            saveSong(reqId, url, name);
        }

        /** Music tab: forget the folder */
        @JavascriptInterface
        public void musicForget() {
            Uri old = musicTree();
            if (old != null) releaseFolder(old);
            prefs().edit().remove("musicTree").apply();
        }

        /** Post alerts: the feeds to watch, as JSON [{ id, url, title }] */
        @JavascriptInterface
        public void setAlerts(String json) {
            AlertJob.prefs(MainActivity.this).edit().putString("alerts", json == null ? "[]" : json).apply();
            AlertJob.schedule(MainActivity.this);
            boolean any = json != null && json.length() > 2;
            runOnUiThread(() -> {
                if (any && Build.VERSION.SDK_INT >= 33 && !askedForNotifications
                        && ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    askedForNotifications = true;
                    askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS);
                }
            });
        }

        /** Read a post aloud; window.ReaderSpeak.done() when it's finished */
        @JavascriptInterface
        public void speak(String text, String lang) {
            runOnUiThread(() -> {
                ttsText = text; ttsLang = lang;
                if (tts == null) {
                    tts = new TextToSpeech(MainActivity.this, status -> {
                        ttsReady = status == TextToSpeech.SUCCESS;
                        if (!ttsReady) { speechDone(); return; }
                        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                            @Override public void onStart(String id) { }
                            @Override public void onDone(String id) { if ("end".equals(id)) speechDone(); }
                            @Override public void onError(String id) { speechDone(); }
                        });
                        if (ttsText != null) speakNow(ttsText, ttsLang);
                    });
                } else if (ttsReady) speakNow(text, lang);
            });
        }

        @JavascriptInterface
        public void stopSpeaking() {
            runOnUiThread(() -> { ttsText = null; if (tts != null) tts.stop(); });
        }

        /** Share a picture made by the page (a song card): saved to Pictures/BT Feeder, then Android's Share menu */
        @JavascriptInterface
        public void shareImage(String base64, String text) {
            io.execute(() -> {
                try {
                    if (Build.VERSION.SDK_INT < 29) throw new IllegalStateException("needs Android 10");
                    byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.DISPLAY_NAME, "bt-feeder-" + System.currentTimeMillis() + ".png");
                    values.put(MediaStore.MediaColumns.MIME_TYPE, "image/png");
                    values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/BT Feeder");
                    Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IllegalStateException("no uri");
                    try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                        if (out == null) throw new IllegalStateException("no stream");
                        out.write(bytes);
                    }
                    Intent send = new Intent(Intent.ACTION_SEND).setType("image/png")
                            .putExtra(Intent.EXTRA_STREAM, uri).putExtra(Intent.EXTRA_TEXT, text)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    runOnUiThread(() -> startActivity(Intent.createChooser(send, "Share song")));
                } catch (Exception e) {
                    runOnUiThread(() -> Toast.makeText(MainActivity.this, Build.VERSION.SDK_INT < 29 ? "Sharing song cards needs Android 10 or newer" : "Couldn't share the card", Toast.LENGTH_SHORT).show());
                }
            });
        }

        /** Older pages: playing = shown, stopped = removed */
        @JavascriptInterface
        public void setPlaying(boolean playing, String title, String subtitle) {
            mediaState(playing, playing, title, subtitle);
        }
    }

    private void saveToDownloads(String name, String mime, String text) throws Exception {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, mime);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) throw new IllegalStateException("no uri");
            try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                if (out == null) throw new IllegalStateException("no stream");
                out.write(bytes);
            }
        } else {
            File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (dir == null) dir = getFilesDir();
            try (FileOutputStream out = new FileOutputStream(new File(dir, name))) {
                out.write(bytes);
            }
        }
    }
}
