package com.ilyasbt.reader;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.OffsetDateTime;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Post alerts: about every 15 minutes (whenever Android lets it run, the app closed included), fetch the feeds the
 * page asked to watch (through BT Feeder's own feed fetcher) and post a notification for each feed with new posts.
 * The page sends the list with ReaderApp.setAlerts(); a post counts as new when its id wasn't there last time.
 */
public class AlertJob extends JobService {

    static final int JOB_ID = 4711;
    private static final String CHANNEL = "posts";
    private static final int BATCH = 40;   // under the fetcher's 45 per call

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("reader", Context.MODE_PRIVATE); }

    /** Watch (or stop watching) after the page changed the list */
    static void schedule(Context c) {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        if (js == null) return;
        boolean any;
        try { any = new JSONArray(prefs(c).getString("alerts", "[]")).length() > 0; } catch (JSONException e) { any = false; }
        if (!any) { js.cancel(JOB_ID); return; }
        if (js.getPendingJob(JOB_ID) != null) return;
        JobInfo job = new JobInfo.Builder(JOB_ID, new ComponentName(c, AlertJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPeriodic(15 * 60 * 1000L)
                .setPersisted(true)
                .build();
        js.schedule(job);
    }

    private Thread worker;

    @Override
    public boolean onStartJob(JobParameters params) {
        worker = new Thread(() -> {
            try { check(this); } catch (Exception e) { /* next time */ }
            jobFinished(params, false);
        });
        worker.start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        if (worker != null) worker.interrupt();
        return true;
    }

    static void check(Context c) throws Exception {
        SharedPreferences p = prefs(c);
        JSONArray feeds = new JSONArray(p.getString("alerts", "[]"));
        // While BT Feeder is on screen it shows new posts itself
        if (feeds.length() == 0 || MainActivity.inFront) return;
        for (int start = 0; start < feeds.length(); start += BATCH) {
            JSONArray urls = new JSONArray();
            int end = Math.min(feeds.length(), start + BATCH);
            for (int i = start; i < end; i++) urls.put(feeds.getJSONObject(i).getString("url"));
            JSONArray results = post(urls);
            for (int i = start; i < end; i++) {
                JSONObject r = results.optJSONObject(i - start);
                if (r == null || !r.optBoolean("ok")) continue;
                JSONObject feed = feeds.getJSONObject(i);
                compare(c, p, feed, posts(r.optString("body")));
            }
        }
    }

    private static JSONArray post(JSONArray urls) throws Exception {
        HttpURLConnection con = (HttpURLConnection) new URL(MainActivity.HOME + "fetch").openConnection();
        try {
            con.setRequestMethod("POST");
            con.setDoOutput(true);
            con.setConnectTimeout(15000);
            con.setReadTimeout(40000);
            con.setRequestProperty("Content-Type", "application/json");
            try (OutputStream out = con.getOutputStream()) {
                out.write(new JSONObject().put("urls", urls).toString().getBytes(StandardCharsets.UTF_8));
            }
            if (con.getResponseCode() != 200) throw new IllegalStateException("fetcher " + con.getResponseCode());
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            try (InputStream in = con.getInputStream()) {
                byte[] b = new byte[16384];
                int n;
                while ((n = in.read(b)) > 0) buf.write(b, 0, n);
            }
            return new JSONObject(buf.toString("UTF-8")).getJSONArray("results");
        } finally {
            con.disconnect();
        }
    }

    // ---------- A feed's posts (RSS, Atom or JSON Feed): [id, title], newest first as the feed lists them ----------

    private static final Pattern ENTRY = Pattern.compile("<(item|entry)[\\s>][\\s\\S]*?</\\1>", Pattern.CASE_INSENSITIVE);
    private static final Pattern GUID = Pattern.compile("<(guid|id)[^>]*>([\\s\\S]*?)</\\1>", Pattern.CASE_INSENSITIVE);
    private static final Pattern LINK_TEXT = Pattern.compile("<link[^>]*>([^<]+)</link>", Pattern.CASE_INSENSITIVE);
    private static final Pattern LINK_HREF = Pattern.compile("<link[^>]*href=[\"']([^\"']+)", Pattern.CASE_INSENSITIVE);
    private static final Pattern TITLE = Pattern.compile("<title[^>]*>([\\s\\S]*?)</title>", Pattern.CASE_INSENSITIVE);
    private static final Pattern DATE = Pattern.compile("<(pubDate|published|updated|dc:date)[^>]*>([\\s\\S]*?)</\\1>", Pattern.CASE_INSENSITIVE);

    /** A post's date in milliseconds, 0 when unknown */
    static long date(String s) {
        if (s == null || s.isEmpty()) return 0;
        try { return ZonedDateTime.parse(s, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli(); } catch (Exception e) { /* next */ }
        try { return OffsetDateTime.parse(s).toInstant().toEpochMilli(); } catch (Exception e) { /* unknown */ }
        return 0;
    }

    static List<String[]> posts(String body) {   // [id, title, date]
        List<String[]> out = new ArrayList<>();
        if (body == null) return out;
        String t = body.trim();
        if (t.startsWith("{")) {
            try {
                JSONArray items = new JSONObject(t).optJSONArray("items");
                for (int i = 0; items != null && i < items.length(); i++) {
                    JSONObject it = items.getJSONObject(i);
                    String id = it.optString("id", it.optString("url", ""));
                    if (!id.isEmpty()) out.add(new String[]{id, it.optString("title", it.optString("content_text", "")), it.optString("date_published", "")});
                }
            } catch (JSONException e) { /* not a feed */ }
            return out;
        }
        Matcher m = ENTRY.matcher(t);
        while (m.find() && out.size() < 100) {
            String e = m.group();
            String id = first(GUID, e, 2);
            if (id.isEmpty()) id = first(LINK_TEXT, e, 1);
            if (id.isEmpty()) id = first(LINK_HREF, e, 1);
            if (!id.isEmpty()) out.add(new String[]{id, first(TITLE, e, 1), first(DATE, e, 2)});
        }
        return out;
    }

    private static String first(Pattern p, String s, int group) {
        Matcher m = p.matcher(s);
        if (!m.find()) return "";
        return clean(m.group(group));
    }

    private static String clean(String s) {
        s = s.replaceAll("(?s)<!\\[CDATA\\[(.*?)]]>", "$1").replaceAll("<[^>]+>", " ");
        s = s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&#39;", "'").replace("&apos;", "'").replace("&nbsp;", " ").replace("&amp;", "&");
        return s.replaceAll("\\s+", " ").trim();
    }

    // ---------- New since last time: a notification ----------

    private static void compare(Context c, SharedPreferences p, JSONObject feed, List<String[]> posts) {
        if (posts.isEmpty()) return;
        String id = feed.optString("id");
        String key = "seen:" + id;
        boolean first = !p.contains(key);
        // Posts from before you last left the app: you've likely seen them there
        long left = p.getLong("leftAt", 0);
        Set<String> seen = new HashSet<>(Arrays.asList(p.getString(key, "").split("\n")));
        List<String[]> fresh = new ArrayList<>();
        StringBuilder now = new StringBuilder();
        for (String[] post : posts) {
            long d = date(post[2]);
            if (!seen.contains(post[0]) && (d == 0 || d > left)) fresh.add(post);
            if (now.length() > 0) now.append('\n');
            now.append(post[0].replace('\n', ' '));
        }
        // Also keep what was seen before (a post that drops off the feed and comes back isn't new)
        for (String s : seen) if (!s.isEmpty() && now.length() < 60000) now.append('\n').append(s);
        p.edit().putString(key, now.toString()).apply();
        // The first check only learns what's there
        if (!first && !fresh.isEmpty()) notify(c, feed, fresh);
    }

    private static void notify(Context c, JSONObject feed, List<String[]> fresh) {
        if (Build.VERSION.SDK_INT >= 33 && c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return;
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (nm == null) return;
        if (nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "New posts", NotificationManager.IMPORTANCE_DEFAULT);
            ch.setDescription("Alerts for the feeds you chose in BT Feeder");
            nm.createNotificationChannel(ch);
        }
        String id = feed.optString("id");
        String title = feed.optString("title", "BT Feeder");
        String newest = fresh.get(0)[1].isEmpty() ? "New post" : fresh.get(0)[1];
        Intent open = new Intent(c, MainActivity.class)
                .setAction(Intent.ACTION_VIEW)
                .putExtra("open", "feed:" + id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(c, id.hashCode(), open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder b = new Notification.Builder(c, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_more)
                .setContentTitle(title)
                .setContentText(newest)
                .setContentIntent(tap)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_SOCIAL);
        if (fresh.size() > 1) {
            Notification.InboxStyle style = new Notification.InboxStyle();
            for (int i = 0; i < Math.min(5, fresh.size()); i++) style.addLine(fresh.get(i)[1]);
            if (fresh.size() > 5) style.setSummaryText("+" + (fresh.size() - 5) + " more");
            b.setStyle(style).setNumber(fresh.size()).setSubText(fresh.size() + " new posts");
        }
        nm.notify(id.hashCode(), b.build());
    }
}
