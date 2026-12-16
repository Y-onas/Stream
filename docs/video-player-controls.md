# Video player controls

The public player owns its controls inside the video frame. The same custom controls remain visible during authorization and buffering; the video element is created only after authorization supplies its URL. Native controls are disabled from the element's first render. Play/pause, ±10-second skips, the seek bar, volume, settings and fullscreen operate on that existing element and authorized stream URL.

Playback speed supports 0.5×, 0.75×, 1×, 1.25×, 1.5× and 2×. Each new video starts at 1× with sound on. Speed and sound are independent, and preferences survive transport recovery within the same video. Speed changes do not create another playback session or impose a network throttle.

The current delivery service supplies one original file per video. Quality therefore displays only that original's decoded resolution, read from `videoHeight` after metadata loads (or “Original stream” until known). No Auto/adaptive or alternate-resolution options are advertised without corresponding media sources. This change adds no transcoding, caching or backend variants.

Keyboard shortcuts on the player: Space/K play or pause; left/J rewind; right/L forward; M toggle sound; up/down adjust volume; F fullscreen. Escape closes settings and returns focus. Speed choices support arrow/Home/End navigation. Mobile menus scroll within the player when necessary.

Seeking shares the existing 250ms coalescing queue and bounded recovery logic. Timeline dragging and repeated skip taps retain their latest target, preserving Range playback, authorization renewal, progress and qualified-view events.

### Recovering from interrupted streams

The streaming service retries a temporary Telegram message lookup once within the original request deadline. It respects Telegram rate limits and stops on missing messages or access denials. If the source enters cooldown, the API reports the remaining wait in the `Retry-After` header.

The player checks the authorized stream with HEAD after a media error or a 20-second stall. HEAD can verify metadata even when GET fails to retrieve the first video bytes. In that case Chrome may report an unsupported source. The player retries the media request on the same session, up to six reloads within a 45-second recovery window. A repeated decoding failure can stop recovery sooner. During a reload the player requests playback immediately if the viewer was playing, and restores the target time when metadata arrives. A paused viewer stays paused.

Opening a video automatically requests playback **from the beginning** once its authorized source exists, without waiting for saved progress, metadata or a second Play click. Existing unfinished progress is read independently and offered as an optional “Continue from …?” Resume button. Ignoring or dismissing it leaves current playback untouched. The suggestion expires 20 seconds after the first actual playing event (or earlier if playback reaches the saved position). Authorization and initial buffering do not consume that window; subsequent buffering/playing events never extend it. A delayed progress response only updates the suggestion; it never seeks or restarts the video, and cannot reopen an expired suggestion. There is one automatic attempt per element/source, so rerenders, focus refreshes and StrictMode effect replays never undo a manual pause. Retry creates a new element and gets a new attempt.

Resume uses the current media element, loaded metadata/seek index and whatever bytes its browser buffer already contains. It seeks directly to the saved time without replacing the source, calling `load()`, creating another playback session or resetting speed/sound. If selected before metadata arrives, the existing transport retains the target until duration is known. This is background preparation of progress and reuse of browser buffering, not a hidden second video download: the current per-session upstream policy permits one active read, and a competing speculative download would impair primary playback. An unbuffered destination still requires normal HTTP Range retrieval; instant access to every saved position is not promised.

Sound remains on. If the browser rejects `play()` with `NotAllowedError`, the player shows an explicit Play fallback; it never silently mutes or changes browser permissions. Source errors use the existing bounded recovery. Early Play intent is retained even if a network error happens before the first frame, while actual pauses still prevent automatic resumption. [Chrome autoplay policy](https://developer.chrome.com/blog/autoplay/) explains when a user interaction is required.

Attaching controls does not replace the media element, reset its source, call `load()`, or rewrite unchanged playback preferences. Preload remains metadata-only; authorization still runs before a media URL is supplied. Known non-members still receive no media element or media URL.

## Original-file delivery

The player requests automatic buffering when authorized playback begins.
It measures contiguous media at the current playhead, excluding gaps and
previously watched positions. The target is two seconds on startup with at
most 800 ms of additional waiting, and five seconds after a jump with up to
five seconds of additional waiting. Repeated stalls within 30 seconds raise
the target to eight and then ten seconds, with a maximum eight-second hold.
Targets account for playback speed and the remaining video length. A user
pause cancels automatic resume. Buffering time does not earn watch credit.
The same video element and authorized URL supply all bytes.

Clicking a card passes its public metadata to the player in memory, including cards on later catalogue pages. Direct links can fetch the title alongside the catalogue. Playback still waits for server authorization before the browser receives a stream URL.

For large viewer requests the Go service normally starts two 128 KiB reads together. Only the first must complete before sending success headers. Subsequent reads grow at aligned offsets up to 1 MiB each, with up to four in flight while building a reserve. Go writes the exact requested bytes in order, in blocks of at most 64 KiB. Disconnect and authorization revocation cancel all outstanding reads. Healthy streams skip the source status write. After a source cooldown expires, Go reports recovery only after flushing the first bytes to the API. The API checks that the source is still eligible for recovery.

Each production HTTP request creates a fresh Telegram backend, whose constructor already resolves the document. Its one-use request provider reuses that fresh metadata rather than immediately making the same lookup twice. Further opens resolve again, document replacements are still rejected, and each reader receives an independent metadata copy. The long-lived development CLI retains its per-request metadata refresh. This removes one Telegram lookup from startup without retaining media bytes or sharing request state.

`TestViewerDeliveryTiming` compares sequential and parallel delivery of an 8 MiB fixture with simulated 80 ms latency and 8 MiB/s per independent connection. It checks first write, first MiB, total time, peak reads and exact byte delivery. Actual startup also depends on authorization, Telegram, available bandwidth and the video's layout. See [Telegram file downloads](https://core.telegram.org/api/files#downloading-files).

Production requests now borrow reusable Telegram connection pools scoped to the authenticated client, while keeping request-private metadata and readers. Finishing a request leaves the transport available for later videos and viewers; reconnect/shutdown closes the owner. This retains no video bytes. See [Telegram connection reuse](telegram-connection-reuse.md) for configuration, cancellation and lifecycle details.

Larger parts cannot reduce the source bitrate or remove Telegram/network limits. For example, a 1 GB original lasting eight minutes averages approximately 16.7 Mbps before overhead. At 2× playback it needs approximately twice that delivery rate. The selected policy retains original quality and improves delivery only; slower connections may still buffer. No fake lower-resolution choices are shown.

Verification includes unit tests for automatic startup, browser-policy rejection, seek coalescing, transport recovery and independent media preferences; production builds; Go tests for exact bytes, small initial writes, larger subsequent parts and cancellation; and browser checks against the actual built frontend with an isolated synthetic MP4 fixture. Separate authorization/media delays verify that custom controls exist before a media URL and that a video-card click starts playback without another Play click. Desktop, 390px and 320px layouts were inspected. Live Telegram/VIP playback was not exercised as part of these UI checks.
