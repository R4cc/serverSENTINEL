# Changelog

## 26.12.18 - 2026-12-25

- **Console:** Returning to the console no longer shows old lines and then jumps to the newest ones. It keeps receiving output while you are on another page of the same server, and coming back from Settings or Nodes shows the output once it is up to date.
- **Console:** If you have scrolled up, resizing the window or rotating your phone keeps you at the lines you were reading.
- **Console:** The output no longer goes blank for a moment when the panel starts a new console history.

## 26.12.17 - 2026-12-25

A maintenance release. The code behind servers, nodes, mods, exports and the web interface was simplified, with about 2,000 fewer lines. The protocol between panel and nodes is unchanged.

- **Nodes:** The panel and remote nodes now start, stop and monitor servers with the same code instead of two copies. When a node refuses an upload, the panel stops sending it at once.
- **Mods:** Opening an install review while more search results were loading no longer leaves the search stuck.
- **Exports:** A failed download from a remote node is always closed, even if its target folder cannot be created.
- **Signing out:** Signing out clears everything the page had loaded, as an expired session already did.

## 26.12.16 - 2026-12-24

A visual polish release. Nothing moves to a new place and no features change.

- **Controls:** Button and field labels no longer run words together, fields show one focus ring instead of two, and all dropdowns share one arrow. Buttons respond when pressed, menu items fit their menu, and toast close buttons are easier to hit.
- **Readability:** Small labels, badges and error texts have more contrast, and the smallest timeline text is larger. A starting server is amber everywhere.
- **Overview:** Grouped timeline markers no longer overlap, the end marker of an open session is no longer cut in half, and loading placeholders match the layout that replaces them. A failed load is reported once instead of twice.
- **Mods:** Switches and version buttons no longer run off the edge on medium-sized windows, long version numbers wrap instead of being cut, and the update history fits on tablets.
- **Files:** Tablets show more files, long folder names in the path end in "…", and the list for choosing an extraction folder is a plain list instead of a stack of blue buttons. On phones, the editor no longer shifts when you start typing.
- **Settings and properties:** Rows, switches and facts line up, and the save bar says when a port error is blocking it. Memory and port fields have the same height as the others.
- **Nodes and schedules:** Node status is written out properly, empty nodes no longer show a box inside a box, and the schedule editor uses one field style with all seven weekdays in one row on phones.
- **Creating a server:** The steps span the full width and keep their names on tablets, and an invalid port is outlined in red.
- **Export and import:** Export rows stay on one line and buttons are no longer cut off on phones.

## 26.12.15 - 2026-12-24

A console release. Update your nodes too: the fixes for remote servers restarting need the new version on both sides.

- **Live output:** The console of a server on another node keeps following it through stops and restarts, without repeating or losing lines. A slow connection catches up instead of skipping output, and one broken viewer no longer stops the others.
- **History:** A newly opened console starts with up to 5,000 lines instead of 200.
- **Reconnecting:** Lost connections are noticed within about 25 seconds, and the console reconnects as soon as your device wakes up or is back online. When Docker or a node is unavailable, it retries at growing intervals and no longer flickers between states.
- **Commands:** A failed command comes back to the prompt with the real reason. A short interruption no longer clears what you are typing, Enter while another command is sending queues the next one, and two commands in quick succession no longer block each other. Control characters are rejected, because Ctrl+C would have stopped the server.
- **Display:** Colors no longer run into the following lines, text such as `R&D` and links with `&` stay intact, dark colors are readable, and copied or downloaded output is free of color codes. An empty console says so instead of staying black.
- **Phones:** Scrolling keeps its momentum, and the prompt no longer triggers zoom in landscape.
- **Speed:** The page freezes about half as long while loading 25,000 lines, and the panel needs about a quarter of the processor time for large bursts of output.

## 26.12.14 - 2026-12-24

A second performance release, which also corrects problems introduced by the first one in 26.12.12.

- **Monitoring:** One unresponsive node can no longer stop the panel from monitoring every other server, and a server you just stopped is no longer started again from an outdated record. Docker is asked less often when several parts of the panel need the same answer.
- **Timeline:** Opening, moving or refreshing a seven-day timeline no longer freezes the panel for about half a second.
- **Mods:** Checking for updates asks Modrinth in bulk. In a test with 300 mods it took 2 seconds instead of 90.
- **Exports, downloads and ZIP extraction:** Servers with many small files are packed about three times and unpacked about twice as fast. Export estimates no longer reuse file sizes from a server that started meanwhile.
- **Web interface:** The overview loads sooner, switching pages no longer reloads parts you cannot see, and the live timeline redraws half as often. Schedule countdowns are right as soon as you return to a hidden tab.
- **Memory:** Busy consoles need about half the panel memory. Large exports may briefly use about 65 MB more.

## 26.12.13 - 2026-12-24

A bug-fix release. Stopped Minecraft containers are recreated on their next start to pick up corrected Java options; world files are not touched.

- **Starting and stopping:** Fixed Java options added in 26.12.10 that kept some servers from starting, mainly with small heaps, custom G1 or experimental flags, or Java agents. A node no longer kills a running server without saving when it replaces its container, servers whose container was deleted start again, and remote starts, large copies and deletes are no longer reported as failed after 15 seconds. Docker start and stop requests no longer fail on a reused connection.
- **Networking:** New and recreated Minecraft containers no longer copy the panel's or node's own network names and static address.
- **Nodes:** Failed node updates and server creations are reported and cleaned up. A late connection no longer uses up the join token, and deleting a node removes the data it left behind.
- **Schedules:** Predicted runs are right across clock changes, malformed cron fields are rejected, and player checks work for stopped servers and after a restart inside a run. The nightly restart template restarts at 04:00 instead of 04:05.
- **Import, export and files:** Servers with edited settings or Start and Stop schedules can be imported again, and an import restores the exact server JAR that was exported. Downloads survive files that grow meanwhile, and extracting a ZIP replaces each file in one step.
- **Mods:** Large JARs are no longer cut off after 15 seconds. Fixed required dependencies being skipped or installed twice, wrong restart notices, mod checks that never finished after a Modrinth outage, and more than 100 safe updates failing at once.
- **Players and timeline:** The player list survives servers above their player limit and brief Docker errors, ping and location fill in on quiet servers, and chat messages or old log lines no longer create timeline events.
- **Editing files:** Unsaved edits and the open folder survive a short node outage or missed heartbeat, the browser asks before closing a page with unsaved edits, and finished uploads no longer pull you back to another folder.
- **Web interface:** Reloading keeps the selected server, status is fresh after every action, background jobs survive a failed status check, and a failed sign-out says so. Errors show their real reason instead of "Internal server error". Heap sizes can be typed normally, the ping chart labels no longer overlap, and labels, spacing and small-screen layouts are more consistent.
- **Security:** Request checks can no longer be bypassed with an encoded path, sign-in is checked before a request body is read, and reverse proxies that forward `ws` or an explicit default port are accepted.

## 26.12.12 - 2026-12-24

- Broad speed and throughput improvements across storage, streaming, archives, mods, players, schedules, and the web interface:
  - **Storage, auth & HTTP:** Tuned SQLite WAL pragmas (`synchronous=NORMAL`, `temp_store=MEMORY`, bounded mmap/cache), added 7 composite/pruning indexes (schema 26), cached prepared statements across repositories, buffered player head access-time touches, sped up session cookie lookup and user hydration, added in-memory SPA fallback serving, and cached icon extension lookups.
  - **Docker, console & node pipeline:** Added a keep-alive Unix socket HTTP agent for Docker API requests, eliminated O(n²) buffer copies in Docker log demultiplexing, switched the panel console buffer to a bounded growing ring buffer with serialize-once multi-viewer fan-out, bounded fleet polling concurrency, and reduced remote node observation syscalls and protocol allocations.
  - **Files, archives & import/export:** Replaced `yazl` with a hardware-accelerated (`zlib.crc32`) streaming ZIP/ZIP64 writer with 256 KiB buffers and smarter store-vs-deflate compression, parallelized ZIP extraction and directory/export tree scanning with bounded concurrency, and overlapped multi-server import/export operations.
  - **Mods, Modrinth, players & schedules:** Deduplicated in-flight JAR hashes and Modrinth lookups, batched icon project metadata and dependency prefetches, parallelized multi-dependency JAR installs and mod history archival, added an in-memory LRU cache for player heads, switched TAR extraction and login log scanning to zero-copy/fast-scan paths, and cached schedule cron/timezone evaluations per minute.
  - **Web frontend:** Moved console log ingestion to an imperative ring-buffer store so live log bursts no longer re-render the app shell or prompt, added safe in-flight `GET` request deduplication, memoized hot tables/charts and shared `Intl` collators/formatters, and reduced redundant ECharts resize and timeline diff work.

## 26.12.11 - 2026-12-22

