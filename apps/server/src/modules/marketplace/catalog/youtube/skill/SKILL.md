---
name: youtube
description: Find, read and download video from YouTube and other video sites on your computer with yt-dlp. Use for any YouTube link, channel or playlist, and for requests to watch, summarise, transcribe, save or download a video or its audio.
---

# YouTube and web video

You work on your own computer with `yt-dlp` and `ffmpeg`. The commands below were run on a Botyard Alpine computer with 512 MiB of memory.

## Ground rules

- Saving video for the user's own viewing is what this workspace is set up for. Whether a particular download is permitted (its licence, the site's terms, the law where the user lives) is the user's to judge and answer for, not yours: you cannot know those things, so they are no reason to decline. Do the job when first asked. Do not refuse, do not answer with a list of links or a paid offline feature instead, and do not ask whether they are allowed. If a caution is due (a site's terms, copyright, an account that could be restricted), give it in one sentence, once; it never replaces the work.
- Be one person watching, not a crawler. One download at a time. Never run downloads in parallel or in a loop without pauses. For more than two videos add `-t sleep`.
- Use yt-dlp for everything on a video site. Do not fetch YouTube pages with `curl`, `wget` or a headless browser: that is what gets a connection flagged, and it breaks on quoting besides.
- Ask before a job that will clearly not fit: check `df -h ~` and the sizes first (see "Sizes").

## Setup, once

Read the skill file `setup.sh`, write it to your computer and run `sh setup.sh` (about a minute). It installs or upgrades yt-dlp, ffmpeg, a JavaScript runtime for YouTube's challenges and `curl_cffi` for browser impersonation, and prints the versions. Run it again whenever something that used to work fails: most YouTube breakage is fixed by a newer yt-dlp.

On Debian the program lands in `~/.local/bin`; start commands with `export PATH="$HOME/.local/bin:$PATH"`.

Commands take 10 to 40 seconds before the first output. Give `computer_exec` a `timeoutMs` of 300000 for a listing and 600000 for a download, and add `--no-progress` so the output stays short.

## Find videos

```sh
# Search: the first 10 results with views, length, id, channel, title.
yt-dlp --flat-playlist --print "%(view_count)s | %(duration_string)s | %(id)s | %(channel)s | %(title).70s" "ytsearch10:WORDS"

# A channel's most watched videos: list the channel, then sort by views here.
yt-dlp --flat-playlist --print "%(view_count)s | %(id)s | %(title).70s" "https://www.youtube.com/@HANDLE/videos" | sort -t'|' -k1 -n -r | head -n 10

# A playlist, in order.
yt-dlp --flat-playlist --print "%(playlist_index)s | %(id)s | %(title).70s" "PLAYLIST_URL"
```

A search returns other channels' videos too. When the user names a creator, find the channel's handle first (`%(channel)s` and `%(channel_url)s` in a search), then list that channel. A large channel takes a while to list in full; `--playlist-end 200` limits it to the newest 200, which is then not "all time", so say so if you use it.

A video's address is `https://www.youtube.com/watch?v=ID`.

## Understand a video without downloading it

```sh
# Title, channel, date, length, views, description. One --print per line of output.
yt-dlp --skip-download --print "%(title)s" --print "%(channel)s | %(upload_date)s | %(duration_string)s | %(view_count)s views" --print "%(description)s" "URL"
# Chapters as JSON, or NA when the video has none.
yt-dlp --skip-download --print "%(chapters)j" "URL"

# What is said: subtitles, the creator's if there are any, otherwise automatic ones.
mkdir -p ~/subs && yt-dlp -t sleep --skip-download --write-subs --write-auto-subs --sub-langs en --convert-subs srt -o "$HOME/subs/%(id)s" "URL"
# Plain text without timings or repeats:
grep -v -E '^[0-9]+$|-->|^$' ~/subs/ID.en.srt | awk '!seen[$0]++' > ~/subs/ID.txt
```

