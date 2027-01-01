// Hibernation: ends an idle recorded agent (Claude Code, Codex, Antigravity, OpenCode), keeps its shell,
// and types its resume command when the person asks (the pane header's Wake, or its row in the list). The
// command is a label on the terminal, so it outlives this app and a reboot. Claude Code additionally uses its
// session file and transcript checks.
//
// After a reboot, a session of any agent that was recorded (record.js) counts as hibernated too:
// each wakes when asked instead of all of them at once.

import { terminals, panes, focused, shared, setShared, hc, exec, readTextFile, home, notify } from "herdr";

const CMD = "hibernate.cmd", AGENT = "hibernate.agent", TITLE = "hibernate.title", AT = "hibernate.at";
const HOURS = "agents-plus.hibernate-hours";
const REQUEST = "agents-plus.hibernate-request";
const WAKE = "agents-plus.wake-request";
// address -> { name, icon, tint, title }, for other mods: a tab bar can show which agent sleeps there.
const ASLEEP = "agents-plus.asleep";
export const HOUR_STEPS = [0, 1, 4, 12];

export const hours = () => shared(HOURS) ?? 0;
export const setHours = (h) => setShared(HOURS, h);
// From a popup, whose own tasks stop when it closes: the list's copy does the work.
export const request = (addresses) => setShared(REQUEST, { addresses, at: Date.now() });
// Wake requests: addresses, when, and (until it runs or fails) what the rows show as waking.
export const requestWake = (addresses) => {
  const w = shared(WAKE), now = Date.now();
  // The list looks every 500 ms: keep a request it may not have seen yet.
  setShared(WAKE, { addresses: [...new Set([...(now - w?.at < 1000 ? w.addresses ?? [] : []), ...addresses])], at: now });
};
export const isWaking = (address) => {
  const w = shared(WAKE);
  return Boolean(w?.addresses?.includes(address)) && Date.now() - w.at < 15000;
};

// The agents record.js records. app: what each reports as its name. Icons as in Herdr's program table: a hibernated
// terminal's own `program` is its shell.
export const AGENTS = {
  claude: { name: "Claude Code", app: "claude-code", icon: "icons/claude.svg", tint: false, resume: "claude {args} --resume {id}" },
  codex: { name: "Codex", app: "codex", icon: "icons/codex.svg", tint: false, resume: "codex resume {args} {id}" },
  agy: { name: "Antigravity", app: "antigravity", icon: "icons/antigravity.svg", tint: false, resume: "agy {args} --conversation {id}" },
  opencode: { name: "OpenCode", app: "opencode", icon: "icons/opencode.svg", tint: true, resume: "opencode {args} --session {id}" },
};

export const local = (k) => k.state === "live" && !k.address.includes("/");
const agentId = (k) => Object.keys(AGENTS).find((id) => AGENTS[id].app === k.report?.app || id === k.program?.key);
export const canHibernate = (k) => local(k) && Boolean(agentId(k)) && (k.status === "idle" || k.status === "done");

function command(l) {
  if (l?.[CMD]) return l[CMD];
  const agent = AGENTS[l?.["resume.agent"]];
  if (!agent) return null;
  const id = l["resume.session"] ?? "", args = l["resume.args"] ?? "";
  if (!/^[\w-]+$/.test(id) || !/^[\w.:/= -]*$/.test(args)) return null;
  return agent.resume.replace("{args}", args).replace("{id}", id).replace(/\s+/g, " ");
}

// agent: which one it is; sleepTitle: its conversation, null if unknown; sleepAt: 0 if a restart ended it.
export const hibernated = (all) => all.filter((k) => local(k) && !k.status && command(k.labels))
  .map((k) => ({
    ...k,
    agent: AGENTS[k.labels[AGENT] || (k.labels[CMD] ? "claude" : k.labels["resume.agent"])],
    sleepTitle: k.labels[TITLE] || shared(ASLEEP)?.[k.address]?.title || null,
    sleepAt: Number(k.labels[AT]) || 0,
  }));

// Stops listing it. The conversation stays on disk.
export const forget = (address) => hc(["label", address, ...[CMD, AGENT, TITLE, AT, "resume.agent", "resume.session", "resume.pid", "resume.args"].map((k) => `${k}=`)]);

// The title Claude Code gave a conversation, or the one the person did.
const TITLES = String.raw`for k in customTitle aiTitle; do grep -ohE '"'$k'":"([^"\\]|\\.)*"' "$HOME"/.claude/projects/*/"$1".jsonl | tail -n 1; done`;

export async function get(address) {
  const r = await hc(["get", address, "--json"]);
  return r.code === 0 ? JSON.parse(r.stdout) : null;
}