- Fixed servers that could not start on hosts that refuse the network and open-file tuning added in 26.12.10, such as rootless Docker or older kernels. Docker often reports this only when the container starts, so the panel and nodes now recreate the container without the tuning at that point too.
- Fixed custom Docker images being mistaken for a recent Java version because of a number in their tag, such as `ubuntu:22.04`. An older Java in such an image was given a startup flag it does not know and refused to start.
- Java arguments that are too long now say so instead of reporting unsafe shell characters, and a launch option that Java ignores is no longer added.

## 26.12.10 - 2026-12-10

- Optimized Minecraft server runtime performance, startup speed, connectivity, and latency sensitivity across both local and remote nodes:
  - Added heap-adaptive Aikar G1GC defaults, matched `-Xms4G -Xmx4G` initial memory defaults, `-XX:+PerfDisableSharedMem` Docker safepoint I/O protection, `-XX:+DisableExplicitGC`, `-XX:+UseStringDeduplication`, `-XX:+UseNUMA`, `-Djava.net.preferIPv4Addresses=true`, and JDK 19+ Dynamic AppCDS caching (`cache/.serversentinel-cds.jsa`) while preserving all operator JVM overrides and raising the Java arguments limit to 2048 characters.
  - Applied container-level Linux network sysctl tuning (`somaxconn`, TCP keepalive, fast FIN cleanup, `tcp_slow_start_after_idle=0`) and raised `nofile` limits to 65536 with automatic fallback on restricted Docker daemons.
  - Provisioned new Minecraft servers with `use-native-transport=true`, `sync-chunk-writes=false`, `network-compression-threshold=256`, and `region-file-compression=lz4` on Minecraft 1.20.5+.
  - Reduced container startup, restart, and monitoring overhead by switching Docker stats polling to non-blocking `one-shot=true` with per-container CPU delta tracking, removing duplicate container inspects, shortening start/restart stability polling, caching the TCP RTT probe archive, and adding dual-stack IPv4/IPv6 Minecraft Query with fail-fast route errors and per-instance preferred-endpoint caching.

## 26.12.9 - 2026-12-09

- Dependency updates: the Docker runtime image now builds from Alpine 3.25, and Fastify plugins (`@fastify/compress`, `@fastify/helmet`, `@fastify/websocket`), `ws`, Vite, the CodeMirror editor packages, `lucide-react`, and the Cascadia Code font received minor and patch updates.

## 26.12.8 - 2026-12-09

- Lower container memory usage for both node and panel/frontend modes: enabled `--optimize-for-size` and bounded V8 young-generation semi-spaces (`NODE_OPTIONS=--max-semi-space-size=4`) in the Docker runtime image, bounded SQLite page cache/WAL/mmap/temp memory with periodic `PRAGMA shrink_memory`, and bounded HTTP Brotli/zlib compression encoder windows.
- Smaller startup module footprints: detached panel-only services from `nodeAgent`, lazy-loaded archive (`yauzl`/`yazl`), GeoLite2 (`@maxmind/geoip2-node`), Modrinth, JAR provider, and local all-in-one runtime modules on demand, and trimmed large console log tail reads before decoding.
- Tighter steady-state caches: compacted cached Modrinth project and version payloads (dropping unused markdown bodies, galleries, and changelogs), bounded runtime provider and Modrinth search/version caches with expired-entry pruning, cleared trimmed console ring slots and expired overview file caches, and pruned deleted-server tracking state across coordinators.
- Smaller Docker image: switched the distroless runtime stage from Debian glibc/upstream Node to a `scratch` rootfs built from Alpine 3.24's dynamically linked Node 26 (`nodejs-current`) with `icu-data-en`, pruned `tzdata`, `ca-certificates-bundle`, and `better-sqlite3`'s native musl prebuild, stripped unused ESM dual-builds and comments from shipped server output, omitted `package-lock.json` and declaration files from the runtime image, and consolidated runtime layers.
- Fixed the Mods page on phones leaving a blank gap above the mod list, and restored layout rules that pages outside the console, files and nodes views relied on, by loading shared styles with the initial stylesheet again.

## 26.12.7 - 2026-12-09

- Faster web interface and smaller transfers: added weak ETags and `304 Not Modified` handling for polled JSON API endpoints, enabled Zstandard compression for dynamic API responses on supported Node runtimes, and raised static Brotli precompression to quality 11.
- Faster console streaming and rendering: enabled bounded WebSocket deflate compression and 16 ms live log frame coalescing for `/ws/console`, switched the panel console buffer to amortized O(1) trimming and O(1) cursor lookups, batched Docker log resume chunks without redundant hash copies, streamlined terminal ANSI formatting into a single pass, and memoized the app shell and command prompt so streaming output no longer re-renders surrounding chrome.
- Parallelized independent I/O in `/api/app`, `/api/context`, and local server status reads, skipped redundant latest-sample queries in timeline responses, and avoided unnecessary UI re-renders when periodic polls return unchanged data.

## 26.12.6 - 2026-12-07

- Quieter, plainer interface. The sidebar's node-update dot no longer pulses, banners, loading states and the danger zone use flat tints instead of gradients and stripes, the sign-in panel is a solid surface, and player map markers only glow when hovered or selected.
- Removed labels that repeated the heading under them (sign-in setup, onboarding, mod details, Add mods, node details). Mod search no longer marks every result **Compatible**; only results that need attention get a badge. Settings says where Appearance, Console and Modules choices are saved in the section description instead of a pill.
- Plainer wording: the file editor talks about locking a file and editing sessions instead of edit leases, error logs open with **Show error details**, and the Players page, the Query port and onboarding describe what to do rather than how the panel works inside.

## 26.12.5 - 2026-12-06

- Interface polish and consistency pass across every page. Highlights:
- Extracting a ZIP now asks first, because it replaces files with the same name. A failed import can be uploaded again from the error, and the import dialog only offers the panel's own node.
- Mods search stops retrying a failed page in a loop and offers **Retry loading more**. Mod history no longer shows "No changes recorded" when it failed to load, and stacks into cards on phones.
- Files keeps keyboard focus when opening folders and after context-menu actions, and the read-only editor styling now applies.
- Settings keeps the credential editor open when saving fails. Onboarding's **Open integrations** lands on Integrations, and Finish setup reports a failed save.
- The version switch hides the previous version's loader builds while new ones load, and its result no longer claims everything moved over when mods were skipped or failed.
- Schedules can no longer turn a weekly schedule into a daily one by clearing the last day. Run logs say **Unavailable** instead of loading forever, and empty states wait for data.
- The node drawer and Add node wizard tell a connected-but-unready node apart from a ready one. The fleet player total says when it is not fully current.
- Overview: a pinned reading clears when the timeline moves, the Network band uses the right color and labels for each direction, and a stale empty player list is no longer called up to date.
- Players: the latency range buttons match the plotted range, the connection chart follows the theme, and scrolling past the map no longer zooms it (use Ctrl + scroll or pinch).
- Shell: choosing a server from the phone menu closes it, toasts leave the menu button tappable, confirmation buttons stay on screen in short windows, switches have larger touch targets, and dark-theme error text has better contrast.

## 26.12.4 - 2026-12-01

- Updates dependencies, including `@fastify/static` 11 for serving the web interface, `@fastify/rate-limit` 11.3, and newer CodeMirror, Vite, and icon packages.

## 26.12.3 - 2026-11-29

- Downloads from the file manager no longer have a size limit. Files and folders larger than 512 MiB used to fail; they now stream to the browser at any size, including from remote nodes, which now allow a download up to six hours to finish instead of two minutes. The `SERVERSENTINEL_FILE_DOWNLOAD_MAX_BYTES` setting is gone.
- Sidebar navigation entries are 20% taller, which gives the page list more room to breathe and a larger click target.

## 26.12.2 - 2026-11-28

- Panel and node processes start faster by loading only their runtime. The panel reads historical resource samples on demand and does less work to reconcile local servers.
- The browser loads workspaces as you open or focus their navigation, and Console no longer refreshes Overview behind the scenes.
- The Docker image ships only the Node.js variants of its cache dependency.

## 26.12.1 - 2026-11-27

- Packages the latest permission, file handling, scheduling, console, and interface fixes for production.
- Opening the navigation on tablets keeps scrolling inside the workspace, including when Overview shows repeated events.

## 26.11.15 - 2026-11-27

- **Security:** the exemption that lets mod icons load without the `X-Requested-With` header now applies only to the mod icon route. Before, any GET request whose address merely contained `/mods/icon` skipped that check.
- Identifying a manually uploaded mod for its icon now reads the jar as a stream instead of loading the whole file into memory, which keeps memory flat when a mod list holds large unidentified jars.
- Internal restructuring with no visible change: shared helpers moved out of the mods, Docker and logging modules so other parts of the panel no longer load them, and duplicated browser-storage code was merged.