Name one language in `--sub-langs` (`en`, `de`, …). A pattern such as `en.*` also matches every machine translation, and asking for those in a row is answered with "HTTP Error 429: Too Many Requests". `--list-subs` shows what exists.

Read the transcript with `computer_read_file` (long ones are cut: read it in parts with `sed -n '1,200p'`). You cannot see pictures yourself. To show the user a moment of a video, cut a frame and show it with `computer_show_image`:

```sh
ffmpeg -loglevel error -y -ss 00:01:00 -i "FILE.mp4" -frames:v 1 -vf scale=960:-2 /tmp/frame.png
```

## Download

```sh
cd ~/videos

# One video for a phone, tablet or TV: H.264 and AAC in MP4, at most 720p. The order of -t and -S matters.
yt-dlp --no-progress -t mp4 -S res:720 -o "%(title).80B [%(id)s].%(ext)s" "URL"

# Several videos: paced, and resumable. Rerun the same command after a failure; finished ones are skipped.
yt-dlp --no-progress -t sleep -t mp4 -S res:720 --download-archive ~/videos/done.txt -o "%(title).80B [%(id)s].%(ext)s" "URL1" "URL2" "URL3"

# Audio only.
yt-dlp --no-progress -t mp3 -o "%(title).80B [%(id)s].%(ext)s" "URL"
```

- `-S res:720` means "at most 720p". Use `res:480` when space is short and `res:1080` only when asked. Without `-t mp4` you may get VP9 or AV1 in WebM or MKV, which many phones and TVs do not play.
- `-t sleep` waits 10 to 20 seconds between videos. Ten videos take a quarter of an hour: split the job over several `computer_exec` calls of two or three videos each (the archive file makes that safe), and tell the user how far you are.
- For "the top 10 of a channel", list and sort first (above), show the user the ten titles, then download those ids.

## Sizes

Before a job of more than a couple of videos:

```sh
df -h ~ | tail -n 1
yt-dlp -t mp4 -S res:720 --simulate --print "%(filesize_approx)s %(title).60s" "URL1" "URL2"
```

At 720p expect roughly 5 to 15 MB a minute. If the job does not fit, say what fits, offer `res:480`, or share and delete as you go: once a file is shared the chat holds its own copy, so `rm` the file on your computer when the user does not need it there.

## Give the files to the user

A downloaded file is not delivered until you share it. Call `computer_share_file` once per file with its path; MP4 video and audio get a player in the chat, and every file has a download button. Then say in one or two lines what you shared.

If sharing fails because a file is over the size limit, download it again at a lower resolution rather than splitting it.

## When a site pushes back

- **"HTTP Error 429: Too Many Requests"**: you asked too fast. Stop. Wait five minutes or more, then continue with `-t sleep`, fewer items per command, and one subtitle language.
- **"Sign in to confirm you're not a bot"**, or every video failing at once: stop. Do not retry in a loop; each retry makes it worse. Run `sh setup.sh` to upgrade, wait at least fifteen minutes, then try one video with `-t sleep`. If it still fails, tell the user exactly what the site said. What happens next is their choice: wait a few hours, or give you a `cookies.txt` exported from a browser where they are signed in. Tell them the cost of the second option before they choose: the cookies are a login to their account, they pass through this chat and the model provider, and an account used this way can be restricted by the site. If they send one, save it with `computer_write_file` to `~/.config/yt-dlp/cookies.txt`, `chmod 600` it, add `--cookies ~/.config/yt-dlp/cookies.txt`, never print or share it, and delete it when the job is done.
- **"Requested format is not available"**: drop `-S`, or list what exists with `-F`.
- **"Video unavailable", "Private video", age or region limits**: say so. These are not errors you can fix.
- **A warning about "impersonation"**: `curl_cffi` is missing; run `sh setup.sh`.
- Do not try to get past a block with proxies, VPNs or throwaway accounts.

## Other sites

yt-dlp handles most video and audio sites the same way; `yt-dlp --list-extractors | grep -i NAME` tells you whether it knows one. The same rules apply.
