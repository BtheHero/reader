# BT Feeder

A simple, private RSS / Atom / JSON Feed reader with a social-style timeline, hosted on Cloudflare Pages.
It has no build step: plain HTML, CSS and JavaScript, plus a few Pages Functions (`functions/fetch.js` for feeds, `functions/og.js` for article pictures, and others).

## Deploying

Cloudflare dashboard → Workers & Pages → Create → Pages → Connect to Git → this repository.
Production branch `main`, framework preset **None**, build command and output directory **empty**.
Every push to `main` deploys. The feed fetcher is served at `/fetch` next to the app.

## Layout

A flat, social-style timeline: each post is the account's picture with its name, @handle (or site) and time, the text,
then pictures, a video, a poll or a quote, with a thin line between posts. A blue dot marks a new post. Under it: star,
read later, share, and **⋯** for everything else. One blue, white or near-black behind it (Settings → Theme, or You →
Look). Tapping a post opens it over the timeline; Back returns to the same place. Videos play right in the timeline.

### Tabs

On phones, five tabs at the bottom; on wider screens the same places are in the sidebar.

- **Home:** everything, with a tab per group at the top (a dot on those with new posts). Settings → Reading → "Groups
  on Home", or You → Groups, chooses which groups get one (all of them until you choose). The choice syncs. The bell
  sets post alerts, + follows a feed.
- **Explore:** search every post and account you have, Today, the accounts with new posts, saved searches, and
  suggested feeds by topic.
- **✓✓** marks everything in the current view as read and clears it from the timeline (in Podcasts: marks the episodes
  played), with Undo. In Music it shuffles your songs. Refreshing is pull-down (or keep scrolling up at the top; `r` on
  a keyboard).
- **Listen:** Podcasts and Music, side by side.
- **You:** your account, Starred, Read later, Highlights and notes, Groups, the accounts you follow, Look, Settings.

**Swipe left or right** to swap between the tabs at the top: All and your groups on Home, Podcasts and Music in Listen,
Posts, Pictures and Videos on an account's page (`←` and `→` on a keyboard, on Home and account pages). Each Home tab
stays where you left it. A swipe that starts at the very edge of the screen is the phone's own Back, rows that scroll
sideways still scroll, and swiping an episode still removes it.

### ⋯ on a post

Listen, Translate, Show the full article, Highlight or add a note, **Who else posted about this**, alerts from the
account, Hide this account for a while, Mark as read / unread, and Open on its site. An open post's ⋯ has the same.

- **Who else posted about this** lists posts of other accounts within three days that link to the same page, are about
  the same X post, or share enough of the words that are rare in those days' posts (`whoElse` in `js/app.js`). It's
  worked out on the device when the menu opens, and the row is only there when something was found.

### Account pages

An account's picture, bio and followers (X accounts, see "X account card"), then its posts: all of them, read ones
too. **Pictures** shows its pictures as a grid and **Videos** its videos. **Following** opens its settings (group,
filters, unfollow), the bell its alerts, ⋯ searches its posts, hides it for a while or suggests feeds like it.

### Settings

The ⚙ button opens Settings: your account, a search over every setting, quick switches (theme, hide read posts, mark
read while scrolling, text previews), and one row per category, each its own page: **Reading** (article text with a
live sample, timeline switches, Today, Groups on Home), **Alerts & feed health**, **Filtering** (muted words as chips,
blocked accounts with Unblock, Shorts, feeds with their own filters), **Sources** (X, YouTube, Reddit, Telegram),
**Podcasts & music** (sleep timer, skip silence, music bots), **Library & data** (starred, read later, liked songs,
saved searches, OPML import / export, where your data is kept) and **App** (updates in the Android app). Rows show a
badge when something needs you ("2 to check", "Update"). Back returns from a page to the main Settings page.

### Open post

A thin bar under the top bar shows how far down the post you are, and **Next** (bottom right, or `j`) opens the next
post in the timeline without going back to it.

### Reading flow

- **Read on scroll:** a post you've seen and scrolled past counts as read (switch: "Read on scroll" at the bottom of
  the sidebar). Opening a post also marks it read.