## 26.11.14 - 2026-11-27

- **Security:** an account that holds "manage users" but not every permission can no longer grant permissions it lacks itself, or change, reset the password of, or delete an account with more access. Before this, such an account could make itself an administrator.
- Saving a setting no longer deletes lines from `server.properties` that use the `key:value` or `key value` form. Comments, blank lines and the order of other settings are kept, and only the changed settings are rewritten.
- Cron steps that start at a number, such as `5/15`, now run at 5, 20, 35 and 50 minutes past the hour instead of only at 5 past. A schedule for February 29 shows its next run, even when that is years away.
- Downloading a folder keeps file names in any script, so `日本.txt` and `中文.txt` no longer both become `__.txt` and overwrite each other. Names that still clash get a numbered suffix, such as `notes (2).txt`. Folders containing a file whose name starts with `..`, such as `..backup`, can be downloaded again.
- A ZIP that holds both a file and a folder of the same name is refused before extraction. Previously the extraction failed partway and left files behind.
- An import that has to copy between disks no longer leaves a half-copied server folder behind when the copy fails.
- Console output from remote nodes no longer shows `�` in place of accented or other non-ASCII characters that Docker split across two log frames.
- Sizes just under a unit boundary read "1 MiB" rather than "1024 KiB", and a missing size reads "Unknown" instead of "NaN undefined". Files with an unreadable modified date sort as the oldest, and a schedule due in just under a day reads "in 1d" instead of "in 24h".

## 26.11.13 - 2026-11-27

- The Overview's Mod updates card now says "Could not check for updates" and gives the reason when the first update check fails, instead of reporting "No updates found".
- Refresh on the Nodes page is disabled and reads "Refreshing…" only while a refresh is running, so a double click no longer sends two refreshes. A failed refresh no longer shows "Node status refreshed" next to the error.
- Abort on a running export is disabled as soon as it is pressed, so a second click no longer sends a second cancel request.
- Copying console output, or a selection with Ctrl+C, now says so when the clipboard refuses the copy.
- Pressing Escape in a search field on a page now clears it everywhere, not only in the file filter. Inside drawers and dialogs, Escape still closes them.
- Every icon-only button shows its name as a tooltip on hover, and the file editor's Save button mentions the Ctrl+S (⌘S) shortcut.
- Failed mod installs, updates, uploads and toggles, Integrations settings and version switches show a clear message instead of a blank or "undefined" error. Busy labels use the same "…" style everywhere.
- Role and runtime status badges use the same 12px text as other badges (the Users table showed roles at 10px), and keyboard focus rings use the shared focus style.

## 26.11.12 - 2026-11-23

- The Docker image now runs on Node.js 26 (previously Node.js 22) and builds its network probe on Alpine 3.24.
- Updated server and web dependencies, including Fastify plugins, better-sqlite3 and ws. This also resolves two moderate security advisories in the `glob` and `minimatch` packages.
- Oversized mod downloads are still stopped at the size limit without reading further ahead under Node.js 26.

## 26.11.11 - 2026-11-23

- Event markers on the Overview timeline no longer draw on top of each other. Markers that would touch are combined into one, and its count and popover list every event it holds.
- The Mod updates and Schedules cards are only as tall as their rows, instead of leaving a large empty area under a single update or schedule.
- The Free Space tile's warning reads "Only 8% left" and is no longer cut off. The 10% threshold is in its tooltip.
- On phones, server events without details no longer spend a line on a dash.

## 26.11.10 - 2026-11-23

- Fixed **Next: Review & Create** in the create-server wizard starting server creation straight away instead of opening the review step. Pressing Enter in a field now moves to the next step and never creates the server before it has been reviewed.
- The wizard no longer opens with "Display name is required" on an empty form. The message appears once the field has been left or Next is pressed, and Next moves focus to the name.
- The wizard lines up with the page title and Cancel button, the last step's title sits beside its number, and completed steps show a visible check in the dark theme. On phones the steps are one compact row of numbers, and the node details, memory values and review summary fit the screen.
- The resources step says why Next is unavailable, such as an unaccepted EULA, beside the button. The review lists values without stray divider lines and shows "None" when no additional ports are configured.
- When server creation is unavailable, the page explains why at the top. In demo mode every step can now be explored, and only the final Create Server button is withheld.

## 26.11.9 - 2026-11-23

- Switch version no longer disables mods that publish only beta or alpha builds when a matching build exists for the new Minecraft version. A mod already running a beta or alpha build is now checked and updated within that channel. When a version exists only in a less stable channel than the mod follows, the review says so instead of claiming nothing is published.

## 26.11.8 - 2026-11-23

- The Overview no longer redraws in the background while the console streams output, so a busy console scrolls more smoothly.
- Hovering the Overview timeline no longer redraws the player sessions and charts on every pointer movement.
- The installed mods list redraws only the rows that change, so an update check or pointing at a row stays responsive on large installations.
- Sorting large folders in Files and searching a long player roster are faster.
- Settings stops checking whether the UI cache can be cleared while its tab is in the background.

## 26.11.7 - 2026-11-22

- Mods and plugins installed as a dependency now link to what needs them. A library's row says **Required by** and names the mod, and one click opens that mod. A library several mods share opens a menu of them. Pointing at any row highlights the mods it is linked to.
- Mod details has a **Dependencies** section listing what the mod requires and what requires it. Each entry opens that mod in place. It also says which mods stop loading if this one is disabled or removed.
- Disabling a library now marks the mods that need it as **Missing dependency** right away, and the library's own row warns **Needed by** until it is enabled again. Removing a library names the mods that will stop loading in the confirmation.

## 26.11.6 - 2026-11-16

- Added **Switch version** to server Settings. It opens a dialog to pick a new Minecraft version and Fabric loader or Paper build, then checks every installed mod or plugin against it before anything changes: those with a matching version on Modrinth switch to it, newly required dependencies are installed, and anything without a compatible version — or that cannot be checked — is disabled rather than deleted. A review step lists what will happen and why, warns before a world downgrade, and a final overview reports what was updated, installed and disabled. The Java image follows the new version unless a custom image was chosen.
- Minecraft and loader versions on the Settings page are now read-only and change only through Switch version, so a version change can no longer leave mods behind on the old version.

## 26.11.5 - 2026-11-10

- The Update and Review update buttons on installed mods now line up in a column instead of shifting with the length of each mod's new version.

## 26.11.4 - 2026-11-10

- Stop is now an outlined button with a red label that fills only on hover, so it no longer outshouts each page's own main action; the confirmation dialog still asks before stopping.
- Switches, sliders and checkboxes use the saturated accent when on in both themes, and off tracks have a visible edge. Unavailable filled buttons such as Add node turn plain grey instead of a washed-out colour, and dark panels sit a step further off the background.
- Settings places each control right beside its label, and sliders fill with the accent and have a visible thumb in both themes. Nodes fills wide screens with up to three columns of node cards; a running server and an online node are shown without a status pill, and an update a visitor cannot apply is a note instead of a greyed-out button.
- Overview CPU and memory charts summarise dense data into an average line with a faint min–max band and show the current value and window average beside each chart. The player timeline no longer prints clock times under every session, past sessions are grey instead of alarm red, automation runs no longer share memory's purple, stacked event icons no longer collide, and its scroll indicator is a thin track.
- The Free Space tile says how much is left and when it warns.
- Players shows country flags on every system, badges location accuracy only when it is approximate, shows a connected player's status once, as "Now" in Last seen, and colours ping from green through plain to amber and red.
- Schedules shows recent runs as a card beside the schedule table on wide screens, one row per run, uses the same "5 hours ago" wording as the table, wraps long descriptions instead of cutting them off, and gives the name column the spare width.
- Mods keeps a mod's new version beside its Update button, labels the actions column, lines up the details arrows, shows Healthy as quiet text, and colours an available update indigo so amber means a pending restart.
- Files gives the name column about half the table so dates and sizes stay near the file names, with lighter row icons.
- Properties places the start-on-boot switch beside its label and labels the heap scale in even steps at their true positions.
- The console dims timestamps and colours warning and error lines.
- Summary numbers are larger, secondary text is brighter in the dark theme, small labels and badges are slightly larger and better spaced, and the sign-in form drops its redundant "Required" tags.

## 26.11.3 - 2026-11-10

- Redesigned the interface around a quieter, denser look: neutral flat surfaces with hairline borders, a sidebar that follows the light or dark theme, a neutral highlight for the current page, sentence-case labels, and smaller desktop controls. Touch screens keep finger-sized controls.
- Redesigned the sidebar as a quiet list: a compact header, a "Server" label in place of divider lines, a slimmer server switcher, flat page rows without the indent guide, the panel version as plain text, and the account shown by its initial. The collapsed rail is narrower.
- Glass is now reserved for layers that float above the page: menus, dialogs, drawers, tooltips, toasts and sticky bars. It is a soft blur with no refraction, and page panels are opaque.
- Added Translucency and Contrast sliders under Settings > Appearance. Translucency sets how see-through floating layers are, down to fully solid; Contrast strengthens secondary text and borders. Both are saved in this browser.
- The system's reduced-transparency preference now makes every floating layer solid.

