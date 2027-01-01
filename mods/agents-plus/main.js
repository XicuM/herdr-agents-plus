// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, nextCommand, exec, hc, checking, notify } from "herdr";
import { Hibernator, hibernated, canHibernate, request, requestWake, isWaking, forget, hours, setHours, HOUR_STEPS } from "./hibernate.js";
import { Recorder } from "./record.js";
import { Header } from "./header.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
// Closing the last pane of a space's last tab closes the space. For an agent, leave a
// shell in its place instead, as the herdr TUI did.
function closePane(id) {
  const p = panes().find((x) => x.pane === (id ?? focused()?.pane));
  if (!p) return run("pane.close", {});
  const space = spaces().find((s) => s.tabs.some((t) => t.id === p.tab));
  if ((p.status || p.program?.agent) && space?.tabs.length === 1 && space.tabs[0].panes === 1)
    run("pane.split", { direction: "right", pane: p.pane });
  run("pane.close", { pane: p.pane });
}

const newId = (kind) => kind + Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");

async function until(cx, done) {
  for (let i = 0; i < 100; i++) {
    if (done()) return;
    await cx.sleep(50);
  }
  throw new Error("Herdr took too long to answer");
}

// Moves a tab, its terminals still running, to a space on its machine (null: a new one).
// tab.move stays inside a space. A terminal without a pane shows up where its
// herdr.space / herdr.tab labels say, so park it, then label it; labels on a terminal
// that still has a pane are ignored, hence the wait between the two.
async function moveTab(cx, from, tab, to) {
  const prefix = from.machine ? `${from.machine}/` : "";
  const local = (id) => id.slice(prefix.length);
  const space = to ?? prefix + newId("sp");
  const id = prefix + newId("tb");
  const shown = focused()?.tab === tab.id;
  const moving = panes().filter((p) => p.tab === tab.id && p.terminal).map((p) => p.terminal);
  try {
    for (const terminal of moving) run("terminal.park", { terminal });
    await until(cx, () => !panes().some((p) => moving.includes(p.terminal)));
    for (const terminal of moving) {
      const r = await hc(["label", terminal, `herdr.space=${local(space)}`, `herdr.tab=${local(id)}`]);
      if (r.code !== 0) throw new Error(r.stderr.trim());
    }
    await until(cx, () => moving.every((x) => panes().some((p) => p.terminal === x && p.tab === id)));
    if (tab.named) run("tab.rename", { id, name: tab.name });
    if (shown) run("tab.select", { id });
  } catch (e) {
    // Never leave a running terminal without a pane.
    for (const terminal of moving) if (!panes().some((p) => p.terminal === terminal)) run("terminal.keep", { terminal });
    notify({ title: "Couldn't move the tab", body: String(e.message ?? e), level: "error" });
  }
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, monitoring: 1.5, idle: 1 };
// Claude Code ends its turn (done, idle once seen) while a background shell keeps
// running, and reports that shell as its own 7501 record, still working: the root
// status alone says idle. While it waits inside a turn it stays "working" and says
// "1 shell still running" instead. Either way, shown apart as monitoring.
// Other agents (OpenCode) say only idle while a command they started runs on:
// `busy` marks those, from their processes (scanBusy).
const monitoring = (k) => {
  if (k.status === "done" || k.status === "idle")
    return k.busy || Object.values(k.records ?? {}).some((r) => r?.state === "working");
  return k.status === "working" && /still running/i.test(k.report?.msg ?? k.report?.message ?? "");
};
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = monitoring(k) ? "monitoring" : k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
// Rows picked with Ctrl+click (one) or Shift+click (a range). Shared, so the menu can end it.
const SELECTED = "agents-plus.selected";
const selection = () => shared(SELECTED) ?? [];
const select = (addresses) => setShared(SELECTED, addresses);
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1.5: "Monitoring", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working", 1.5: "monitoring" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu || props()?.agentMenu || props()?.tabMenu || props()?.moveMenu || props()?.hoursMenu || props()?.manyMenu) return;
    if (props()?.pane) { this.header = new Header(cx); return; }
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    cx.timer.every(30000, (cx) => cx.notify());
    // alt+x (keys.json): close the pane, keeping the space (closePane).
    cx.spawn(async () => {
      for (;;) if ((await nextCommand()) === "close") closePane();
    });
    this.busy = new Set();
    this.agentOf = new Map();
    if (checking()) return;
    cx.timer.every(5000, (cx) => this.scanBusy(cx));
    this.hibernator = new Hibernator(
      cx,
      (k) => monitoring(k) || this.busy.has(k.address),
      (address) => this.changed[address]?.s === "idle" ? this.changed[address].at : Date.now(),
    );
    this.recorder = new Recorder(cx);
    select([]);
  }

  // OpenCode ends its turn, saying idle, while a command it started runs on in a
  // service every OpenCode shares, outside the terminal's process tree. herdr-core
  // gives each process started from a terminal its HC_TERMINAL_ID, so an idle or done
  // agent (not Claude Code, which reports its own) is busy while a process with its id
  // runs that isn't the agent, its own helpers (opencode-pty, codex app-server), a
  // shell, an MCP or language server or a JS runtime. Local terminals only.
  scanBusy(cx) {
    if (this.scanning || window()?.visible === false) return;
    const quiet = terminals().filter((k) => (k.status === "idle" || k.status === "done") && k.program?.key !== "claude" && !k.address.includes("/"));
    if (!quiet.length && !this.busy.size) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      const found = new Set();
      try {
        const owner = new Map();
        const procs = new Map();
        if (quiet.length) {
          const env = await exec("sh", ["-c", "grep -a -o -z '^HC_TERMINAL_ID=[^[:space:]]*' /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'"]);
          for (const m of env.stdout.matchAll(/^\/proc\/(\d+)\/environ:HC_TERMINAL_ID=(\S+)$/gm)) owner.set(+m[1], m[2]);
          for (const m of (await exec("ps", ["-eo", "pid=,stat=,args="])).stdout.matchAll(/^\s*(\d+)\s+(\S+)\s+(.*)$/gm)) procs.set(+m[1], { stat: m[2], args: m[3] });
        }
        for (const k of quiet) {
          let agent = this.agentOf.get(k.address);
          if (!agent || !procs.has(agent.fg)) {
            try {
              const d = JSON.parse((await hc(["get", k.address, "--json"])).stdout);
              agent = { shell: d.pid, fg: d.foreground?.pid, stem: (d.foreground?.name ?? "").toLowerCase().replace(/\.exe$/, "") };
              this.agentOf.set(k.address, agent);
            } catch { continue; }
          }
          for (const [pid, id] of owner) {
            const p = procs.get(pid);
            if (id !== k.address || !p || pid === agent.shell || pid === agent.fg || p.stat.startsWith("Z")) continue;
            const base = p.args.split(" ")[0].split("/").pop().toLowerCase();
            const helper = (agent.stem && base.startsWith(agent.stem)) || /mcp/i.test(p.args)
              || /^(node|npm|npx|bun|deno|bash|zsh|sh|fish|clangd|gopls|rust-analyzer|pylsp|jdtls|zls)$/.test(base)
              || /-(language-server|langserver|lsp|ls)$/.test(base);
            if (!helper) { found.add(k.address); break; }
          }
        }
      } finally {
        this.scanning = false;
      }
      if ([...found].join() !== [...this.busy].join()) {
        this.busy = found;
        cx.notify();
      }
    });
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  hoursMenu(t) {
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Hibernate when idle for"))
      .child(h_flex().px(4).pb(4).gap(2).children(HOUR_STEPS.map((h) => div()
        .id(`hib-${h}`)
        .flex_1()
        .h(26)
        .flex()
        .items_center()
        .justify_center()
        .rounded(6)
        .text_color(h === hours() ? t.foreground : t.muted)
        .when(h === hours(), (el) => el.bg(t.selected))
        .hover((el) => el.bg(t.hover))
        .on_click(() => setHours(h))
        .child(h ? `${h}h` : "Off"))));
  }

  // Right-click on an agent: like the spaces menu. Close ends the agent's pane, or a sub-agent's terminal.
  // On one of several selected rows, the menu is for all of them.
  menu(address) {
    const many = selection().length > 1 && selection().includes(address);
    if (!many) select([]);
    openOverlay({ mod: "agents-plus", kind: "popup", width: 200, height: many ? 169 : 231, props: many ? { manyMenu: true } : { agentMenu: address } });
  }

  // A row's click: Ctrl or Cmd picks it, Shift picks up to it, else `open`.
  pick(e, address, open) {
    const m = e.modifiers, now = selection();
    if (m?.shift && this.order.includes(this.anchor)) {
      const [from, to] = [this.order.indexOf(this.anchor), this.order.indexOf(address)].sort((x, y) => x - y);
      return select(this.order.slice(from, to + 1));
    }
    this.anchor = address;
    if (m?.control || m?.platform || m?.shift) return select(now.includes(address) ? now.filter((x) => x !== address) : [...now, address]);
    if (now.length) select([]);
    open();
  }

  manyMenu(t) {
    const all = terminals().filter((k) => selection().includes(k.address));
    const awake = agents().filter((a) => selection().includes(a.address));
    const asleep = hibernated(all).map((k) => k.address);
    const idle = all.filter((k) => canHibernate(k) && !monitoring(k)).map((k) => k.address);
    const unpinned = awake.filter((a) => !a.pinned);
    const pin = unpinned.length ? unpinned : awake;
    return this.itemMenu(t, [
      ...(asleep.length ? [[`Wake ${asleep.length}`, "sun", ["wake", { addresses: asleep }]]] : []),
      ...(idle.length ? [[`Hibernate ${idle.length}`, "moon", ["hibernate", { addresses: idle }]]] : []),
      ...(pin.length ? [[`${unpinned.length ? "Pin" : "Unpin"} ${pin.length}`, unpinned.length ? "pin" : "pin-off", ["pin", { addresses: pin.map((a) => a.address), pinned: unpinned.length > 0 }]]] : []),
      [this.sure ? `Click again to close ${all.length}` : `Close ${all.length}`, "x", ["close", { addresses: all.map((k) => k.address) }]],
    ]);
  }

  // One by one: closePane looks at what is left of the space. The popup closes last, as its tasks stop with it.
  closeMany(cx, addresses) {
    cx.spawn(async (cx) => {
      try {
        for (const address of addresses) {
          const p = panes().find((x) => x.terminal === address);
          if (!p) { run("terminal.kill", { terminal: address }); continue; }
          closePane(p.pane);
          await until(cx, () => !panes().some((x) => x.pane === p.pane));
        }
      } catch (e) {
        notify({ title: "Couldn't close them all", body: String(e.message ?? e), level: "error" });
      }
      select([]);
      closeOverlay(props().overlay);
    });
  }

  agentMenu(t) {
    const address = props().agentMenu;
    const a = agents().find((x) => x.address === address);
    const zz = hibernated(terminals()).find((k) => k.address === address);
    const at = zz && panes().find((p) => p.terminal === address);
    if (zz) return this.itemMenu(t, [
      ["Wake", "sun", ["wake", { addresses: [address] }]],
      ["Open without waking", "terminal", at ? ["pane.focus", { pane: at.pane }] : ["terminal.peek", { terminal: address }]],
      ...(at ? [["Rename tab", "square-pen", ["tab.rename", { id: at.tab }]]] : []),
      ["Forget", "minus", ["forget", { address }]],
      ["Close", "x", at ? ["pane.close", { pane: at.pane }] : ["terminal.kill", { terminal: address }]],
    ]);
    const items = [
      ["Open", "terminal", a ? ["pane.focus", { pane: a.pane }] : ["terminal.peek", { terminal: address }]],
      ...(a ? [
        [a.pinned ? "Unpin" : "Pin to the top", a.pinned ? "pin-off" : "pin", ["terminal.pin", { terminal: address, pinned: !a.pinned }]],
        ["Rename tab", "square-pen", ["tab.rename", { id: a.tab }]],
        ["Move tab to\u2026", "layers", ["move", { tab: a.tab }]],
      ] : []),
      ...(terminals().some((k) => k.address === address && canHibernate(k) && !monitoring(k)) ? [["Hibernate", "moon", ["hibernate", { addresses: [address] }]]] : []),
      ["Close", "x", a ? ["pane.close", { pane: a.pane }] : ["terminal.kill", { terminal: address }]],
    ];
    return this.itemMenu(t, items);
  }

  // For a tab bar's right-click: Herdr's own tab menu, plus the move.
  tabMenu(t) {
    const id = props().tabMenu;
    const space = spaces().find((s) => s.tabs.some((x) => x.id === id));
    return this.itemMenu(t, [
      ["Rename", "square-pen", ["tab.rename", { id }]],
      ["New tab", "plus", ["tab.new", { space: space?.id }]],
      ...(panes().some((p) => p.tab === id && p.terminal) ? [["Move tab to\u2026", "layers", ["move", { tab: id }]]] : []),
      ["Close", "x", ["tab.close", { id }]],
    ]);
  }

  itemMenu(t, items) {
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .children(items.map(([label, icon, [command, args]], i) => v_flex()
        .when(command === "pane.close" || command === "tab.close" || command === "close" || command === "terminal.kill", (el) => el.child(div().mx(7).my(4).h(1).bg(t.border)))
        .child(h_flex()
          .id(`am-${i}`)
          .h(31)
          .px(8)
          .gap(9)
          .rounded(7)
          .items_center()
          .text_color(t.foreground)
          .hover((el) => el.bg(t.hover))
          .on_click((_e, cx) => {
            if (command === "close") {
              if (this.sure === true) { this.sure = "closing"; this.closeMany(cx, args.addresses); }
              this.sure ??= true;
              return cx.notify();
            }
            closeOverlay(props().overlay);
            if (selection().length) select([]);
            if (command === "hibernate") request(args.addresses);
            else if (command === "wake") requestWake(args.addresses);
            else if (command === "forget") forget(args.address);
            else if (command === "pin") for (const terminal of args.addresses) run("terminal.pin", { terminal, pinned: args.pinned });
            else if (command === "move") openOverlay({ mod: "agents-plus", kind: "popup", width: 200, height: 360, props: { moveMenu: args.tab } });
            else command === "pane.close" ? closePane(args.pane) : run(command, args);
          })
          .child(svg(icon === "moon" || icon === "sun" ? `mods/agents-plus/${icon}.svg` : `mods/workspace-chrome/${icon}.svg`).size(14).flex_none().text_color(t.muted))
          .child(div().flex_1().child(label)))));
  }

  // The spaces a tab can move to: the others on its machine, or a new one.
  moveMenu(t) {
    const from = spaces().find((s) => s.tabs.some((x) => x.id === props().moveMenu));
    const tab = from?.tabs.find((x) => x.id === props().moveMenu);
    const rows = tab ? [...spaces().filter((s) => s.id !== from.id && s.machine === from.machine), { id: null, name: "New space" }] : [];
    return v_flex()
      .id("move-menu")
      .w_full()
      .max_h(350)
      .overflow_y_scroll()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Move tab to"))
      .children(rows.map((s) => h_flex()
        .id(`mv-${s.id ?? "new"}`)
        .h(31)
        .flex_none()
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click((_e, cx) => {
          if (this.moving) return;
          this.moving = true;
          // The popup closes last: its tasks stop with it.
          cx.spawn(async (cx) => {
            await moveTab(cx, from, tab, s.id);
            closeOverlay(props().overlay);
          });
        })
        .child(svg(`mods/workspace-chrome/${s.id ? "layers" : "plus"}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().truncate().child(s.name))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .on_mouse_down("right", () => this.menu(k.address))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "monitoring") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.monitoring).spin(2400);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    // herdr-mobile's sky blue: themes' cyans can be too dull to tell from idle.
    const t = { ...theme(), monitoring: "#89dceb" };
    if (props()?.sortMenu) return this.sortMenu(t);
    if (props()?.agentMenu) return this.agentMenu(t);
    if (props()?.tabMenu) return this.tabMenu(t);
    if (props()?.moveMenu) return this.moveMenu(t);
    if (props()?.hoursMenu) return this.hoursMenu(t);
    if (props()?.manyMenu) return this.manyMenu(t);
    if (this.header) return this.header.render();
    const collapsed = narrow();
    const sort = sortOf();
    const all = terminals().map((k) => (this.busy?.has(k.address) ? { ...k, busy: true } : k));
    const mon = new Set(all.filter(monitoring).map((k) => k.address));
    let list = agents().map((a) => (mon.has(a.address) ? { ...a, status: "monitoring" } : a));
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    const picked = new Set(selection());
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .on_mouse_down("right", () => this.menu(a.address))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .when(picked.has(a.address), (el) => el.bg(t.accent + "2e"))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click((e) => this.pick(e, a.address, () => run("pane.focus", { pane: a.pane })))
        .on_mouse_down("right", () => this.menu(a.address))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    // Hibernated agents have no status, so agents() leaves them out. A click wakes one.
    const asleep = collapsed ? [] : hibernated(all).sort((x, y) => y.sleepAt - x.sleepAt);
    const spaceOf = new Map(asleep.length ? spaces().flatMap((s) => s.tabs.map((x) => [x.id, s.name])) : []);
    const tabOf = new Map(asleep.length ? panes().map((p) => [p.terminal, p.tab]) : []);
    // Its own icon and layout, as awake, only dimmer.
    const sleepRow = (k) => {
      const tab = tabs.get(tabOf.get(k.address));
      const waking = isWaking(k.address);
      const more = tab?.named && tab.name !== k.program?.name && !/^\d+$/.test(tab.name) ? tab.name : k.sleepTitle ?? k.agent.name;
      return h_flex()
        .id(`zz-${k.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(focused()?.terminal === k.address, (el) => el.bg(t.selected))
        .when(picked.has(k.address), (el) => el.bg(t.accent + "2e"))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(waking ? "Waking\u2026" : `${k.agent.name}, hibernated ${k.sleepAt ? `${duration(now - k.sleepAt)} ago` : "before restart"}. Click to wake it`)
        .on_click((e) => this.pick(e, k.address, () => { tab ? run("pane.focus", { terminal: k.address }) : this.peek(k.address); requestWake([k.address]); }))
        .on_mouse_down("right", () => this.menu(k.address))
        .child(div().flex_none().opacity(0.55).child(icon(k.agent, 16, t.foreground)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(120).truncate().text_color(t.muted).child(spaceOf.get(tabOf.get(k.address)) ?? k.cwd?.split("/").pop() ?? k.address))
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`)))
        .when(!waking && k.sleepAt > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - k.sleepAt))))
        .when(waking, (el) => el.child(this.status(t, { status: "working" })));
    };
    const zz = { id: "hibernated", label: "Hibernated", status: null, members: asleep };
    const rows = collapsed
      ? list.flatMap(withKids)
      : [...groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]),
        ...(asleep.length ? [header(zz), ...(this.folded.has(zz.id) ? [] : asleep.map(sleepRow))] : [])];
    // What Shift+click ranges over: the rows shown, top to bottom.
    this.order = [...groups.filter((g) => !this.folded.has(g.id)).flatMap((g) => g.members), ...(this.folded.has(zz.id) ? [] : asleep)].map((a) => a.address);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(picked.size
              ? div().id("ag-picked").text_size(11.5).font_medium().text_color(t.accent).cursor_pointer()
                .tooltip("Right-click one for the menu. Click here to clear").on_click(() => select([])).child(`${picked.size} selected \u00d7`)
              : div().id("ag-title").text_size(11.5).font_medium().text_color(t.dim)
                .tooltip(`Right-click: hibernate idle agents (${hours() ? `after ${hours()}h` : "off"}). Ctrl+click agents to select several`)
                .on_mouse_down("right", () => openOverlay({ mod: "agents-plus", kind: "popup", width: 200, height: 70, props: { hoursMenu: true } }))
                .child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-plus", kind: "popup", width: 200, height: 110, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && asleep.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