- **Read posts leave at the next refresh:** read posts stay where they are while you scroll, and disappear when you
  refresh or reopen BT Feeder, so the timeline only holds what's new. The ◎ button in the top bar (or "Show read posts"
  when you're caught up) shows them again; on phones that's "Hide read posts" in Settings. Starred, account pages and a
  search in Explore always show everything.
- **Pull to refresh:** pull down at the top of the timeline (touch), or keep scrolling up at the top (mouse /
  trackpad). The refresh button does the same.
- Each feed / account can be refreshed once every 30 minutes (`REFRESH_EVERY` in `js/app.js`); feeds refreshed more
  recently are skipped. Once every feed in view is refreshed, the result message (and any refresh tried before
  then) says how long until you can refresh again. A feed
  whose last refresh failed doesn't count: it can be tried again straight away.
- A background refresh (opening the app after 30 minutes) doesn't move the timeline while you're scrolled down; it
  shows a "↑ N new posts" pill instead.

### Links, filters and groups

- Links in posts are clickable in the timeline (the post's own links and bare web addresses; for X accounts also
  @mentions and #hashtags). X reposts have "⇄ Name reposted" above them.
- **X comments and threads:** a comment is shown with the post it answers above it, the two joined by a line; an
  account adding to its own post shows as "Culture Crave added". A post and the comments on it that are
  both new are one card, never the post and then the post again with its comment; they count as one, and are read
  together. If you'd already read the post, a later comment brings it back in short (two lines and a small picture).
  Threads of more than four posts show the start and the newest, with "Show N more". The card's buttons act on its
  newest post; tap any post in it to open that one in the app (so does the post shown above a comment you've opened). Starred and Read later keep each saved post on its own.
  The feed doesn't say which post a comment answers: the X session does, otherwise its Nitter page is looked up once
  (after a refresh, for up to 2.5 seconds; an answer that takes longer joins the two when it arrives). If it can't be
  found, the comment stands alone, with "Replying to @account".
- **Quoted posts** are one small strip in the timeline ("Quoting Low Tide Film"); tap it for the whole post.
- **X account card:** tap any X account's name or picture (a post's account, a reposted or quoted one, an @mention) for
  its card: picture, banner, bio, location, website, following / followers / posts, with **Follow** (or **See posts**
  when you follow it), **Block** and **Open on X**. The bio and counts come from your X session when it's set up (one
  request to X), else from the account's Nitter page (one fetcher request, three servers tried). They're kept for a
  day; if they can't be loaded, the card says why. Blocking hides its reposts and the posts quoting it (unblock on the
  card or in Settings → Filtering).
- **Filters** (per feed, in its Edit dialog): hide posts containing words, only show posts containing words, only
  posts with pictures or video, and for X accounts hide reposts / replies. A feed can also be set to "Text only", which hides its pictures and videos. Hidden posts don't count as unread; the
  feed's profile shows how many are hidden.
- **Groups**: give a feed a group in the Follow or Edit dialog. Groups appear in the sidebar (fold open/closed, unread
  count, ⋯ to rename or remove) and each has its own timeline. OPML export / import keeps groups as folders.

### Reading tools

- **Full article:** many feeds only send a summary. "Load the full article" (under the title, "Show the full article" in ⋯, or `f`) fetches the
  page through the feed fetcher and keeps just the article, using Mozilla's Readability (`js/vendor/readability.js`,
  Apache-2.0, loaded the first time it's needed). The result is kept with the post. A feed can be set to "Always load
  the full article" in its Edit dialog.