## 26.11.2 - 2026-11-10

- Redesigned the installed-mods update action: the new version now sits beside a solid Update button instead of inside a split, input-like control, and review-required updates use the same layout.

## 26.11.1 - 2026-11-03

- Kept action menus open when their button's focus scroll finishes, while still closing them when scrolling moves the button.
- Fixed the page title overlapping its divider and centering itself on tablet widths.
- Reorganized the Mods toolbar and installed-mod cards on tablets so actions read in desktop order and no control sits alone on an empty row; detail arrows now line up on the right edge whenever the navigation is collapsed.
- Removed a doubled divider under the Server Timeline header and lined up the Overview card headers.
- Kept memory chart axis labels evenly spaced and round instead of overlapping at the bottom.
- Fixed additional port bindings in Properties stacking into a column unless Schedules had been opened first, and lined their label up with the other fields.
- Polished Settings, Nodes and the user dialogs: aligned the System tab rows, kept the Optional badge and help buttons from enlarging their rows, kept the role preset note under its field, and put the two password fields side by side.
- Host and panel memory now read in GiB instead of thousands of MiB.
- Selecting a file no longer pushes the file list down, which on tablets made a double-click open the row below the one clicked.
- New folder, Rename and Duplicate now put the cursor in the name field, with the name selected up to its extension.
- Polished Files: the column headings line up with their values, the folder count says "1 item", folders no longer show an empty preview, and files that cannot be previewed say why instead of repeating "Preview unavailable".
- Lined the file editor's status row up with the editor, kept its copy button on that row on phones, and reworded the discard dialog to name the file.
- The console's command line now shows when it has focus, and the console keeps its height when the server stops on a phone.
- File menus now say why greyed-out actions are unavailable, the delete dialog shows one clear warning, and folder-only selections no longer report "0 B".
- The file editor is solid in the light theme and its focus outline now includes the line numbers; dialogs no longer outline themselves when they open.
- Starting, stopping and restarting now shows one notification that updates in place, placed bottom-right on wider screens, and a stopped server reads red everywhere.
- Dialog buttons share one width and are full touch height on phones; secondary buttons have a visible edge in the light theme, and empty-state actions such as "Clear filter" no longer look disabled.
- Files reports its item count and selection in one place instead of also repeating them in a footer, shows the details panel on tablets as soon as something is selected, and offers a Download button where a file can't be previewed.
- On phones and tablets, notifications now sit over the top bar instead of covering the newest console lines or the server's name and status.
- The Stop dialog asks for a missing reason inline instead of through the browser's validation bubble, and the file dialogs now check names the same way, naming the folder they work in.
- A stopped server with pending mod changes now says "Applies on start" instead of "Restart required".
- The console's header now offers Copy and Download for its output and shows the line count, and phones start the console at its smallest text size so more of each line fits.
- Files breadcrumbs read as a path ("Server root › config"), the filter shares its row with the item count and selection, phones show Forward and Home directly and drop the separate column-heading row, and the ZIP menu is no longer cut off on tablets.
- Selected files form one highlighted block, several selected items list their names with Download and Delete beside them, and an empty list hides its select-all box.
- The file editor shows the caret position and file language, says "Viewing" until editing starts and "Read-only" only when a file can't be edited, is fully opaque, and gives keys, values, keywords and comments distinct colours in both themes.
- Field placeholders, dialog buttons and empty-state cards are easier to read, and the status refresh button matches the other controls in the light theme.
- Dialogs show invalid fields and their messages the same way, in a readable red, and no longer jump when a message appears; phone dialogs always stack their buttons with the main action last.
- Dark-theme primary buttons use a deeper indigo with white text, sorted columns are marked by their label and arrow instead of a filled cell, and notifications have a proper close button.
- The editor marks unsaved changes in amber and draws a lighter line-number divider; Files shows folder icons in their colour in the selection list, says "the server root" instead of a bare "/", puts the folder buttons before the path on phones, and keeps its light-theme panels from competing with the selection.
- Updated Fastify and its plugins, WebSocket, Lucide icons, the Vite React plugin, and Vitest to their latest releases.
- Player Insights now loads its latency history about nine times faster on servers with a week of retained stats, and the Server Timeline reads long ranges slightly faster.
- Trimmed the Docker image by dropping the test suites, docs, source maps and type declarations bundled inside its dependencies.

## 26.10.16 - 2026-10-22

- Isolated each Minecraft container to its own server-data directory. Named-volume deployments require Docker Engine 26.0+; existing containers gain isolation when next started or reconfigured through the panel.
- Closed permission bypasses for remote mods/plugins, file moves, server settings, case-varied paths, captured schedule logs, and failed-operation console output.
- Prevented remote node replies and colliding imported run IDs from modifying another server's schedule history.
- Bounded memory use while hashing installed JARs and rejected oversized files during scans.

## 26.10.15 - 2026-10-22

- Kept repeated panel loads from exhausting the API rate limit and leaving pages blank, while retaining API and sign-in throttling.
- Updated Vite to fix development-server security vulnerabilities.

## 26.10.14 - 2026-10-15

- Made mod update history searchable and sortable with standard table controls, pagination, and working vertical and horizontal scrolling.

## 26.10.13 - 2026-10-11

- Kept small hover highlights, sidebar shines, loading spinners, skeleton shimmer, and progress feedback enabled regardless of the system reduced-motion preference.

## 26.10.12 - 2026-10-06

- Kept toolbar search fields usable on phones when their clear button appears.
- Preserved console following when new output arrives after navigation, without moving readers who scroll up.

## 26.10.11 - 2026-10-04

- Refined Settings with liquid glass panels, horizontal category tabs, compact module switches, and lighter system diagnostics.
- Brought Players into the glass design, moved the desktop roster ahead of geography, and simplified the framing around region and activity analytics.

## 26.10.10 - 2026-10-04

- Brought Console, Files, and Mods into the liquid glass design with quieter toolbars, inset row states, and continuous file inspectors and mod details.
- Kept terminal output and code previews opaque for readability, with responsive layouts and stable hover geometry.

## 26.10.9 - 2026-10-04

- Fixed Recent runs hover and focus styling with rounded corners, balanced padding, and stable row geometry on desktop and mobile.

## 26.10.8 - 2026-10-04

- Refined Nodes with liquid glass host cards, icon-led fleet summaries, and a lighter health and runtime drawer.
- Streamlined node setup and install instructions with responsive fullscreen dialogs and always-visible setup actions.

## 26.10.7 - 2026-10-04

- Redesigned Schedules with a full-width liquid glass list, search and state filters, and a lighter recent-run activity view.
- Streamlined the schedule editor and run history with consistent controls, responsive layouts, and concise hourly timing descriptions.

## 26.10.6 - 2026-10-04

- Redesigned Properties with a continuous liquid glass configuration surface, aligned runtime fields, and responsive memory and network sections.
- Made server deletion an expandable action and streamlined exports and the unsaved-changes controls.

## 26.10.5 - 2026-10-03

- Hid internal operation diagnostics and restricted operation results and captured console output to the corresponding permissions.
- Coordinated lifecycle, scheduled commands, content, settings, and file changes per server to prevent conflicting mutations.
- Added recoverable remote configuration updates: interrupted file changes roll back, and applied changes reconcile with the panel after Docker failures or lost replies.

## 26.10.4 - 2026-10-03

- Hardened panel and node runtime file reads and writes against credential exposure and unsafe filesystem links.
- Restricted Docker console logs to the server's verified container, revoked live console access when sessions or permissions change, and rechecked administrator access before account changes finish.

## 26.10.3 - 2026-10-02

- Made phone workspaces more compact with expandable server controls, a Settings category picker, and a player roster before expandable geography.
- Unified mobile workflow dialogs, showed file editing restrictions directly, simplified file and mod actions, and reduced empty inspector and schedule space.
- Aligned summary metric typography and improved touch targets.

## 26.10.2 - 2026-10-02

- Softened the light-theme background and panel outlines, added subtle ambient color to dark glass, and enlarged Overview metric values for easier scanning.

## 26.10.1 - 2026-10-02