// $1: Claude's pid, $2: its session. Its live children, its transcript, and whether it ever
// set a timer (/loop, cron): those run inside the process and would stop without a word.
// Transcripts also hold every tool's definition, so only a tool_use counts.
const PROBE = `ps -o stat=,comm= --ppid "$1" | sed 's/^/child /'
for f in "$HOME"/.claude/projects/*/"$2".jsonl; do
  [ -s "$f" ] && echo saved && grep -qE '"type":"tool_use","id":"[^"]*","name":"(ScheduleWakeup|CronCreate)"' "$f" && echo timer
done; true`;

// The screen with its colors, which `hc read` leaves out. Watching only: never types or resizes.
const PAINT = `timeout 1 hc attach --observe "$1" </dev/null; true`;

// What the person typed on the prompt line. Claude's own suggestion there is dim, so it goes.
function typed({ stdout }) {
  const line = stdout.replace(/\x1b\[2m[^\x1b]*/g, "").split("\r\n")
    .map((x) => x.replace(/\x1b\[[^A-Za-z]*[A-Za-z]/g, "")).findLast((x) => x.startsWith("❯"));
  return line === undefined ? "?" : line.slice(1);
}

// Ends the agent. Returns null, or why it was left running. auto: nobody asked for this one.
async function hibernate(cx, address, auto, idleMs, skip, idleAt) {
  const term = terminals().find((k) => k.address === address);
  const info = await get(address);
  const fg = info?.foreground;
  const id = (term && agentId(term)) || Object.keys(AGENTS).find((x) => AGENTS[x].app === info?.report?.app) || info?.labels?.["resume.agent"];
  if (!id) return "this agent can't be hibernated";

  if (id === "claude") {
    // Without a shell under it, its terminal would end with it.
    if (fg?.name !== "claude" || fg.pid === info.pid) return "it has no shell to go back to";
    let s;
    try { s = JSON.parse(await readTextFile(`${home()}/.claude/sessions/${fg.pid}.json`)); } catch { return "its session is unknown"; }
    if (s.status !== "idle" || Date.now() - s.statusUpdatedAt < idleMs) return "it isn't idle";
    const probe = (await exec("sh", ["-c", PROBE, "sh", String(fg.pid), s.sessionId])).stdout;
    if (/^child [^Z]\S*\s+(ba|z|fi|da)?sh$/m.test(probe)) return "a command it started is still running";
    if (!/^saved$/m.test(probe)) return "it has no conversation yet";
    if (auto && /^timer$/m.test(probe)) return "it uses timers";
    // Text after the last prompt mark is an unsent draft. No mark: a dialog is open.
    const prompt = (await hc(["read", address])).stdout.split("\n").findLast((x) => x.startsWith("❯"));
    if (prompt === undefined) return "it's asking something";
    if (prompt.slice(1).trim() && typed(await exec("sh", ["-c", PAINT, "sh", address])).trim()) return "its prompt has unsent text";
    // Focus may have moved here while we looked.
    if (auto && focused()?.terminal === address) return "it has the focus";

    await exec("kill", ["-TERM", String(fg.pid)]);
    for (let i = 0; (await exec("test", ["-e", `/proc/${fg.pid}`])).code === 0; i++) {
      if (i === 40) return "it didn't quit";
      await cx.sleep(250);
    }
    await cx.sleep(300);
    // Claude prints its resume command, flags included; a narrow pane wraps it.
    const text = (await hc(["read", address, "--lines", "40"])).stdout.split("Resume this session with:").pop().replace(/\n/g, "");
    const line = text.match(/^\s*(claude .*?--resume [0-9a-f-]{36})/)?.[1];
    const cmd = line?.endsWith(s.sessionId) ? line : `claude --resume ${s.sessionId}`;
    await hc(["label", address, `${CMD}=${cmd}`, `${AGENT}=claude`, `${TITLE}=${s.name ?? info.title ?? ""}`, `${AT}=${Date.now()}`]);
    return null;
  }

  // Without a shell under it, its terminal would end with it.
  if (!fg?.pid || fg.pid === info.pid) return "it has no shell to go back to";
  if (info.status !== "idle" && info.status !== "done") return "it isn't idle";
  if (auto && Date.now() - idleAt(address) < idleMs) return "it isn't idle";
  if (term && skip(term)) return "a command it started is still running";
  const cmd = command(info.labels);
  if (!cmd || info.labels?.["resume.agent"] !== id) return "its session is unknown";
  // Focus may have moved here while we looked.
  if (auto && focused()?.terminal === address) return "it has the focus";

  await exec("kill", ["-TERM", String(fg.pid)]);
  for (let i = 0; (await exec("test", ["-e", `/proc/${fg.pid}`])).code === 0; i++) {
    if (i === 40) return "it didn't quit";
    await cx.sleep(250);
  }
  await cx.sleep(300);
  const title = info.title && info.title !== address && !/^t\d+$/.test(info.title) ? info.title : "";
  await hc(["label", address, `${CMD}=${cmd}`, `${AGENT}=${id}`, `${TITLE}=${title}`, `${AT}=${Date.now()}`]);
  return null;
}

export class Hibernator {
  constructor(cx, skip, idleAt = () => 0) {
    this.skip = skip; // address -> true: never on its own (monitoring)
    this.idleAt = idleAt;
    this.waking = new Map(); // address -> when its command was typed
    this.clearing = new Set(); // addresses whose labels are being removed
    this.titles = new Map(); // session -> title, null while unknown
    this.handled = shared(REQUEST)?.at ?? 0;
    this.handledWake = shared(WAKE)?.at ?? 0;
    cx.timer.every(500, (cx) => this.tick(cx));
    cx.timer.every(60000, (cx) => this.auto(cx));
  }

  tick(cx) {
    // An agent runs again, woken or started by hand: it's awake. Not right after the exit,
    // when the last status can still be around.
    for (const k of terminals()) if (k.status && k.labels?.[CMD] && Date.now() - k.labels[AT] > 30000 && !this.clearing.has(k.address)) {
      this.clearing.add(k.address);
      cx.spawn(async () => {
        try { await hc(["label", k.address, `${CMD}=`, `${AGENT}=`, `${TITLE}=`, `${AT}=`]); } finally { this.clearing.delete(k.address); }
      });
    }
    const w = shared(WAKE);
    if (w?.at > this.handledWake) {
      this.handledWake = w.at;
      for (const address of w.addresses ?? []) this.wake(cx, address);
    }
    this.publish(cx);
    const r = shared(REQUEST);
    if (r?.at > this.handled && !this.busy) {
      this.handled = r.at;
      this.run(cx, r.addresses, false, 0);
    }
  }

  publish(cx) {
    const asleep = {};
    for (const k of hibernated(terminals())) {
      const session = k.labels["resume.session"];
      if (!k.labels[TITLE] && k.labels["resume.agent"] === "claude" && !this.titles.has(session)) {
        this.titles.set(session, null);
        cx.spawn(async () => {
          const line = (await exec("sh", ["-c", TITLES, "sh", session])).stdout.split("\n")[0];
          if (line) this.titles.set(session, Object.values(JSON.parse(`{${line}}`))[0]);
        });
      }
      asleep[k.address] = { name: k.agent.name, icon: k.agent.icon, tint: k.agent.tint, title: k.labels[TITLE] || this.titles.get(session) || null };
    }
    const text = JSON.stringify(asleep);
    if (text === this.published) return;
    this.published = text;
    setShared(ASLEEP, asleep);
  }

  auto(cx) {
    const all = terminals();
    if (!hours() || this.busy) return;
    const tab = focused()?.tab;
    const shown = new Set(panes().filter((p) => p.tab === tab).map((p) => p.terminal));
    const list = all.filter((k) => canHibernate(k) && !k.labels?.["herdr.pinned"] && !shown.has(k.address)
      && !this.skip(k) && !all.some((c) => c.parent === k.address && c.state === "live"));
    if (list.length) this.run(cx, list.map((k) => k.address), true, hours() * 3600000);
  }

  run(cx, addresses, auto, idleMs) {
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        for (const address of addresses) {
          let why;
          try { why = await hibernate(cx, address, auto, idleMs, this.skip, this.idleAt); } catch (e) { why = String(e.message ?? e); }
          if (why && !auto) notify({ title: "Agent left running", body: `${terminals().find((k) => k.address === address)?.title ?? address}: ${why}.`, level: "info" });
        }
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  wake(cx, address) {
    const k = hibernated(terminals()).find((x) => x.address === address);
    if (!k || Date.now() - (this.waking.get(address) ?? 0) < 15000) return;
    this.waking.set(address, Date.now());
    cx.spawn(async () => {
      let why = null;
      try {
        const info = await get(address);
        if (info?.status) return;
        if (info?.foreground?.pid !== info?.pid) why = "its shell is busy";
        else {
          const r = await hc(["send", address, command(info.labels)]);
          if (r.code !== 0) why = r.stderr.trim() || "its command could not be typed";
        }
      } catch (e) { why = String(e.message ?? e); }
      if (!why) return;
      this.waking.delete(address);
      const w = shared(WAKE);
      setShared(WAKE, { ...w, addresses: (w?.addresses ?? []).filter((x) => x !== address) });
      notify({ title: "Agent not woken", body: `${k.sleepTitle ?? k.agent.name}: ${why}.`, level: "error" });
    });
  }
}