- **Read later** (bookmark on a post, in the open post's bar, or `b`): its own list in You and in Settings →
  Library & data, newest saved first. Saved posts are never pruned.
- **Listen** (speaker in the open post's bar, or `l`): reads the post aloud with the device's voice (Android's
  text-to-speech in the app, the browser's speech elsewhere). Stops when you leave the post.
- **Highlights:** select text in an open post and tap **Highlight**. The passage stays marked, shows under the post in
  the timeline, and is listed in You → Highlights and notes. Tap a mark to copy or remove it. Highlighting stars the
  post, and highlights sync with the star.
- **Translate** (⋯ or `t`): each paragraph through Google Translate into your device's language, straight from the
  device (the fetcher if that fails). "Show the original" puts it back.
- **Text size and font** (⋯, or Settings → Reading): five sizes, serif or sans-serif, for open posts.

### Keeping up

- **Today** (Explore, or Settings → Reading): a digest of the last 24 hours, at most 3 posts per feed, grouped by group.
- **Post alerts** (Settings → Alerts & feed health, or a feed's Edit dialog): a notification when chosen feeds post. In the
  Android app a background check (about every 15 minutes, `AlertJob.java`) fetches those feeds through the fetcher,
  even with the app closed; tapping the alert opens the feed. In a browser, alerts come while BT Feeder is open
  (a background tab counts), checking those feeds every 15 minutes.
- **Hide an account for a while:** a day, 3 days, a week or a month (⋯ on a post or its page, or "Snooze" in its Edit dialog): its posts stay off your timelines (still on
  its own page) until then. Snoozed feeds show a "z" in the sidebar.
- **Feed health** (Settings → Alerts & feed health): a count of feeds working, not loading and quiet for two months,
  then the ones to look at: **Retry** on a feed that fails to load, **Unfollow** on a quiet one (or tap it to edit it),
  and "Unfollow all".

### Finding and organising

- **Look before you follow:** the Follow dialog finds the feed and shows it first (its name, address, how many posts
  and when it last posted, and its latest posts with their pictures). Pressing **Follow** adds it; when an address has
  several feeds, pick one to see it. Suggested feeds and shared links open the same way.
- **Pictures from articles:** a post whose feed sends no picture gets its article's preview picture (the page's
  `og:image` / `twitter:image`), looked up once per post through `functions/og.js`. A picture shared by most of a
  feed's posts (the site's logo) is skipped. On for every feed; switch it off in a feed's Edit dialog. Not used for
  X, Reddit and YouTube, which have their own pictures.
- **Suggested feeds** by topic in Explore and the Follow dialog, and "Feeds like this" in ⋯ on a feed's page when it's
  one of them.
- **Follow from anywhere:** share a link to BT Feeder (Android's Share menu, or the installed web app's share target),
  or open `?follow=<address>`; the Follow dialog opens with it.
- **Saved searches:** search, then "Save this search". Each one is a timeline in Explore (words separated by commas
  match any of them), with an unread count; ⋯ renames, edits or removes it.
- **Notes and tags on starred posts** (⋯ → Highlight or add a note): shown under the post, searchable, and synced with the star.
  Starred has a chip per tag.

### Player extras

- **Up next** for podcasts: ≡+ on an episode queues it; the queue shows at the top of Podcasts (reorder, remove) and
  plays on when an episode ends.
- **Sleep timer** (⋯ in the player bar, Settings, or a song's menu): 5 to 90 minutes, or the end of the episode / song.
- **Skip silence** (⋯ in the player bar, or Settings): quiet stretches play at 3× while episodes play as audio
  (YouTube fallback set). It needs the Invidious server to allow it (CORS); otherwise the episode plays normally.
- **Song cards** (a song's ⋯ → Share a song card): a picture with the cover, title, artist and the lyric line playing,
  for Android's Share menu or the browser's.

## Accounts and sync (optional)

Signed out, BT Feeder keeps everything on the device, as always. With a Firebase project set in `js/config.js`,
an account button appears: sign in with email and password and your feeds, groups, filters, settings, starred
posts and read posts stay the same on every device (live, through Cloud Firestore). Signing in on a device that
already has feeds merges them into the account (same address = same feed). Sign out keeps the device's copy;
"Delete account" removes the account and its synced data.

Firestore layout: `users/{uid}` holds `feedMap` and `settings` (each feed and setting is its own field, so
changes from two devices at once don't undo each other), `users/{uid}/stars/*` the starred posts, and
`users/{uid}/reads/{feedId}` each feed's read marks (newest change wins). Security rules (Firestore → Rules):

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{uid}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == uid;
    }
  }
}
```

The Firebase SDK (11.10.0) loads from www.gstatic.com only once someone signs in.

## How it works

- **Subscriptions, articles, read/starred state and settings** are stored in the browser (IndexedDB).
  There is no account and no database. Use **Export OPML** / **Import OPML** to move feeds between devices.
- **Feeds are fetched by `functions/fetch.js`**, because browsers can't read most feeds directly (CORS).
  - It only runs when the reader asks: when you press refresh, or when you open the app and feeds are more than 30 minutes old. No timers, nothing runs in the background.
  - A whole refresh is **one** request (up to 45 feeds per call), so it barely touches the free plan's
    100,000 Functions requests a day.
  - It uses no KV or other storage on Cloudflare.
  - It only answers the reader's own pages (Origin check), so other sites can't use it as a proxy.
  - Cloudflare keeps each feed for 10 minutes so repeated refreshes don't hammer the feed's site.
- **Article pictures are found by `functions/og.js`**: it reads only the page's `<head>` (stops at `<body>`), up to
  45 pages per call, only for posts with no picture, each post once. Answers are cached by Cloudflare for a week.
- **Article HTML is cleaned** (`js/parse.js` → `sanitize`) before display, and the page's Content-Security-Policy
  blocks any script that isn't the app's own.
- **Works as an installable app (PWA)**: `manifest.webmanifest` + `sw.js`, which keeps the app's files on the device and
  opens it from there without waiting for the network. A new version is fetched in the background and used from the next
  start; "BT Feeder was updated" offers to reload right away. **When you change any app file, bump `VERSION` in `sw.js`**,
  or devices keep the copy they have.
- **Opens at once**: the posts at the top of Home are also kept apart (`first` in IndexedDB), so they're on screen before
  the rest of the saved posts has been read. Taps made in that moment are answered as soon as it has. Feeds are worked
  through in short slices as they come in, so scrolling stays smooth during a refresh.
- **Its own fonts**: Inter and Source Serif 4 are in `fonts/` (SIL Open Font License); nothing is asked of Google Fonts.

## Videos and podcasts

- **YouTube:** paste a channel (`youtube.com/@name`, `/channel/UC…`), a playlist link, or even one of the channel's
  video links into Add feed. BT Feeder subscribes to the channel's official RSS feed (YouTube only lists the latest 15 videos there).
- **YouTube refuses its feeds to Cloudflare's servers** (`feeds/videos.xml` answers 404 to the fetcher, though
  channel pages still load). Add a free **YouTube Data API key** (bottom of the menu): BT Feeder then reads channels
  and playlists from this browser through the official API (`playlistItems` + `channels`, 2 quota units per
  channel refresh out of 10,000 a day) and builds the same Atom feed from it. Create the key at
  console.cloud.google.com → enable "YouTube Data API v3" → Credentials → Create API key, and restrict it to
  this site's address (HTTP referrers) and to the YouTube Data API.
- Videos play in YouTube's privacy-enhanced embed (`youtube-nocookie.com`). BT Feeder talks to the player with
  `postMessage` (no YouTube script is loaded into the page) to remember where you stopped, resume there, mark videos
  watched, and make timestamps in descriptions (`1:30`) jump the video.
- If YouTube's privacy-enhanced player refuses a video, BT Feeder retries in YouTube's standard player.
- Videos whose uploader allows playback only on YouTube get a "Plays only on YouTube" card (badged in the timeline)
  with a Watch on YouTube button, unless you set **YouTube fallback** (bottom of the sidebar) to your own
  [Invidious](https://invidious.io) server: BT Feeder then plays them from its `/api/v1/videos/<id>?local=true`
  streams. Public Invidious / Piped servers refuse Cloudflare or are down, so it has to be your own (personal use;
  this goes against YouTube's terms, so leave it off in any Play Store version).
- **Videos** view lists every video; **Shorts: Hidden** (bottom of the sidebar) hides YouTube Shorts everywhere.
- **Back** (Android's back button or gesture, the browser's) closes whatever popup is open first (menus, questions,
  an X account card…), then an open post, the Now playing screen, a music page, Settings; then it walks back through the
  pages you came from, to where you were on them, and to Home. Only from there does it leave.
- **Wide view** (`w`, or the corners button) gives the article or video the whole window.
- A video **pauses when you scroll it out of sight** (in the timeline or an open post), except in fullscreen.
- **Live streams:** where you were in a live stream is kept, and once it's over its recording resumes from there
  (in Podcasts and in the timeline). While it's still live, the player starts at the live edge.
- Video and audio files attached to ordinary feeds (podcasts, video blogs) play in the built-in player, with the same
  resume and timestamp features.

## AI reports

Short AI-written news reports, each topic its own account in the timeline. A GitHub Action
(`.github/workflows/ai-reports.yml`) runs once a day per topic, gets the topic's news from Google News, sends the
headlines not used before to Google's Gemini (free tier), and commits a 3–5 point report with source links:

| Topic | Time (Morocco) | Feed |
| --- | --- | --- |
| World news | 08:00 | `reports/world.xml` |
| Real Madrid | 14:00 | `reports/real-madrid.xml` |
| أخبار المغرب (Arabic, right to left) | 18:00 | `reports/morocco.xml` |

The workflow runs every hour; each run writes only the reports whose time (Morocco time, Africa/Casablanca) has
come and that have none yet today, so a run GitHub drops or delays is made up by the next one. A topic with fewer
than 3 new articles waits for the next hour. Topics, searches and times are `TOPICS` in `scripts/ai-report.mjs`.

Setup: get a free key at aistudio.google.com, add it as the repository secret `GEMINI_API_KEY` (Settings → Secrets
and variables → Actions), run **Actions → AI reports → Run workflow** (topic: all) once, then follow
`https://<your site>/reports/world.xml` (and the others) in BT Feeder. Optional repository variables: `SITE_URL`
(gives the feeds the app's icon) and `GEMINI_MODEL` (default `gemini-flash-latest`).

## Reddit

- Paste any Reddit address (a subreddit, a sorted listing like `/top/?t=week`, a user, a post) or just `r/name` /
  `u/name`; BT Feeder follows its feed at `www.reddit.com/…/.rss` (Reddit's pages don't link to it, and
  `old.reddit.com` refuses Cloudflare).
- Posts are tidied: the "submitted by … [link] [comments]" table is removed, image posts get their full-size picture,
  link posts show the site they link to, and YouTube links play inline. Reddit videos (v.redd.it, crossposts
  included) and GIFs (Reddit's own, imgur `.gifv`) play in BT Feeder's player; GIFs loop silently. Reddit keeps a
  video's sound apart: where the browser plays HLS (Safari, Android) its HLS stream is used, elsewhere the MP4 plays
  with its sound file kept in step. Opening a post's original goes to its comments.
- Reddit sometimes rate-limits; a failed refresh just tries again next time.

## Podcasts

- Follow a YouTube channel with **Podcast** ticked (offered in the Follow dialog for YouTube addresses, and set or
  changed later in the channel's Edit dialog, with its minimum length; 60 minutes by default). Its videos over that
  length are episodes in the **Podcasts** tab; its other videos stay out of Home and Videos.
- Lengths come from the YouTube Data API (`videos.list`, 1 quota unit per 50 videos), so Podcasts needs the
  **YouTube API key** setting. Live streams and premieres are skipped.
- Episodes play in the **player bar**, which keeps playing while you browse: play/pause, back 15 s, forward 30 s,
  speed 1–2×, seek bar, resume where you stopped, "Played" when finished. Timestamps in show notes jump the bar.
- **Audio only** needs your own Invidious server (**YouTube fallback** setting): the bar then plays its audio-only
  stream (`adaptiveFormats`, AAC first), which keeps going with the screen off and has lock-screen / headphone
  controls. Without it, YouTube's player plays the episode in a small window in the bar (YouTube may pause it when
  the screen locks).

## Music

The **Music** tab plays songs from a folder on your device.

- **Home** (its first page): your music (jump back in, your playlists, most played) and what's popular: Deezer's top
  songs, popular playlists and top albums, and Apple Music's top songs for your country (from the browser's
  language), refreshed every three hours. Deezer is read through the fetcher (it doesn't allow browsers), all in one
  request. Songs you have ("In your music") play in full from your library; the others play Deezer's / Apple's
  30-second preview, and ⋯ opens them in Spotify, Apple Music, YouTube Music, Deezer or SoundCloud. A playlist or
  album page shows how many of its songs you have, plays those, and **Save as playlist** keeps them as your own
  playlist. (Spotify's charts need a Spotify login, so they aren't here.)

- **Choose music folder** (or the folder button in its top bar): in the Android app, Android's folder picker (access
  is kept; the app lists the folder and hands each file to the page at `__music/?id=…`, seeking included); in Chrome /
  Edge on a computer, the folder is remembered and asked for again after a restart ("Allow"); in other browsers, its
  files are readable until the page closes (the library is kept, pick the folder again to play).
- Reads **MP3, M4A / AAC, FLAC, Ogg Vorbis, Opus, WAV, WebM** (and lists WMA, AIFF, ALAC… for devices that play them).
  Tags and cover art come from the files themselves (`js/music.js` reads ID3v1/v2, Vorbis comments, MP4 atoms and WAV
  INFO); files without tags are named from "Artist - Title" file names and Artist / Album folders.
- **Recognising songs and info:** each song is looked up on the iTunes Search API (title, artist, album, year, genre,
  cover); files without tags are recognised from their file name, and **Identify song…** (⋯ menu) lets you pick the
  right match by hand. Artist pages add a picture and fan count (Deezer, through the fetcher) and a bio (Wikipedia).
  **Lyrics** come from [LRCLIB](https://lrclib.net), synced line by line when available (tap a line to jump there),
  or from lyrics embedded in the file.
- **Search** (🔍 in the Music tab) looks in your music (songs, artists, albums) and everywhere: Deezer's whole catalogue
  (songs with previews, artists with their top songs, albums), or iTunes' when Deezer can't be reached.
- **Music downloader bot:** set the Telegram bot you use to download songs by name (Settings → Sources, or Podcasts & music).
  Songs you don't have get a ⤓ button (and "Get it with @bot" in ⋯, and on the search page for what you typed): it
  opens that bot in Telegram with "Artist - Title" already typed in (also copied), you press Send. Bots can't message
  each other, so forward what it sends you to your BT Feeder bot to add it to your music.
- Tabs: Songs (sort by title, artist, album, recently added), Albums, Artists, Playlists, Liked, Most played,
  Recently played. A play counts after 30 seconds (or half of a short song).
- Player: a bar at the bottom; ⌄ minimizes it to a small pill (play / pause, open, close) and keeps playing, ✕ stops
  it (tap the bar for **Now playing**: big cover, seek, shuffle, repeat all / one, like, Lyrics,
  About, Up next). ⋯ on a song: play next, add to queue, add to a playlist, like, go to album / artist, song info.
  In the Android app it keeps playing with the screen off, with previous / play / next in the notification and on
  headphones. Playing music stops a podcast, and the other way round.
- **Songs from Telegram:** connect your own Telegram bot (Settings → Sources, or Podcasts & music, or the folder button in
  Music): make one with @BotFather (`/newbot`) and paste its token. Then send or forward songs to the bot (from music
  bots too: forward their files). BT Feeder asks Telegram for the bot's new messages when it opens, every two minutes
  while it's open, and when the Music tab opens; audio files (and audio sent as files, like FLAC) are downloaded and
  added to your music, and the bot replies "✓ Added". In the Android app they're saved into the music folder's
  `Telegram` folder (a folder chosen before this existed needs choosing again, to allow writing); otherwise they're
  kept in this browser (⋯ → Delete this song). Only the first person to message the bot is listened to.
  Limits: bots can download files up to 20 MB, and Telegram keeps a bot's messages for 24 hours, so open BT Feeder
  within a day of sending. The token stays on this device. When the browser can't reach Telegram directly, calls go
  through `functions/telegram.js` (passes requests on with your token, keeps nothing).
- Everything (library, likes, play counts, playlists, small cover pictures) stays in this browser's IndexedDB; the
  files are never uploaded.

## X (Twitter)

- X has no RSS, so BT Feeder reads accounts through **Nitter** servers (alternative X front ends that serve any public
  account as RSS). Paste any `x.com` / `twitter.com` profile or post link; BT Feeder subscribes to that account.
- Servers come from the live list at [d420.net](https://d420.net/) (`/api/v1/instances`, readable straight from the
  browser), best uptime and speed first, checked at most once an hour. Only the servers whose operators allow
  automated use are used (`NITTER_ALLOWED` in `js/app.js`, also the fallback when d420.net is unreachable).
- If an account's server stops working, the next refresh moves it to another one. Posts are stored by their X post id
  and link to x.com, so switching servers never duplicates them.
- **Opening a post** (the open button, its title, "Read on", `o`, a quoted post, or a post link inside another post)
  takes you to it on a Nitter server rather than x.com: the account's own server, or else the best working one.
  Sharing still uses the x.com link, so it works for anyone.
- **Videos and GIFs:** Nitter's feed has no video file, only a thumbnail labelled "Video". When you press play,
  BT Feeder loads the post's Nitter page (one Function request, three servers tried) and plays the `.mp4` it links on
  X's video server in BT Feeder's own player: just the video, resumable, GIFs looping silently. The address is saved,
  so playing again costs nothing. If no server has it, X's official embedded post is used instead. Links inside
  posts point at t.co / x.com rather than the Nitter server.
- Nitter servers come and go; if X accounts stop loading, check d420.net and update `NITTER_ALLOWED`.

### X through your own X session (optional)

"X session" in Settings → Sources reads X accounts the way x.com itself does, signed in with the cookies of an X
account (`auth_token` and `ct0`, from a computer's browser: F12 → Application / Storage → Cookies → x.com).

- **Use a spare account.** X doesn't allow automated reading and can lock the account. The cookies are a full sign-in:
  they're kept on this device only (never synced with the BT Feeder account) and sent only to `functions/xapi.js`.
- **Order:** X session first; accounts it can't read go to the Nitter servers, then to the Discord backup.
- **Finding accounts:** typing an X account (x.com/name or @name) in the Follow dialog looks it up with the X session
  too, before Nitter, so new accounts can be found while Nitter is down.
- **Switching sources off:** Settings → Sources lists the ways X accounts are read, numbered in the order they're tried (X session, Nitter, Discord backup), with switches for Nitter and (once Discord is set up) the Discord backup. With
  Nitter off, X accounts are read and found only with the X session (then Discord), X links open on x.com, and the
  extras that only Nitter gives (reply labels, video lookups for older posts) are skipped.
  Pausing Discord keeps its bot token and channels.
- **Same posts, no duplicates:** `Parse.xTimeline` turns X's answer into Nitter's markup (text, pictures, quotes, polls,
  reposts, replies), keyed by X post id. The names and pictures of reposted and quoted accounts come with it too. Videos and GIFs come with their file, so they play without Nitter.
- **Limits:** X allows an account a few dozen timeline reads per 15 minutes. BT Feeder reads what fits and sends
  the rest to Nitter; when the limit is reached or X refuses the cookies, it pauses the session for a while.
  X may also hand out a new `ct0`: it's saved automatically.
- **When X changes things:** `functions/xapi.js` reads the ids of x.com's internal requests (and the features they
  need) from x.com's own script, kept six hours, with the last known ones as a fallback. If refreshes say
  "X session: …", that message says what X answered.

### X backup through Discord (optional)

When no Nitter server can read an X account, BT Feeder can take that account's posts from a Discord channel that
[ReadyBot](https://readybot.io) (or any bot that posts X links into Discord) posts them into. It's only a backup: while
Nitter works, Discord isn't read at all.

- **Setting up:** "X backup (Discord)" at the bottom of the menu. Make a bot at discord.com/developers/applications
  (Bot → Reset Token; switch on **Message Content Intent**), add it to your server with View Channels and Read Message
  History (OAuth2 → URL Generator → bot), then paste its token and the channel's link (right-click → Copy Link).
  BT Feeder checks it straight away. The token syncs with the account like the other keys.
- **When it's used:** on a refresh, an X account that failed on its Nitter server *and* on the other servers gets its
  posts from the channel instead. The account's page then says "Nitter down: posts from Discord", and it doesn't count
  as failed. Accounts ReadyBot doesn't post into the channel stay failed.
- **No duplicates:** posts from either source are stored by their X post id, so a post that comes both ways is
  stored once. A post already in BT Feeder is never replaced by the Discord copy (Nitter's has more: quotes, polls),
  and when Nitter works again its copy takes over.
- **What's read:** `functions/discord.js` reads the channel's newest messages (up to 300 since the last read on this
  device) with your bot and keeps nothing. Any X link in a message counts: x.com, twitter.com, fxtwitter, vxtwitter,
  fixupx… The text, pictures and video come from the message's embed; the post's time from its X id. A repost
  goes to the account that reposted it when the message says "retweeted" / "reposted" and names that account.

Keyboard: `w` wide view, `j`/`k` next/previous, `s` star, `m` read/unread, `o` open original, `r` refresh, `a` add feed, `/` search, `←`/`→` previous/next tab.

## Local testing

The `/fetch` function only exists on Cloudflare. To run everything locally, use Wrangler from the repo root:

```bash
npx wrangler pages dev .
```

Then open http://localhost:8788/

## Publishing to the Play Store (later)

The usual route for a PWA is a **Trusted Web Activity**: a small Android wrapper that opens the site full-screen.
Same code, and updates to the site reach the app without a new Play Store release.

1. Optionally give BT Feeder its own domain (e.g. `reader.example.com`) instead of the `pages.dev` address, before
   publishing: the app is tied to the address it's installed from.
   Then change `start_url`/`scope`/`id` in the manifest and `API_URL` in `js/app.js` if the paths change.
2. Generate the Android project with [PWABuilder](https://www.pwabuilder.com/) or `npx @bubblewrap/cli init --manifest https://<domain>/manifest.webmanifest`.
3. Publish the generated `/.well-known/assetlinks.json` on the domain (proves you own the site, hides the browser bar).
4. Upload the signed `.aab` in the Play Console (one-time $25 developer fee; needs a privacy policy URL —
   "everything stays on your device" makes that short).

## Android app (android/)

A small native app (Java) that shows the live site in a full-screen WebView, so site updates reach it without
a new build, and adds what a website can't do:

- **Ad blocking**: every request from the page and from the embedded YouTube / X players is checked against a list
  of ad and tracking servers (`AdBlock.kt`) and dropped. YouTube mixes some ads into the video stream itself, so a
  few can still get through. (Google Play forbids blocking other services' ads: this build is for installing
  yourself.)
- Links to other sites open in their app (YouTube, X…) or the browser; Back closes what's open in BT Feeder.
- OPML import (file picker) and export (saved to Downloads), fullscreen video.
- Podcasts and music keep playing with the screen off: while something plays, a notification keeps the app running.
- **The screen turns off normally.** Android's WebView keeps the screen on whenever any video plays (which included
  podcasts, played through YouTube's player). The app ignores that (`ReaderWebView`) and keeps the screen on only
  while the page says you're watching a video (a video playing in a post, or a podcast's video made big).
- The Music tab's folder (see Music).
- **Updates itself:** the app checks the build number published next to the APK (`version.txt` on the `app-latest`
  release) on launch (at most every 6 hours) and from **Settings → App**. "Update" downloads the new APK inside
  the app and installs it over itself through Android's package installer (`Updater.java`): Android asks once to allow
  installs from BT Feeder, then shows its confirm screen (from Android 12, not any more once BT Feeder has installed
  itself once). The app closes to update; open it again. The web part never needs this: it's the live site.
  Builds from before this feature need one last manual download.

Built by GitHub Actions (`.github/workflows/android.yml`) on every change under `android/`, and published at
**https://github.com/BtheHero/reader/releases/tag/app-latest** → `BT-Feeder.apk`. Signing uses the repository secrets
`ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD`, so each build installs over the previous one.