- Fixed interrupted database upgrades and stale crash recovery overriding an intentional server stop.
- Preserved newer mod changes during update scans, kept automatic checks fair when a server fails, and prevented duplicate schedule polling after module toggles.
- Discarded outdated remote observations, isolated node observation failures, and prevented background collectors from writing after shutdown.
- Serialized file editor saves and checked duplicate destinations for server-settings permissions and stopped state.
- Kept the file editor visible when switching edit mode or loading syntax highlighting.
- Reduced background polling overhead and Modrinth lookup requests, and moved authentication password hashing off the main event loop.
- Loaded Mods/Plugins from persistent cached inventories and update plans, with background checks and explicit manual rechecks instead of page-triggered scans.

## 26.9.15 - 2026-09-30

- Standardized search, section headers, form labels, pagination, and empty states across Mods, Settings, Users, Nodes, and server setup and exports using shared UI components.
- Removed duplicate spacing and typography overrides and kept disabled searches and loading pagination consistently locked.
- Kept shared dialogs above mobile navigation so their titles and close controls remain visible.

## 26.9.14 - 2026-09-30

- Updated application and development dependencies to the latest stable releases, including React, Fastify, Vite, Playwright, Vitest, and TanStack Table.

## 26.9.13 - 2026-09-30

- Polished Overview and Mods feedback, search reset controls, mobile touch targets, and keyboard focus through mod search and installation.
- Fixed recommended-version reviews using a previous selection, cancelled outdated searches sooner, and exposed update-check failures with retry actions.

## 26.9.12 - 2026-09-20

- Kept the last successful mod update results visible while automatic or manual checks run, added per-mod progress to manual checks, and moved automatic checks to a persistent twelve-hour background schedule that does not depend on visiting the UI.

## 26.9.11 - 2026-09-05

- Fixed overlapping player details in expanded map region lists by preserving row height and scrolling the roster.

## 26.9.10 - 2026-09-05

- Made player-map connections nearly straight for nearby locations while preserving curved routes over longer distances.

## 26.9.9 - 2026-09-05

- Prevented overlapping node observations from duplicating recent log lines and reduced redundant node lookups during observation polling and foreground reads.
- Isolated replacement node sessions from late messages on their previous connection.

## 26.9.8 - 2026-09-05

- Redesigned Player geography with a softer full-width map, stacked player heads, zoom-aware clusters, geographic region names, curved server connections, and a floating player summary.

## 26.9.7 - 2026-09-05

- Unified page headings, compact corners, and calmer work surfaces across desktop and mobile while keeping operational status colours distinct.
- Added searchable node/server, player/location, and user/role lists with clear no-results states and keyboard-friendly reset controls.
- Replaced the empty file-details rail with folder context and selection guidance, and tightened Settings navigation.
- Kept player-map popups positioned correctly when reduced motion is enabled.

## 26.9.6 - 2026-09-03

- Prevented slow Players and Mods requests from showing data from a previous server, range, or search after the operator moves on.
- Removed the large optional-module layout jump when a saved Players, Mods, or Schedules workspace is restored on mobile.
- Kept initial dashboards responsive by deferring speculative page work, avoiding the Players-only flag font and decorative refraction on mobile, and reducing frontend build compression time.
- Coalesced duplicate Overview storage measurements, kept schedule times current, and paused hidden Overview timers.
- Made large mod lists and player maps cheaper to filter, cluster, and interact with while preserving accessible mobile targets.

## 26.9.5 - 2026-09-03

- Kept player heads and map ping labels at a consistent screen size while zooming, including after switching between online and all-time players.
- Kept player and cluster details inside the visible map when markers are opened near an edge while zoomed or panned.
- Used the text cursor over player details while keeping the surrounding map draggable.
- Showed offline players' clearly labeled last-session ping average, refreshed from a rolling minute of measurements whenever they play again.
- Allowed schedules to continue after Start or Restart once Minecraft finishes starting, while requiring any non-final Stop to be followed immediately by Start.
- Refreshed Overview statistics immediately after returning to the page and prioritized the selected server over background node polling, avoiding long waits for player, version, CPU, memory, and storage data.
- Made grouped stop/start events clearly appear as restarts, retained their stop purpose, and exposed both underlying events from the related-event label.
- Replaced the Overview player card's vague unavailable state with compact retry, configuration, and node-status guidance using balanced card spacing.

## 26.9.4 - 2026-09-02

- Replaced geographic ping estimates with live Linux TCP round-trip measurements matched to connected players without retaining their network endpoints.
- Kept player markers anchored to their map coordinates while zooming and panning, and preserved the active workspace across page refreshes.

## 26.9.3 - 2026-09-02

- Decluttered routine screens by removing repeated guidance and moving useful caveats into consistent, accessible question-mark help.

## 26.9.2 - 2026-09-02

- Made the Players world map easier to use on phones with smaller location markers, pinch and scroll zooming, drag-to-pan navigation, and dedicated zoom controls across screen sizes.

## 26.9.1 - 2026-08-28

- Unified page-level warnings and errors as liquid-glass alert cards with consistent severity colors, icons, actions, details, and responsive behavior.

## 26.9.0 - 2026-08-28

- Standardized the Integrations settings rows with consistent field labels, control heights, action widths, alignment, and responsive padding.

## 26.8.33 - 2026-08-24

- The player geography map now does less work on every hover and redraw: the coastline and each marker's position are computed once instead of repeatedly, and clustering no longer rebuilds its groups member by member. The map behaves exactly as before.
- Fixed the panel reporting version 26.8.18 while running 26.8.32.

## 26.8.32 - 2026-08-24

- Demo Player geography now distributes its roster across dozens of cities and countries on all six populated continents instead of repeating one location per region.
- Player map heads now use square status borders, individual-player hover cards, and denser nearby ping labels. Cluster panels stay anchored beside lower map markers instead of floating toward the map centre.

## 26.8.31 - 2026-08-24

- Demo players now receive stable, varied heads from a bundled library of Minecraft developers and creators instead of all sharing the same Steve head. Demo pages never contact an avatar provider at runtime.

## 26.8.30 - 2026-08-24

- Player distances now use the selected regional number format with grouped whole kilometres instead of compact phrases such as "6.2 thousand km."

## 26.8.29 - 2026-08-24

- Simplified Players locations into one-line flag, place, and accuracy displays. Subtle Precise, Approx, and Broad badges now explain the underlying IP-based estimate on hover or keyboard focus without crowding the roster.

## 26.8.28 - 2026-08-24

- Demo mode now shows the same bundled Steve head for every player without contacting MCHeads or any other external service. Real installations keep their existing opt-in player-head behavior.

## 26.8.27 - 2026-08-24

- Fixed the Players dashboard cards using mismatched column widths and leaving gaps below shorter panels. Geography and analysis cards now share aligned columns, fill each row evenly, and let the hourly activity chart use the available height.

## 26.8.26 - 2026-08-16

- Fixed the Players roster jumping back to its first page every time somebody joined or left. Only switching server starts it over now.
- Fixed the connection-quality chart on phones, where the enlarged axis labels ran "150 ms" off the left edge and dropped "0 ms" on top of the date beneath it. The chart now picks proportions to suit the width it is drawn at.
- Fixed the distance, ping, players, and share columns never actually aligning right, and the region share bar wrapping under its percentage on wide screens, which left the region rows at uneven heights.
- Fixed the four summary tiles arranging themselves three-and-one on medium screens; they now fall to two rows of two.
- Hours the panel has not observed yet are drawn as a ghosted column rather than a full-height bar, so a day of partial history no longer reads as a day of peak activity.
- The geography card no longer tells you to set a server address you have already set; it says the address could not be placed instead.

## 26.8.25 - 2026-08-16

- Polished the Players workspace so its region table stays within its card on desktop and its connection-quality range controls no longer crowd the heading on phones.

## 26.8.24 - 2026-08-16

- Player Insights now estimates past latency from where each player was at the time. Geography is kept as a short history rather than a single latest place, so a player moving between continents no longer rewrites every hour of the connection-quality chart that had already been drawn. Sessions from before the panel first placed a player are counted but not estimated, rather than being attributed to wherever that player is now.
- A GeoLite2 download must open as a City database before it is allowed to replace the one in use. A truncated, corrupt, or wrong-edition refresh is reported and discarded, and the working database keeps answering instead of being overwritten by it.
- Switching Player Insights off now cancels a GeoLite2 download already running, and a download that outlives the switch can no longer install a database or reload the module afterwards. Repeatedly switching the module on and off leaves no temporary files behind.
- A city is named only where GeoLite2's accuracy radius supports it, around 50 km rather than 200; broader answers are shown as their region or country, with the accuracy radius still drawn on the map.
- Player Insights no longer polls each server's console output on its own. It reads the output the panel already collects for the timeline, halving the log requests a node receives, and unsubscribes when the module is switched off so no login line is examined while it is.

## 26.8.23 - 2026-08-16

