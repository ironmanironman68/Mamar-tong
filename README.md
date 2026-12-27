# 🍵 Mamar Tong

**Cha gorom, adda hok chorom.** Mamar Tong is a small social media website:
everyone gets a personal account with a password, shares posts (for everyone
or friends only), reacts and comments, adds friends, searches people and
posts, gets notifications, and chats in an Inbox — privately or in group
chats. It works on phones and computers, with the Inbox clearly visible on
both.

## How it works (the short version)

Mamar Tong is made of two free pieces:

| Piece | Job | Where it lives |
| --- | --- | --- |
| The website (this folder) | What people see and tap | **GitHub Pages** |
| The database | Accounts, passwords, posts, friends, messages | **Supabase** (free tier) |

GitHub Pages alone cannot store accounts or messages, which is why Supabase
is there. You only have to set both up **once**, following the steps below in
order. After that, you just share one link and people can join from anywhere
— no Muse account needed.

> 🔐 **If the secret key ever leaks:** if the `service_role` / secret key is
> ever pasted into this website, committed to GitHub, or shared anywhere,
> deleting it afterwards is **not** enough — anyone may have copied it.
> Go to Supabase → Project Settings → API and **rotate / reset** that key
> immediately. (The website also refuses to start if it detects a secret
> key in `js/config.js`, as a safety net.)

> 🔐 **One security rule:** the website contains a public Supabase
> "anon / publishable" key. That is safe **only** because the database rules
> in `supabase/schema.sql` (Row Level Security) decide what each signed-in
> person can see: friends-only posts stay between friends, and private/group
> messages stay inside their conversation. **Never** put the Supabase
> `service_role` / secret key in this website or repo — it bypasses all
> those rules.

---

## Part A — Create the database (Supabase, ~10 minutes)

