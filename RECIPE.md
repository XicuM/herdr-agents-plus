# Agents Plus

Herdr's agents list, plus more. Right-click any agent to open, pin, rename or close it, as you can a space, or to move its tab to another space while it keeps running. A new **Monitoring** state shows the agents whose turn is over but whose work isn't: Claude Code's background shells, or a command OpenCode left running while it says idle, so they no longer look idle. And herdr-mobile's Alt keys: Alt+↑/↓ steps through agents, Alt+X closes a pane, Alt+W closes a tab, Alt+J/K scroll.

![Agents Plus](preview.png)

## What you see

- The sidebar's agents list: the same grouping, rows, status marks, pins and sort popup as Herdr's own `agents` mod (0.1.21), plus one state, **Monitoring**: the working spinner in sky blue (`#89dceb`, herdr-mobile's), turning slower (2400 ms), and in priority sort its own `Monitoring` section between Working and Idle.
- Right-click an agent row (expanded, collapsed rail, or a sub-agent row) and a 200px popup opens at the pointer, in `popover` with 12.8px text and 31px rows rounded 7px, `hover` on hover, a 14px `muted` icon from `mods/workspace-chrome/` before each label:
  - **Open** (`terminal.svg`)
  - **Pin to the top** / **Unpin** (`pin.svg` / `pin-off.svg`), agents only
  - **Rename tab** (`square-pen.svg`), agents only
  - **Move tab to…** (`layers.svg`), agents only: a second popup lists the other spaces on the agent's machine, then **New space** (`plus.svg`)
  - **Hibernate** (its own `moon.svg`), idle or done local Claude Code, Codex, Antigravity or OpenCode
  - a 1px `border` divider, then **Close** (`x.svg`)
- A **Hibernated** section at the end of the list, only when there is one. Its rows are laid out like the others, with the agent's own icon at 0.55 opacity, so it stays clear which agent it is, then the space, the conversation's title and time asleep. Click wakes (spinner until it's back). Right-click: **Wake** (own `sun.svg`), **Open without waking**, **Rename tab**, **Forget** (`minus.svg`), **Close**. Not in the collapsed rail.
- **Several at once**: Ctrl+click (Cmd on macOS) picks rows, Shift+click a range; picked rows get an `accent` tint and the title says `3 selected ×` (click clears). Right-click one of them for **Wake**, **Hibernate**, **Pin**/**Unpin** and **Close**, each with how many it applies to. Closing several asks for a second click. A plain click clears the selection.
- **A hibernated agent's pane header** shows the agent's icon and name, `Hibernated 3h ago` (`before restart` after a reboot), the conversation's title and a **Wake** button in `accent`. The shell below stays usable. Other panes keep Herdr's `sheet-pane` header.
- Right-click the **Agents** title for **Hibernate when idle for**: Off (the default), 1h, 4h, 12h.

## How it behaves

- **Monitoring** is an agent with work still going that its own status doesn't say: Claude Code's background shells, which herdr-core keeps as a `records` entry still `working` after the agent's turn ends (`done`, `idle` once you look), or an agent herdr-core calls `working` whose report message says something is `still running` (Claude Code's wording while it waits inside a turn), or any other agent that says `idle`/`done` while a command it started still runs (OpenCode ends its turn and says only idle). It ranks between working and idle, so a monitoring sub-agent doesn't make its parent look busy. agy and Amp say `working` until their background tasks end, so they show as Working then.
- **Open** focuses the agent's pane; for a sub-agent without a pane it peeks at it (`terminal.peek`).
- **Pin** toggles `terminal.pin`, as the row's pin button does.
- **Hibernate** ends an idle Claude Code, Codex, Antigravity or OpenCode session to free its memory and keeps its shell. **Wake** in its pane's header, or a click on its row, types its resume command, so the conversation comes back in a few seconds; just going to its pane doesn't. If it can't be woken, a toast says why. An agent stays running, and a toast says why, if it isn't idle, has a shell command running, has no recorded conversation yet or has no shell under it. Claude Code also checks its session file for unsent prompt text (its own dim suggestion doesn't count) and, on the timer, whether the session ever set a timer (`/loop`, cron). The timer also leaves alone pinned agents, the shown tab, monitoring ones and parents of live sub-agents.
- **After a reboot**, the sessions that were running (Claude Code, Codex, Antigravity, OpenCode) show as Hibernated, and each wakes when you ask. This needs the hooks below; an agent whose session wasn't recorded isn't listed.
- **Rename tab** runs `tab.rename` on the agent's tab; Herdr asks for the name.
- **Move tab to…** moves the agent's whole tab, splits included, without restarting anything. The tab keeps its name if someone named it, and stays shown if it was. A space left without tabs closes. The agent's working folder doesn't change.
- **Close** closes the agent's pane and ends its terminal (`pane.close`), with no confirmation; on a sub-agent it ends that terminal and its sub-agents (`terminal.kill`). Closing a tab's last pane can close the tab; closing the only agent pane left in a space puts a shell in its place first, so the space stays (as the herdr TUI did).
- **On tabs too**: a tab bar's right-click can open the same style of menu for a tab: **Rename**, **New tab**, **Move tab to…** (only if the tab has a terminal), a divider, **Close**.
- Clicking an item closes the popup first, then runs it. Esc or a click outside closes it.
- The keys (`keys.json`), as in herdr-mobile:

  | Key | Command |
  | --- | --- |
  | Alt+B | `layout.toggle:sidebar` |
  | Alt+M | `app.settings {section: "machines"}` |
  | Alt+G | `mod.open:picker` (the sidebar's search) |
  | Alt+W | `tab.close` |
  | Alt+X | `agents-plus.close`: `pane.close`, keeping the space when it is its last agent pane |
  | Alt+T, Alt+N | `tab.new` |
  | Alt+↑ / Alt+↓ | `agent.prev` / `agent.next` |
  | Alt+K, Alt+PageUp / Alt+J, Alt+PageDown | `terminal.scroll {pages: -1 / 1}` (terminal section) |
  | Alt+Home / Alt+End | `terminal.scroll {to: "top" / "bottom"}` (terminal section) |

  Alt+←/→, Alt+Shift+←/→ and Alt+1–9 (tabs) are Herdr's defaults already.

## Built from

- **One mod**, `mods/agents-plus/`: a clone of Herdr's shipped `agents` mod (`mod.clone {name: "agents", as: "agents-plus"}`, version 0.1.21) with these changes:
  - `menu(address)` opens itself as a popup: `openOverlay({mod: "agents-plus", kind: "popup", width: 200, height: 200, props: {agentMenu: address}})`, the way the shipped mod opens its sort popup (`props: {sortMenu: true}`).
  - `moveTab(cx, from, tab, to)`: Herdr's `tab.move` stays inside a space, so it runs `terminal.park` on each of the tab's terminals, waits until none has a pane, sets `herdr.space` / `herdr.tab` with `hc label` (ids without the `<machine>/` prefix; an unknown id makes a new tab or space), waits for the panes, then restores the name. On failure it runs `terminal.keep` on any terminal left without a pane and posts an error. `moveMenu(t)` draws the list for `props: {moveMenu: <tab id>}` copies and closes its popup last, since its tasks stop with it.
  - `init` returns early for `agentMenu`, `tabMenu` and `moveMenu` copies as for `sortMenu`; `render` draws `agentMenu(t)` for them.
  - `.on_mouse_down("right", () => this.menu(address))` on the expanded row, the collapsed row and the sub-agent row.
  - The sort popup's `openOverlay` names `agents-plus` (done by `mod.clone`).
  - Monitoring: `RANK.monitoring = 1.5`, `SECTION`/`SECTION_STATUS` entries for `1.5`, and in `render` the `agents()` list mapped to `status: "monitoring"` for addresses whose `terminals()` entry matches (`monitoring(k)`: a `done`/`idle` agent with a `records` entry still `working`, or a `working` one whose `report.msg` matches `/still running/i`, or a `done`/`idle` one marked `busy`); `kidStatus` does the same for sub-agents without a pane. `t` is `{ ...theme(), monitoring: "#89dceb" }`, so `t[status]` colors headers and fold counts; `status()` draws the spinner for it.
  - In `init`, one `cx.spawn` task loops on `nextCommand()` and handles `"close"` with `closePane()`.
- **`hibernate.js`**: `Hibernator`, made once in the list's `init`. It ends an idle recorded agent with SIGTERM (Ctrl+C would act on the prompt); for Claude Code it reads the resume command it prints, flags included, and for Codex, Antigravity and OpenCode it uses the `resume.*` labels. Labels on the terminal: `hibernate.cmd`, `hibernate.agent`, `hibernate.title`, `hibernate.at`. Claude Code's idle state comes from `~/.claude/sessions/<pid>.json`, and its timers are found by `tool_use` entries in the transcript, since it also holds every tool's definition. Shared keys: `agents-plus.hibernate-hours`, `agents-plus.hibernate-request`, `agents-plus.wake-request`, `agents-plus.selected`, and `agents-plus.asleep` (address to `{name, icon, tint, title}`, for a tab bar to show who sleeps there) (popups and headers ask the list's copy, as their own tasks stop with them). `hc read` has no colors, so a filled prompt is read again with `hc attach --observe` for a second, dropping dim (`ESC[2m`) text. It runs `ps`, `grep`, `test`, `timeout` and `kill`: Linux.
- **`record.js`**: `Recorder`, made next to `Hibernator`, keeps the labels `resume.agent`, `resume.session`, `resume.pid` (the shell's) and `resume.args` that the reboot case reads. Hooks write them; it finds Codex's session (`codex.js`, from `~/.codex/sessions`), updates the shell's pid after a wake, and clears them 10 s after an agent exits in the same shell. A different pid means a restart, so the record stays. Adapted, with `codex.js` and `hooks/`, from [agent-resume](https://github.com/dougcunha/herdr-mods) (MIT, `LICENSE.agent-resume`). If that mod is installed, remove it and its hooks: its auto resume would start every agent at once.
- **The hooks**, in the person's own agent settings (ask first), with the full path of the installed mod:
  - Claude Code, `~/.claude/settings.json`: `sh <mod>/hooks/record.sh claude start` on `SessionStart` (matcher `^(startup|resume|clear|compact|fork)$`), `... claude end` on `SessionEnd`.
  - Antigravity, `~/.gemini/config/hooks.json`: `sh <mod>/hooks/record.sh agy start` on `SessionStart`.
  - OpenCode: copy `hooks/opencode-tui.js` to `~/.config/opencode/herdr-agent-resume/tui.js` and add `"./herdr-agent-resume"` to `plugins` in `~/.config/opencode/cli.json`.
  - Codex needs none.
- **`header.js`**: a copy of Herdr's shipped `sheet-pane` mod (mods can't import each other) plus the hibernated banner. `main.js` draws it for copies that get `props().pane`. In the layout, the tab block's `pane.header.content` is `{mod: "agents-plus"}`; the header must always show, on lone panes too (`lone: true`).
- **The tab bar** (optional), a second mod, `mods/agents-plus-tabs/`: a copy of Herdr's `sheet-tabs` (0.1.21) with these changes:
  - Every tab is 170px wide (`TAB_WIDTH`), its full name in the tooltip.
  - A tab's right-click runs `openOverlay({mod: "agents-plus", kind: "popup", width: 200, height: 170, props: {tabMenu: <tab id>}})`: Herdr's tab menu plus **Move tab to…**, without arrow keys or shortcut hints.
  - A tab whose agent sleeps (its terminal is in `shared("agents-plus.asleep")`) shows that agent's icon and title dimmed, with a 12px moon on the right. A click also sets `agents-plus.wake-request` to `{addresses: [<terminal>], at: Date.now()}`; for 15 s a spinner replaces the moon. Keyboard and wheel tab switching don't wake. The list of off-screen tabs does the same.
  - **Changes** is dimmed, with a tooltip, when the folder being worked in isn't in a git repository (`git rev-parse --git-dir`, only when the folder changes).
  - In the layout, the tab row's `content` is `{mod: "agents-plus-tabs"}`.
- **The layout**: the `agents` block of the person's personal layout gets `content: {mod: "agents-plus"}` instead of `agents`. On one of Herdr's own layouts, clone it first (`layout.clone`).
- **`keys.json`**: the table above, merged into the person's keys.

## Watch out

- `record.js` clears `resume.*` 10 s after an agent exits, hibernated ones included, so hibernation keeps its own labels. `agents()` leaves out terminals without a pane: read the app from `terminals()`' `report`.
- A session started in the home folder asks to trust the folder each time it wakes: Claude Code never remembers that one.
- `main.js`, `header.js` and the tab bar are copies of Herdr's `agents`, `sheet-pane` and `sheet-tabs` mods, so Herdr's updates don't reach them by themselves. `vanilla/` holds the originals they were last merged with (0.1.21). After a Herdr update, in this folder:

  ```sh
  M=~/.config/herdr-app/mods
  git merge-file mods/agents-plus/main.js vanilla/agents.js $M/agents/main.js && cp $M/agents/main.js vanilla/agents.js
  git merge-file mods/agents-plus/header.js vanilla/sheet-pane.js $M/sheet-pane/main.js && cp $M/sheet-pane/main.js vanilla/sheet-pane.js
  git merge-file mods/agents-plus-tabs/main.js vanilla/sheet-tabs.js $M/sheet-tabs/main.js && cp $M/sheet-tabs/main.js vanilla/sheet-tabs.js
  ```

  If one reports conflicts, settle them, then run its `cp`. End with `herdr-app check` on both mods and update the version in each `mod.json`.
- The Alt keys take these chords from terminal programs (Alt+B is no longer word-back in the shell; Ctrl+← still is). Alt+↑/↓ replace Herdr's default space switching (Ctrl+Shift+PageUp/PageDown still switch spaces); Alt+J/K in a terminal replace pane focus (Ctrl+Alt+arrows still focus). Ask before replacing keys the person already uses.
  - Busy agents (`scanBusy`, every 5 s while the window is visible and some local non-Claude agent is idle or done): herdr-core puts `HC_TERMINAL_ID=<address>` in the environment of everything started from a terminal, so one `grep -a -o -z '^HC_TERMINAL_ID=…' /proc/[0-9]*/environ` maps processes to terminals and one `ps -eo pid=,stat=,args=` names them. A terminal is busy when a non-zombie process with its id runs that isn't its shell or agent (`hc get <t> --json` `pid` and `foreground.pid`, cached until the agent's pid is gone), a helper named after the agent's binary (`opencode-pty`, `codex app-server`), a shell, anything with `mcp` in its command line, a JS runtime (`node`, `npm`, `npx`, `bun`, `deno`) or a language server. `render` marks those `terminals()` entries `busy: true` before `monitoring(k)` reads them.
- Monitoring reads Claude Code's own reports (a background shell's `records` entry, or its "still running" wording while working) and, for other local agents, their processes. Don't walk the process tree: OpenCode runs commands in one `opencode serve --service` that the first OpenCode started and every later one shares, so a command sits outside its terminal's tree; the environment still names its terminal. A background job run by a JS runtime, or anything an agent left running on purpose (a dev server), counts the same way: a dev server shows as Monitoring until it stops. Agents on other machines aren't scanned. Space and tab rings and the status bar come from other mods and still say working.
- Close has no undo and no confirmation.
- Moving a tab: labels set on a terminal that still has a pane are ignored, so park first and wait. A custom split arrangement and pane names may not survive, and mod panes (a file preview) stay in the old tab.
- Linux-tested (herdr-app 0.1.16); on macOS, Option+letters type characters on many keyboards.

## Done when

- `herdr-app check mods/agents-plus` passes and `herdr-app status` shows no errors.
- The agents list looks and sorts as before; its sort popup still works.
- A Claude Code agent whose turn ended with a background shell still running (`hc get <t>` shows `done` with a `records` entry in state `working`) sits under Monitoring with a sky-blue spinner; it returns to Idle when the shell finishes.
- An OpenCode agent asked to run `sleep 90` in the background and wait ends its turn (`hc get <t>` says `idle`) and sits under Monitoring within 5 s while `sleep` runs; it returns to Idle within 5 s of `sleep` ending.
- Right-clicking an agent opens the menu at the pointer; each item does what its label says, and the popup closes.
- **Move tab to…** puts a running agent in the chosen space with the same process id (`hc get <t>`), and **New space** makes one for it.
- Right-clicking a sub-agent offers Open and Close; Close ends only that sub-agent.
- Each key in the table does its command; Alt+J/K scroll only while a terminal has focus.