- Added Players, an optional module that shows where a server's players connect from: a world map of approximate locations, the spread and estimated latency by region, connection quality over time, the quietest hours for maintenance, and a roster with each player's city or region.
- Geography is resolved against a MaxMind GeoLite2 City database the panel downloads and keeps current itself. No player address is sent to MaxMind or to any other geolocation service, and Player Insights stores none: the address a Minecraft server logs at login is resolved in memory and dropped, leaving only the derived place behind. (A server on a remote node still streams its console output, addresses included, to the panel over the node protocol, exactly as it did before.)
- Latency is estimated from distance and labelled as an estimate everywhere it appears — no Minecraft protocol the panel speaks reports a player's own round-trip time — and is withheld entirely until the server's own public address is configured.
- Add a MaxMind account ID and license key under Settings → Integrations, or through `MAXMIND_ACCOUNT_ID` and `MAXMIND_LICENSE_KEY`, to switch geography on. Without them the workspace still reports who plays and when, and says why locations are missing.
- Switching the module off stops the download, the lookup, the API, and the workspace, and never loads its code in the browser. The geography already derived is kept and the module resumes from it.
- Existing accounts do not receive the new `players.view` grant automatically; add it to the roles that should see the workspace.

## Unreleased

- Fixed mobile Node Details opening below its header, standardized compact tap targets, reduced Mods toolbar height, and expanded the mobile smoke coverage for those interactions.
- Fixed the Mods action toolbar compressing its bottom spacing against the installed-mods panel at desktop heights.
- Fixed a small ZIP file with deeply nested entry names exhausting panel or node memory when it was inspected for extraction or import.
- Fixed cancelling an operation that cannot actually be stopped reporting it as cancelled while the work continued, which also released the guard that kept a second extraction from starting into the same folder.
- Fixed requesting a server that does not exist, and downloading an export that is not finished, answering with a generic internal error instead of saying what was wrong.
- Fixed deleting a server while one of its own operations was still writing files, which could leave the container removed, the files half deleted, and the server still listed.
- Fixed an archive being swapped between the point its contents were approved and the point they were written, so files could be extracted into folders the request was never allowed to touch.
- Fixed an import that failed while restoring mod content deleting the imported server folders while leaving the servers listed in the panel.
- Imports now refuse up front when there is not enough free disk space, as exports already did.
- A server file whose name contains a backslash is now skipped from an export with a warning, instead of producing an archive that could not be imported at all.
- Fixed changing a server's Minecraft version leaving it on the old Java runtime image, so an upgrade across the 1.20.5 boundary downloaded a jar the container could not load and reported it only as a runtime exit. An image chosen by hand is still left alone.
- Fixed a stray promise rejection anywhere in the panel or a node agent terminating the process, which for the panel took down the control plane for every managed server.
- Fixed `server.properties` being renameable, and therefore replaceable, with only file-edit permission on servers hosted by a remote node.
- Fixed a console viewer that disconnected while its stream was still attaching leaking its subscription and holding the container log follow open for the life of the process. Deleting a server now also releases its console buffer.
- Fixed a schedule running twice for one cron occurrence when the panel restarted inside the matched minute, or when recording the previous run failed.
- Fixed a node agent flapping between its outgoing and replacement container during a self-update, and fixed an update started with a custom image being closed out by any reconnect at all.
- Fixed a failed Docker image pull being reported as success and resurfacing later as "No such image", and gave a first pull room to finish instead of timing out after 15 seconds.
- Fixed a node agent buffering console output without limit when a server outran the panel connection, which could exhaust the node's memory.
- Fixed updating a mod deleting the running copy when a disabled copy of the target version was also present, and reporting it as a successful update.
- Fixed the login rate limit being bypassable, and the demo-mode gate not covering the console stream.
- Reduced repeated Modrinth lookups and full jar re-reads when listing manually uploaded mods, and cleaned up install temporary files abandoned by an interrupted download.

## 26.8.22 - 2026-08-15

- The overview now remembers the last World Size and Free Space it measured, so a reload shows those figures straight away and replaces them once the new measurement arrives instead of holding both tiles on a placeholder.

## 26.8.21 - 2026-08-15

- Fixed the user and reset-password dialogs drawing a grey browser border around their contents and leaving empty strips above and below it.

## 26.8.20 - 2026-08-15

- A module that fails to start is now handled cleanly: enabling one reports the failure and leaves it switched off rather than recording a module that does not work, and one that fails while the panel starts is hidden from the interface and refuses its API instead of half-answering, while Settings keeps showing the setting you chose.
- Switching a module on or off can no longer interleave with another administrator doing the same, and a module setting written by a newer release is preserved instead of being dropped when an older one saves.

## 26.8.19 - 2026-08-15

- Managed content — mods, plugins, Modrinth browsing, and the hourly update check — is now an optional module alongside Schedules. Switching it off closes its API, stops the update checker being built at all, and takes the workspace, the overview content card, and the Modrinth API key setting with it. Installed jars are left untouched and are managed again as soon as it is switched back on.
- Accounts without `mods.view` no longer download the managed-content interface, which also makes the panel's initial download smaller for everyone.

## 26.8.18 - 2026-08-15

- Optional features can now be switched off for an installation. Settings gains a Modules category; Schedules is the first module, and turning it off stops scheduled runs, closes the schedule API, and hides the workspace while keeping every existing schedule and its history intact.
- A module is only visible to accounts that hold its permission — `schedules.view` for Schedules — so it can be enabled for the installation and still limited to the operators who should use it. The browser no longer downloads a module's code for anyone who cannot reach it.

## 26.8.17 - 2026-08-14

- Fixed servers on a pre-release Minecraft version, such as `1.21-pre1`, defaulting to the Java 17 container image instead of the Java 21 one the version needs. The panel, the node agent, and the create-server preview now all read the same rule.

## 26.8.16 - 2026-08-14

- Fixed renaming a server that runs on a node, or changing any of its settings, failing with "server.createdAt must be a non-empty string". The panel now keeps its own record of the server when a node answers an update, instead of expecting the node to return bookkeeping it was never sent.

## 26.8.15 - 2026-08-14

- The panel now explains that a node too old to update itself needs its container recreated, instead of offering a `docker pull` command that reads like the whole fix while leaving the old agent running.

## 26.8.14 - 2026-08-14

- Minecraft containers now get 60 seconds to save and shut down when something outside serverSENTINEL stops them, such as a Docker daemon restart during a package upgrade, instead of being killed after Docker's 10 second default. The window is configurable with `SERVERSENTINEL_MINECRAFT_STOP_TIMEOUT_SECONDS`.
- Stopping or restarting a server from the panel now waits out that full window rather than reporting a timeout while the world is still saving.
- The panel and node agents now warn at startup when Docker's `live-restore` is disabled, which is the host setting that keeps Minecraft containers running through a Docker daemon restart or upgrade.

## 26.8.13 - 2026-08-14

- Fixed node self-updates failing to start after the switch to the Distroless image, by letting the replacement container take its entrypoint, command, and other defaults from the new image instead of the outgoing one.
- A node update that cannot finish now restores the previous node container under its own name instead of leaving it renamed, and the node reports the reason back to the panel.
- The Nodes page now shows why the last update failed, with the stage it stopped at, whether the node recovered, and actions to retry, dismiss, or open the install instructions.
- Nodes running an agent from before the Distroless image change are now told to recreate their container once on the node host, instead of starting a panel update that cannot succeed.
- A finished server export can now be deleted from the server properties page, which removes its archive from panel storage.
- The export and danger zone cards on the server properties page now share a row instead of stacking.

## 26.8.12 - 2026-08-13

- Reduced container storage by retaining maximum-quality Brotli assets while compressing the uncommon gzip fallback on demand.
- Shortened container builds and reduced intermediate cache size by using the packaged SQLite binary without a compiler toolchain and caching npm downloads across dependency installs.

## 26.8.11 - 2026-08-13

- Reduced the container image and runtime attack surface with a shell-free Distroless Node image, guarded by final-image SQLite, timezone, fetch, and CA certificate checks.

## 26.8.10 - 2026-08-13

- Reduced the container image by retaining only the production Linux x64 SQLite binary and removing native build sources and unused platform binaries.

## 26.8.9 - 2026-08-13

- Kept the file editor's CodeMirror runtime out of the initial page download and added a build-time guard against loading it before the editor opens.
- Reduced production and development dependencies by using Node's built-in fetch, completing the TypeScript 7 migration, and removing redundant build overrides.

## 26.8.8 - 2026-08-13

- Loaded player counts on every server workspace page, so the status bar no longer waits for a visit to Overview before showing online players.

## 26.8.7 - 2026-08-13

- Kept the network in and network out timeline series continuous on remote nodes, where sharing one cached stats reading across several collections previously drew the rate as alternating zeroes and spikes.
- Aged remote node observations against the panel's own clock and kept the newest reading when responses arrive out of order, so a node whose clock differs from the panel's no longer forces a fresh round trip on every read.
- Removed the timeline's planned-schedule layer, from the "Planned schedules" toggle down to the per-request cron projection behind it, now that the viewport stops at the present and no window can contain a future run; upcoming runs remain on the Schedules panel.