1. Go to [supabase.com](https://supabase.com) and sign up for a free account
   (you can sign in with GitHub once you have it, or with email).
2. Click **New project**.
   - **Name:** `mamar-tong`
   - **Database password:** make a strong one and save it somewhere safe
     (a password manager, or written down at home). You will rarely need it,
     but losing it is a headache.
   - **Region:** pick the one closest to your friends (for Bangladesh,
     Singapore or Mumbai are good choices).
3. Click **Create new project** and wait a minute or two while it is built.
4. In the left sidebar, open **SQL Editor**, then **New query**.
5. Open the file `supabase/schema.sql` from this folder, copy **all** of it,
   paste it into the SQL Editor, and click **Run**.
   - You should see a success message. This one step creates every table
     (profiles, posts, friendships, messages, notifications…) and all the
     security rules.
6. Now get your two connection values: in the left sidebar open
   **Project Settings → API** (in some layouts: **Settings → API Keys**).
   You need:
   - **Project URL** — looks like `https://abcdefgh.supabase.co`
   - **anon / publishable key** — a long key labelled `anon` or
     `publishable`. ⚠️ Do **not** copy the `service_role` / secret key.
7. Open `js/config.js` in this folder and replace the two placeholder texts
   with your values, keeping the quotes:

   ```js
   window.MAMAR_TONG_CONFIG = {
     SUPABASE_URL: "https://abcdefgh.supabase.co",
     SUPABASE_ANON_KEY: "your-long-anon-or-publishable-key",
   };
   ```

8. Save the file. That is the database done. ✅

**About email confirmation:** by default Supabase emails new members a
confirmation link before they can log in. That is a good thing — keep it on.
You will finish one small email setting in Part C, after you know your
website address.

**Recommended account-security settings** (Supabase → **Authentication**):
- **Providers → Email:** keep "Confirm email" on, and set the minimum
  password length to **10** or more (the website now asks for 10).
- **Bot and Abuse Protection:** turn on **captcha** (hCaptcha or Turnstile)
  if strangers start creating spam accounts.
- **Rate Limits:** the defaults are fine; lower them if you see abuse.
- Once all your friends have joined, you can even turn **off** new sign-ups
  (Authentication → Providers → Email → "Allow new users to sign up") to
  make Mamar Tong invite-only in practice. Turn it back on whenever someone
  new should join.

---

## Part A2 — Turn on "log in with username" (~5 minutes)

Members can log in with their **email or their @username**, plus their
password. Email login works straight away. Username login needs one small
server piece, because Supabase itself only signs people in by email — and
looking up "which email belongs to this username?" in the browser would
leak everyone's email address. So that lookup happens inside a Supabase
**Edge Function** that returns only a login session, never an email.

1. In Supabase, open **Edge Functions** in the left sidebar.
2. Click **Deploy a new function** and choose **Via Editor**.
3. Name the function exactly: `username-login`
4. Delete the example code, open
   `supabase/functions/username-login/index.ts` from this folder, copy
   **all** of it, and paste it into the editor.
5. **Turn OFF JWT verification** for this function. In the editor/deploy
   options this is the **"Verify JWT with legacy secret"** switch (in some
   layouts just **JWT verification**) — it must be **off**, because people
   calling this function are logging in and do not have a session yet.
   The function checks the username and password itself.
6. Click **Deploy**.

That is all — no keys to paste. Supabase gives the function its keys
automatically, and the secret key stays on the server. **Never** copy the
`service_role` / secret key into the function code, the website, or GitHub.

Good to know:
- Wrong username and wrong password give the **same** error message, so
  nobody can use this to check which usernames exist or learn anyone's
  email address.
- Supabase Auth's own rate limits still apply to password tries. If abuse
  ever shows up, lower them under **Authentication → Rate Limits**, and see
  the captcha note in Part A.
- Username login works once an account's email is confirmed and its
  profile exists. Before that, log in with email.
- If you skip this part, everything else still works — the site will tell
  people who try a username to log in with their email for now.

**Test it:** log out, then log in typing only your **username** (no `@`
needed, though `@username` also works) and your password. Then log out and
try a wrong password — you should see "Username or password is not
correct." Finally, log in with your email to confirm that still works too.

---

## Part B — Put the website on GitHub (~10 minutes)

1. If you do not have one yet, create a free account at
   [github.com](https://github.com).
2. Click **+** (top right) → **New repository**.
   - **Repository name:** `mamar-tong`
   - Choose **Public** (GitHub Pages is free for public repositories).
   - Do **not** tick "Add a README" or other starter files — this folder
     already has everything.
   - Click **Create repository**.
3. On the new empty repository page, click **uploading an existing file**
   (or **Add file → Upload files**).
4. Drag in **everything inside this folder** — `index.html`, `css`, `js`,
   `assets`, `supabase`, `README.md`, and the rest — including the
   `js/config.js` you edited in Part A. Then click **Commit changes**.
5. Open the repository's **Settings → Pages**.
   - Under **Build and deployment → Source**, choose **Deploy from a branch**.
   - Under **Branch**, choose **main** and **/ (root)**, then click **Save**.
6. Give GitHub a minute or two to publish the site. ✅
7. Your website address is:

   ```
   https://YOUR-GITHUB-USERNAME.github.io/mamar-tong/
   ```

   (It is also shown in **Settings → Pages** once deployment finishes.)

> From now on, whenever files in the repository change, GitHub Pages
> republishes the site automatically. No extra steps.
>
> ⚠️ Everything in this repository becomes publicly visible on the website.
> Never commit private files, passwords, or secret keys to it.

---

## Part C — Finish the email setting, then test (5 minutes)

1. Go back to Supabase → **Authentication → URL Configuration**.
   - **Site URL:** paste your website address from Part B
     (`https://YOUR-GITHUB-USERNAME.github.io/mamar-tong/`).
   - Under **Redirect URLs**, add the same address.
   - Save. This makes confirmation emails send people back to Mamar Tong
     instead of a dead end.
2. Open your website address. You should see the Mamar Tong sign-up screen
   with the tea-stall logo — and **no** yellow "not connected" banner.
   (If you see that banner, `js/config.js` still has placeholder text or the
   updated file was not uploaded.)
3. **Sign up** with your name, a username, your email, and a password.
   Confirm your email if Supabase sends a link, then log in — with your email, and (once Part A2 is done) with your username too.
4. Make your first post. Then, to really test it, ask a friend to join (or
   sign up a second account with another email) and check together:
   - friend request → accept,
   - a friends-only post (a non-friend should not see it),
   - a private chat and a group chat in the **Inbox**,
   - search, reactions, comments, and sharing.

## Part D — Invite your people 🎉

Share your website address anywhere — Messenger, WhatsApp, Facebook:

> 🍵 **Mamar Tong is open!** Our own little social media — make your account,
> add me as a friend, post something, and find me in the Inbox:
> https://YOUR-GITHUB-USERNAME.github.io/mamar-tong/

Anyone with the link can create an account, then log in with their email
or username + password. There is nothing to install.

---

## Good to know

- **Costs:** GitHub Pages is free. Supabase's free tier is plenty for a
  friends-and-family social site. One catch: a free Supabase project pauses
  after about a week with no visitors — if the site suddenly cannot log
  anyone in, open the Supabase dashboard and click **Restore** on the
  project. Regular adda prevents this. ☕
- **Changing the site:** edit the files, commit/upload the change to GitHub,
  and Pages redeploys automatically. Ren can prepare changes for you; you
  (or Ren, once GitHub is connected in Muse) push them.
- **Changing the database:** if a future update includes a new
  `supabase/schema.sql`, run it again in the SQL Editor. It is written to be
  safe to re-run on a project that only ever ran this file. If the Supabase
  project was ever used for experiments, first check **Database → Policies**
  for unexpected extra policies — an old permissive policy could silently
  widen access. Best practice: give Mamar Tong its own fresh project.
- **Your data** lives in your Supabase project, under your account. The
  tables are visible in **Table Editor** if you are ever curious.
- **Moderation:** the owner gets an **Admin dashboard** in the site itself
  (see “Admin dashboard & reports” at the end of this README). If someone
  truly misbehaves, you can still remove their account in Supabase →
  **Authentication → Users**. Know what that does: their profile, posts,
  comments, and messages are deleted with the account. Groups they created
  stay alive for the remaining members.
- **Group history:** someone added to a group chat sees messages from when
  they join, not the earlier history. Leaving and rejoining works the same
  way.

## Troubleshooting

| Problem | Likely fix |
| --- | --- |
| Yellow "not connected" banner on the site | `js/config.js` still has placeholders, or the edited file was not uploaded to GitHub. Fix the values and commit again. |
| Sign-up works but no confirmation email | Check spam. Then check Part C (Site URL) and Supabase → Authentication → Providers → Email is enabled. |
| Confirmation link opens the wrong page | The Site URL / Redirect URLs in Part C are missing or wrong. |
| GitHub Pages shows 404 | Wait a few minutes after first publishing; check Settings → Pages is set to **Deploy from a branch**, branch **main**, folder **/ (root)**, and that `index.html` is in the repository root. |
| "Username already taken" | Someone (maybe you, in a test) already has it. Pick another. |
| Username login says "not set up yet" | The `username-login` Edge Function is not deployed yet — do Part A2. Email login works meanwhile. |
| Username login fails but email login works | Check the function name is exactly `username-login` and JWT verification is **off** for it (Part A2), and that the account's email is confirmed. |
| Login suddenly fails for everyone | The free Supabase project may have paused — restore it in the Supabase dashboard. |
| Photo/video/voice says "not set up yet" | Run `supabase/migrations/20261227_media.sql` once in the Supabase SQL Editor (see "Photos, videos & voice messages" below). |
| Profile picture/cover says "not set up yet" | Run `supabase/migrations/20261227_profile_media.sql` once in the Supabase SQL Editor (see "Profile pictures & cover photos" below). |

## What's in this folder

```
index.html                  The website page (all screens render here)
css/styles.css              Look & feel, including the mobile bottom bar
js/app.js                   The whole app: auth, feed, friends, inbox…
js/config.js                ← YOUR Supabase URL + anon key go here
js/config.example.js        Template showing the same two values
assets/logo.svg             The Mamar Tong tea-stall logo
supabase/schema.sql         Database tables + security rules (run once)
supabase/migrations/        One-time updates for existing installs
supabase/functions/username-login/index.ts
                            Server piece for log-in-with-username (Part A2)
.env.example                Reminder of the config values (not used at runtime)
```

---

## Pages, menu, message status & text boxes

- **Separate pages:** every section has its own address — `#/home`,
  `#/friends`, `#/search`, `#/inbox`, `#/inbox/<conversation>`,
  `#/notifications`, `#/profile`, `#/profile/<username>`, `#/post/<id>`,
  `#/edit-profile`. Back/forward, refresh and shared deep links land on the
  right page (after log-in if needed), and the browser tab title follows.
- **Menu bar:** the top bar carries Home / Friends / Search / Inbox /
  Notifications / Profile with badges, plus search, notifications and your
  avatar menu (View profile, Edit profile, Log out). On phones there is
  also a hamburger menu with a slide-in drawer, and a round bottom bar on
  the Home page (Home / Friends / Inbox, plus Admin for admins).
- **Message status:** your messages show **Sent** ✓, **Delivered** ✓✓ and
  **Seen** ✓✓ (green), and groups show **Seen by …**. Seen uses the existing
  read marker. Delivered needs one small database update on existing
  installs — run `supabase/migrations/20261227_message_status.sql` once in
  Supabase → **SQL Editor** → **Run** (safe to re-run). Fresh installs get
  it from `supabase/schema.sql` automatically. Until the migration is run,
  the site still works and shows Sent/Seen only.
  "Delivered" means the other person's device loaded the Inbox or opened
  the chat — it is not a push-notification receipt.
- **Text boxes** (post, comment, chat, edit post, bio) start compact and
  grow as you type, up to a limit, then scroll inside the box. In chat and
  comments, **Enter** sends and **Shift+Enter** makes a new line.
- **Chat design:** the Inbox opens with a search box (find a conversation
  by name, @username or message text, or find a person and start a chat),
  then the **Messages** list with unread chats in bold with a green badge.
  Inside a chat, your bubbles are deep green on the right, theirs are white
  on the left, consecutive messages group together, days are separated with
  Today/Yesterday labels, and Sent/Delivered/Seen sits under your latest
  message. The message box is a rounded pill with a round send button that
  lights up when you type. On desktop the list and chat sit side by side;
  on phones it is one screen at a time with a back button.
- **Post reactions (Facebook-style):** one **Like** button under each
  post — tap it to like, tap again to remove. Hover (desktop) or
  long-press (phone) to open the floating picker: 👍 Like, ❤️ Love,
  😆 Haha, 😮 Wow, 😢 Sad, 😡 Angry. The button then shows your
  reaction in its colour. Wow/Sad/Angry need
  `supabase/migrations/20261227_post_reactions.sql` run once in the
  Supabase SQL Editor.
- **Who reacted:** tap the reaction summary on any post to see everyone
  who reacted, with All + per-reaction tabs. Tap a person to open
  their profile.
- **Comment replies & comment reactions:** every comment has a
  **Reply** button — replies thread under the comment (replying to a
  reply joins the same thread and mentions that person, like
  Facebook), long threads collapse behind "View N more replies", and
  you can edit or delete your own comments and replies. Comments and
  replies also have a **Like** button with the same long-press/hover
  reaction picker as posts (👍 ❤️ 😆 😮 😢 😡); tap the reaction
  count on a comment to see who reacted, with All + per-reaction
  tabs. Replying notifies the comment's author (and the person you
  answered); reacting notifies the comment's author. Tapping such a
  notification opens the post with the comment highlighted.
- **Comment replies database update:** existing installs need one
  more one-time migration — run
  `supabase/migrations/20261227_comment_replies_reactions.sql` once
  in Supabase → **SQL Editor** → **Run** (safe to re-run, and safe
  in either order with the website update). Fresh installs get it
  from `supabase/schema.sql` automatically. Until it is run, plain
  comments keep working and reply/react buttons stay hidden.
- **Chat reactions & swipe to reply:** long-press a chat message (or use
  the hover buttons on desktop) to react with ❤️ 😆 😮 😢 😡 👍; tap the
  same reaction again to remove it, and tap the reaction pill on a bubble
  to see who reacted. Swipe a message right — or tap its Reply button —
  to quote it in your reply; tap a quote to jump to the original message.
  This works on photo, video and voice messages too (a quick tap still
  opens the photo / plays the voice note; long-press or swipe for
  react/reply).
- **Chat settings, nicknames & themes:** tap the chat header (or the gear)
  to open settings. In a group you can rename the group, add people,
  set nicknames, pick a theme and leave; only the group creator can
  remove people. In a private chat you can set nicknames for both people.
  Nicknames show only inside that chat. Themes (Mamar Tong, Love,
  Friends, Ocean, Purple, Dark, Sunset) apply to everyone in the chat.
  Any member can change the theme, rename a group and set nicknames —
  these permissions are enforced by database functions, not just the page.
- **Chat upgrade database update:** existing installs need one more
  one-time migration — run
  `supabase/migrations/20261227_chat_upgrade.sql` once in Supabase →
  **SQL Editor** → **Run** (safe to re-run). Fresh installs get it from
  `supabase/schema.sql` automatically. Until it is run, ordinary chat
  still works and the new features politely say they are not set up yet.

- **Dark mode:** open the menu (hamburger drawer) and flip the
  **Dark mode** switch. The choice is
  remembered on that device; on a first visit the site follows the
  device's light/dark setting. Chat themes still apply inside chats.

- **Active status:** a green dot and "Active now / Active Xm ago" show
  in the Inbox, chat header, Friends, Search and profiles. Open the
  menu (hamburger drawer) and flip the **Active status** switch to
  turn yours on or off (it is on by default, and the choice is saved
  on your account, so it follows you across devices). It works like
  Messenger: if yours is off, nobody sees your dot or last-active
  time — and you stop seeing everybody else's too. That privacy is
  enforced in the database, not just hidden on the page: presence
  timestamps are never sent to anyone unless both people have the
  switch on, and nothing older than 48 hours is ever shown.
- **Active status database update:** existing installs need one more
  one-time migration — run
  `supabase/migrations/20261227_active_status.sql` once in Supabase →
  **SQL Editor** → **Run** (safe to re-run). Fresh installs get it
  from `supabase/schema.sql` automatically. Until it is run, the site
  works as before, no dots show, and flipping the switch politely
  says it is not set up yet.

## Admin dashboard & reports

The owner can see how Mamar Tong is doing from inside the site: total
users, accounts created today / in the last 14 days (with a small chart),
post and message counts, conversations, recent accounts and posts, top
posters, a searchable/sortable users list, and a reports queue with
Open / Resolved / Dismissed / All filters. It lives at `#/admin` and
appears in the menu only for admin accounts.

**Security:** this is enforced in the database, not just hidden in the
page. Admin numbers come from `admin_*` database functions that first
check `profiles.is_admin`; a normal member calling them directly gets
“Admins only” and no data. Members cannot make themselves admin from the
website (the column is blocked by database grants and a trigger). No
email addresses are ever shown in the dashboard.

**One-time setup on an existing install:**

1. Run `supabase/migrations/20261227_admin_dashboard.sql` once in
   Supabase → **SQL Editor** → **Run** (safe to re-run). Fresh installs
   get everything from `supabase/schema.sql` automatically.
2. Make yourself admin — in the SQL Editor, run this with your own
   @username:

   ```sql
   update public.profiles set is_admin = true where username = 'your_username';
   ```

3. Refresh the site. An **Admin** entry appears in the menu bar, drawer,
   sidebar and bottom bar. To remove admin access later, run the same
   update with `is_admin = false`.

**Reports:** members can tap **Report** on someone else's post or profile,
pick a reason (Spam / Harassment / Inappropriate / Other) and add details.
Reports land in the dashboard's **Reports** tab, where the admin can
**Resolve** or **Dismiss** them (and reopen if needed). The person
reported is not told who reported them, and members can only ever read
their own reports. Until the migration above is run, the Report button
politely says reporting is not set up yet.

## Photos, videos & voice messages

Members can attach **one photo or video per post** (Photo/Video button in
the composer, caption optional) and send **photos, videos, audio files,
and voice messages** in private and group chats (attach + microphone
buttons in the chat composer; voice notes record up to 2 minutes).
Photos open full-screen with a download option; videos play inline;
voice messages have play/pause, a progress bar, and 1×/1.5×/2× speed.
Reactions and swipe-to-reply work on media messages too, and the inbox
shows "Photo" / "Video" / "Voice message" previews.

**Limits (they protect the free 1 GB Supabase storage):** photos up to
10 MB and automatically shrunk to at most 1920px before upload; videos
up to 50 MB; audio files up to 10 MB; voice notes up to 2 minutes. If
the adda shares a lot of video, storage will fill first — check usage in
Supabase → **Storage** now and then.

**Privacy:** files live in two **private** Supabase Storage buckets
(`post-media`, `chat-media`) and are only ever shown through signed
links that expire after an hour. Storage rules mirror the post/chat
rules: friends-only post photos stay friends-only, and chat media is
readable only by conversation members (including the rule that new
group members do not see earlier history). Deleting a post also deletes
its photo/video file.

**One-time setup on an existing install:** run
`supabase/migrations/20261227_media.sql` once in Supabase → **SQL
Editor** → **Run** (safe to re-run). It creates the buckets, columns,
and storage rules. Fresh installs get everything from
`supabase/schema.sql` automatically. Until the migration is run, text
posts and chats keep working and media buttons politely say media is
not set up yet.


## Profile pictures & cover photos

In **Edit profile** every member can:

- **Upload a profile picture** (JPG/PNG/WebP up to 10 MB) and crop it
  in a round frame — drag to position, slider to zoom. It is resized to
  512×512 before upload.
- **Pick a built-in character avatar** instead: 6 boy + 6 girl
  illustrated characters (panjabi, tee, hoodie and cap, glasses, kurti,
  saree-inspired, hijab, dupatta; varied skin tones and backgrounds).
  The artwork ships with the site in `assets/avatars/boy-1..6.jpg` and
  `girl-1..6.jpg` (512×512); only the preset id is stored on the
  profile. Note: binary assets are not pushed to GitHub, so on GitHub
  Pages preset images fall back to initials — Vercel serves them.
- **Use initials** on any avatar color (including black/white), as before.
- **Upload a cover photo** for the top of their profile (cropped to
  1600×900), or keep a cover color. Removing the photo/cover falls back
  to the character/initials and cover color.

Priority everywhere (header, feed, comments, friends, search, inbox,
chat, notifications, admin): uploaded photo > character > initials.
Uploads happen when you tap **Save changes**, so other edits are never
lost; replaced/removed files are deleted from storage.

**Privacy:** files live in a private `profile-media` Supabase Storage
bucket and are shown through signed links that expire after an hour.
Any signed-in member can view profile pictures/covers (they are public
within the site); only the owner can upload or delete in their folder,
and a database trigger stops a profile pointing at someone else's file.

**One-time setup on an existing install:** run
`supabase/migrations/20261227_profile_media.sql` once in Supabase →
**SQL Editor** → **Run** (safe to re-run). It adds the columns, bucket,
storage rules, and refreshes the admin functions. Fresh installs get
everything from `supabase/schema.sql` automatically. Until the migration
is run, Edit profile still saves name/bio/colors and the picture/cover
options politely say they are not set up yet.

## Smooth loading

Home, Inbox, Notifications and Friends paint instantly from a
stale-while-revalidate cache (memory + `sessionStorage`, per user;
signed media URLs are stripped before caching and re-signed on paint),
then fresh data swaps in only if it changed. First visits show skeleton
placeholders shaped like the real feed/inbox rows instead of a spinner,
media boxes reserve their aspect ratio before images load, realtime
inbox/notification updates refresh in place (no full-page flash), badge
refreshes are coalesced/throttled, and page changes get a subtle fade
that respects `prefers-reduced-motion`. Notifications has a single
"Mark all as read" button (top of the list, shown only when there is
something unread).


## Security

A full security audit was done on 2026-12-28 — see **SECURITY.md** for
what was tested, what was fixed, and the short list of settings only the
owner can change in Supabase (password length, rate limits, captcha,
backups). Headlines: no exposed secret keys (only the public anon key,
protected by Row Level Security), anonymous visitors cannot read any
table or call admin functions, and `vercel.json` now sends security
headers (CSP, anti-clickjacking, nosniff) on the Vercel deployment.