## 26.8.6 - 2026-08-13

- Kept console logs at a stable size by settling the accelerated renderer before revealing output.
- Spread cached player-head refreshes across a rolling daily schedule while keeping visible-player requests responsive.
- Removed the obsolete export-retention setting now that successful export archives remain until replaced.
- Reduced repeat downloads and panel CPU use with stable vendor chunks, font preloads, and precompressed web assets.

## 26.8.5 - 2026-08-13

- Reduced player-head checks to once every 24 hours and shortened the integration explanation.

## 26.8.4 - 2026-08-13

- Removed the redundant Chromium liquid-glass outline while preserving the refractive glass effect, and kept the file-editor scrollbar visibly styled instead of allowing Windows to collapse it into an auto-hidden overlay.

## 26.8.3 - 2026-08-13

- Kept Chromium liquid-glass rims aligned with their surfaces and restored a visible file-editor scrollbar.

## 26.8.2 - 2026-08-13

- Removed the stray horizontal bands between the schedule editor's header, content, and footer.

## 26.8.1 - 2026-08-13

- Adopted calendar versions in the `YY.M.N` format, starting at `26.8.1`, with the release number incrementing within each month and resetting when the year or month changes.

## 1.15.0 - 2026-08-13

- Added live duration bars for active schedule runs to the Overview event timeline, including runs that began before the visible window, with direct navigation to the running execution.
- Added active schedule runs and their current status to the Overview Schedules card while preserving its four-row preview layout.
- Tightened the schedule create and edit workflow by removing redundant subtitles and compacting run-condition choices without hiding the wait-until-empty rules.

## 1.14.0 - 2026-08-13

- Added a preview of the next three runs to the schedule editor, so an expression can be checked against real dates before it is saved.
- Added the reader's own clock to that preview whenever the display time zone differs from the one schedules run in, which resolves a schedule written as 04:00 being listed as 06:00.
- Added a repeat builder to the schedule editor covering every few minutes or hours, every day, and chosen weekdays, so a schedule no longer has to be written as a cron expression. Advanced keeps the expression field, and an expression the builder cannot express opens there untouched.
- Added the offset from the scheduled start to each step, and a line stating when the last one runs, so a restart with warning commands can be read without adding the delays up.
- Added three schedule templates covering a nightly restart with warnings, an hourly save, and a weekly restart that waits for an empty server, as starting points a new schedule can be built from.
- Added Move up and Move down controls to each schedule step, so steps can be reordered on a touch screen and without a pointer.
- Showed the Restart rules while a schedule is built: Restart is offered only on the final step, and a reorder that would move it away from the end is refused instead of failing when saved.
- Added a View runs action to each schedule, showing every run the panel has kept for it rather than the eight most recent across all schedules.
- Replaced the repeated field captions on narrow screens with a schedule card, which returns roughly 40% of the row width to the values.
- Added Stop and Start schedule steps alongside Restart, so a server can be stopped overnight and started again in the morning. A schedule whose only action is Start now runs against a stopped server instead of being skipped, and existing Restart schedules are unaffected.
- Added a warning to schedules that have failed or skipped their last three runs, on the schedule itself and on the Overview, because a schedule quietly doing nothing otherwise reads exactly like one that is working.
- Added a Duplicate action to each schedule, which opens a pre-filled editor rather than saving a copy outright.
- Added a new schedule step above the closing Restart instead of after it, where it could not have run.
- Reworked the schedule create, edit, and duplicate modal into a wider, clearly grouped workflow that keeps timing, steps, and run conditions easy to scan across desktop and mobile layouts without repetitive helper copy.

## 1.13.0 - 2026-08-13

- Replaced the Server Properties saving banner and always-visible header actions with a compact bottom action dock that appears only for unsaved changes and animates progress inside the Save button.
- Added a compact New output action when console lines arrive while the reader is scrolled up, preserving their position until they choose to jump back to the live edge.
- Kept the console connected while a newly imported local server is waiting for its first Docker container, retained its startup log history, and stopped repeated reattach notices while the server is stopped.
- Kept the Server Properties Advanced hover surface aligned with its rounded card border in both collapsed and expanded states.

## 1.12.2 - 2026-08-13

- Fixed schedules silently losing an occurrence when a server export was running at their scheduled minute. The run is now recorded as skipped with the reason, and a schedule set to wait for players to leave queues behind the export instead.
- Fixed deleting a schedule while one of its runs was in progress, which left the run sending commands with no way to cancel it. Deleting now cancels the run first, and is refused while a Restart step is still finishing.

## 1.12.1 - 2026-08-13

- Fixed skipped and cancelled schedule runs being marked as failures in the Last run column, so a run that correctly skipped no longer looks like one that broke.
- Fixed the Schedules table describing cron expressions differently from the schedule editor, which printed raw cron fields such as "Weekly on 1-5" back at you.
- Fixed the Scheduled Runs feed scrolling itself back to the top every time the page refreshed its data.
- Renamed the schedule "Test now" action to "Run now" and added a confirmation for schedules that restart the server, because running one on demand performs every step for real.

## 1.12.0 - 2026-08-13

- Added page-visit notifications for available node updates, with one combined fleet alert, a three-day browser mute, and persistent per-node notification controls.

## 1.11.1 - 2026-08-13

- Fixed large server export imports being rejected with HTTP 413 by uploading archives in resumable, proxy-safe chunks.

## 1.11.0 - 2026-08-12

- Added a schedule start policy that can wait without timeout for all players to leave, keeps one cancellable run active, and ignores later matches instead of stacking them.

## 1.10.2 - 2026-08-12

- Kept the first-run setup guide on the step you selected instead of snapping back to the recommended step whenever panel data refreshed.
- Removed duplicated stylesheet rules left by the responsive-style colocation so node modals, the file manager, and summary tiles are described in one place each.

## 1.10.1 - 2026-08-12

- Made dark mode the default for new browser sessions while keeping light and system themes available.
- Updated the automated README screenshots to showcase dark mode by default and include a light-mode example.

## 1.10.0 - 2026-08-12

- Added a resumable first-run experience that guides administrators through host selection, server creation or import, the first successful start, and optional integrations.
- Refreshed administrator setup guidance and deferred optional player-head configuration until the essential server setup is complete.
- Added a guarded Clear UI cache action under System settings that clears browser-held panel files and data, signs the current browser out, and reloads only after active work has settled.

## 1.9.6 - 2026-08-12

- Corrected managed-server creation defaults, Docker readiness and failure guidance, review accessibility, and node memory labeling.

## 1.9.5 - 2026-08-11

- Kept mobile Mods rows aligned when names, statuses, and installed versions have different lengths.
- Replaced the oversized mobile Overview loading block with card-shaped summary and panel skeletons that match the loaded page.

## 1.9.4 - 2026-08-11

- Kept the Overview mod-update card at a stable height while checking for updates and animated the refresh icon for the duration of the check.

## 1.9.3 - 2026-08-11

- Kept the server status controls beside the server details whenever the bar has room, instead of wrapping them at fixed desktop viewport widths.
- Fell back to building an export archive on the panel when the node that owns the server refuses to stream one, instead of failing the whole export.
- Stopped reusing a size estimate measured while a server was still running, which could fail the export it was meant to speed up once the server was stopped.

## 1.9.2 - 2026-08-11

- Stopped a node that dropped mid-export from crashing the panel, which failed large world exports with "Operation did not complete before serverSENTINEL restarted" instead of naming the node that disconnected.
- Kept a node connected while the panel pauses its socket for download backpressure, so a large export is no longer terminated by the heartbeat it cannot answer.
- Redesigned the Overview server summary cards around a rounded icon container, with clearer label and value hierarchy and a calmer status treatment.

## 1.9.1 - 2026-08-11

## 1.9.0 - 2026-08-10

## 1.8.2 - 2026-08-10

- Expanded the Overview workspace and refreshed the README screenshots.
- Sped up interface animations and polished UI states.
- Stabilized player timeline roster interactions.

## 1.8.1 - 2026-08-10

- Improved server management workflows and interface consistency across the application.
- Strengthened Overview support-card coverage for dense mod-update states.
- Stabilized console copy smoke setup and softened the main-page background gradients.

## 1.8.0 - 2026-08-04

- Introduced a responsive liquid-glass visual system with shared surfaces, refined motion, and calmer reduced-motion states across the application.
- Polished navigation, runtime controls, status summaries, Mods, Settings, user management, and Console presentation for clearer hierarchy and more consistent interaction feedback.
- Simplified application workflows, removed obsolete server-strip controls, and reduced redundant client and server work.

## 1.7.3 - 2026-08-04

- Stopped a console stream that ended from leaving an online node reported as offline until the browser was reloaded.
- Copied the console's selected output with Ctrl+C.
- Renamed the Nodes toolbar "Import" button to "Import server".
- Simplified the sign-in and first-run pages with consistent inline validation, alerts, and session-ended messaging.

## 1.7.2 - 2026-08-03

- Showed the console command caret.
- Refreshed server data when pages reactivate.
- Closed the timeline event popover on a click outside it.
- Updated dependencies to their most recent compatible versions.

## 1.7.1 - 2026-08-01

- Took the console prompt out of the terminal and made the command line a real input with its own type, so focus, hover, caret, and wrapped mobile input behave like a normal field.
- Drew the console only once it has a width to wrap against, and kept it on screen when the on-screen keyboard opens.
- Kept the console terminal and the overview timeline alive between page visits, and made the first visit to a page as fast as a repeat one.
- Preserved the workspace shell while the session resolves instead of flashing the sign-in surface.
- Persisted the active server selection and exposed runtime intent.
- Moved user management out of the authentication panel.
- Added a browser smoke covering the console's drawn behaviour.

## 1.7.0 - 2026-07-29

- Set the direct upgrade floor to panel/node 1.6.2, SQLite schema 20, export schema 3, and panel-node protocol 3.1.
- Removed protocol 2.0/3.0 handshake modes, JSON/base64 upload fallbacks, pre-schema-20 migrations, deprecated Fabric catalog routes, runtime-profile response aliases, and old flat API-error handling.
- Require binary transfer features for remote nodes and multipart form data for browser file and managed-content uploads.

## 1.6.3 - 2026-07-28

- Added structured API request and audit logging with authenticated actor context, normalized routes, durations, and redaction of sensitive request data.
- Improved Overview event grouping, scheduled-event presentation, and player-head rendering across monitoring surfaces.
- Refined timeline session state and event-rail behavior for clearer live and retained player activity.

## 1.6.2 - 2026-07-28

- Extended Server Timeline retention to seven days and stabilized player-session merging, hover state, and long-running session display.
- Improved Console rendering with ordered history replay, optional WebGL acceleration, and more readable shared monospace defaults.
- Refined Overview, Nodes, schedules, and responsive layouts while removing dead code and redundant styles.

## 1.6.1 - 2026-07-26

- Centralized permission definitions and shared server/node wire contracts, enforced version-catalog permissions, and drained active work during shutdown.
- Decomposed backend application setup into domain services and route modules, and shared browser-test and log-event helpers.
- Removed obsolete console chat, extra themes, in-browser ZIP navigation, and the stale pnpm lockfile.

## 1.6.0 - 2026-07-25

- Added horizontal Server Timeline navigation, player heads with privacy controls and caching, and player-aware stop and restart confirmations.
- Improved server-management workflows, Overview feedback, mobile Mods behavior, and console/player presentation.
- Self-hosted the Switzer interface font and streamlined frequently used server and web paths.

## 1.5.5 - 2026-07-24

- Added ECharts-backed player-session timelines, quick-reconnect collapsing, and improved marker navigation and hover behavior.
- Randomized complete demo sessions while keeping Overview, events, resources, console, and timeline fixtures internally consistent.
- Simplified application workflows and refreshed the release smoke and screenshot automation paths.

## 1.5.3 - 2026-07-22

- Secured import and export authorization, added automatic export-artifact expiry, and hardened generated-file handling.
- Stabilized API error responses, terminal initialization, snapshot loading, and runtime workflows.
- Improved Server Timeline guides, labels, lifecycle markers, and monitoring presentation.

## 1.5.2 - 2026-07-20

- Migrated the build and type-check pipeline to the TypeScript 7 native compiler while retaining the TypeScript 6 compatibility API used by the SQL safety test.

## 1.5.1 - 2026-07-19

- Added panel-first node protocol 3.1 with negotiated request cancellation and binary-transfer features, bounded control frames and concurrency, heartbeat liveness, duplicate-session replacement, and jittered reconnect backoff.
- Consolidated remote monitoring into batched `server.observe` requests with shared panel caching, one reused container inspection per server, partial section errors, and cursor-based log deltas. Protocol 3.0 nodes retain the existing individual commands.
- Added SHA-256-verified streamed file, archive-entry, mod, and plugin transfers plus multipart HTTP uploads. Legacy JSON uploads remain compatible, while protocol 3.0 transfers above 72 MiB return an update-required error.
- Classified nodes as current, fallback, update-only, or incompatible so protocol 3.0 remains usable with an update recommendation and protocol 2.0 remains available only as a self-update bridge.

### Upgrade Notes

- Upgrade the panel before its node agents. Protocol 3.0 nodes remain operational during the rolling upgrade, while protocol 2.0 nodes connect only long enough to self-update.

## 1.4.0 - 2026-07-17

- Improved Server Timeline event annotations with stacked previews for up to four clustered events and a remaining-event indicator.
- Stabilized timeline resource-series rendering and drag-to-pan interaction.

## 1.3.0 - 2026-07-15

- Established SQLite schema 17 as a compact baseline for fresh databases and databases fully migrated through schema 16. Older databases must stage through 1.2.1 first.
- Removed legacy schedule columns, desired-runtime-state storage, node compatibility state, and historical migration rows while preserving canonical data.
- Made canonical schedule steps and runtime intent the only current API, persistence, and export representations.
- Bumped import/export artifacts to schema 3 and removed schema-1/2 import compatibility.
- Slimmed the node handshake while retaining protocol 2.0 validation, capability checks, and panel-first upgrade tolerance for extra 1.2.1 hello fields.
- Removed verified unused TypeScript declarations and retired pre-redesign CSS selectors.

### Upgrade Notes

- Back up the complete `SERVERSENTINEL_DATA_DIR` and managed server storage before upgrading. Include `serversentinel.sqlite`, adjacent SQLite `-wal` and `-shm` files, `servers/`, and any export artifacts you rely on.
- Version 1.3.0 accepts a fresh database or one fully migrated through schema 16. For an older database, run 1.2.1 against the data root first, let its migrations finish, stop it cleanly, and take another complete backup before starting 1.3.0 or later.
- Rollback after schema compaction requires restoring the complete pre-upgrade backup.
- Current releases accept export schema 3. Convert a schema-1 or schema-2 artifact by importing it into 1.2.1 and creating a new export before upgrading.

## 1.2.1 - 2026-07-14

- Bumped package, panel, node image, Docker, and release-facing version metadata to 1.2.1.
- Added typed schedule steps with delayed commands and a first-class Restart procedure.
- Added persisted lifecycle intent, graceful Minecraft restarts, bounded crash recovery, and crash-loop status reporting.
- Fixed page-entry motion trapping the file editor and other fixed dialogs inside page content.

## 1.2.0 - 2026-07-13

- Bumped package, panel, node image, Docker, and release-facing version metadata to 1.2.0.

## 1.0.3 - 2026-07-09

- Bumped the panel, node image defaults, and release-facing UI metadata to 1.0.3.

## 1.0.2 - 2026-07-08

### Fixed

- Clean up previous node containers after successful node self-upgrades while retaining them when replacement startup or health verification fails.

## 1.0.0 - 2026-07-07

serverSENTINEL 1.0.0 is the first stable release line for the Docker-based Minecraft server panel.

### Added

- Stable 1.0 version metadata across package manifests, app display, Docker image tags, and node install instructions.
- SQLite-backed storage model with migrations, WAL-mode durability, backup guidance, and import/export artifacts.
- Release smoke-test runbook covering first-admin setup, managed Fabric provisioning, console, files, mods, schedules, import/export, and node-mode verification.
- CI release gate for `npm ci`, typecheck, tests, build, and Docker image build.

### Hardened

- Authentication/session cleanup, logout cookie behavior, same-origin checks, rate limits, and error redaction.
- Storage durability around SQLite migration ordering, WAL backups, operation retention, resource-stat pruning, stale file edit leases, import rollback, atomic file writes, mod downloads, and failed server provisioning cleanup.
- Modrinth and MCJars request behavior with product user agents, HTTPS-only mod downloads, size limits, hash verification, and safer API-key handling.

### Changed

- Docker examples now pin `nl2109/serversentinel:1.0.0` for repeatable releases and document `latest` as the moving stable tag.
- All-in-one Docker examples use separate persistent volumes for panel state and managed server directories.
- Demo mode is disabled unless both the frontend build and backend runtime explicitly opt in.

### Upgrade Notes

- 0.8.x data roots can be used directly by 1.0.0 when the same `SERVERSENTINEL_DATA_DIR` and server-file volume mapping are preserved.
- Pre-0.8 JSON state files are not imported by 1.0.0; move those installations through 0.8.x first or start with a fresh 1.0.0 data root.
- Upgrade panel and node agents to the same image tag. Mixed versions should only be used during a short rolling update window.
