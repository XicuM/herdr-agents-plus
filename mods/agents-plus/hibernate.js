// Hibernation: ends an idle Claude Code, keeps its shell, and types its resume command when
// the person asks (the pane header's Wake, or its row in the list). The command is a label on the terminal, so it outlives this
// app and a reboot. Local Claude Code only: its session file says for certain when it's idle.
//
// After a reboot, a session the agent-resume mod recorded counts as hibernated too, if that
// mod's own auto resume is off: each wakes when asked instead of all of them at once.

import { terminals, panes, focused, shared, setShared, hc, exec, readTextFile, home, notify } from "herdr";

const CMD = "hibernate.cmd", TITLE = "hibernate.title", AT = "hibernate.at";
const HOURS = "agents-plus.hibernate-hours";
const REQUEST = "agents-plus.hibernate-request";
const WAKE = "agents-plus.wake-request";
export const HOUR_STEPS = [0, 1, 4, 12];

export const hours = () => shared(HOURS) ?? 0;
export const setHours = (h) => setShared(HOURS, h);
// From a popup, whose own tasks stop when it closes: the list's copy does the work.
export const request = (addresses) => setShared(REQUEST, { addresses, at: Date.now() });
export const requestWake = (address) => setShared(WAKE, { address, at: Date.now() });

const local = (k) => k.state === "live" && !k.address.includes("/");
export const canHibernate = (k) => local(k) && k.program?.key === "claude" && (k.status === "idle" || k.status === "done");

function command(l) {
  if (l?.[CMD]) return l[CMD];
  if (l?.["resume.agent"] !== "claude" || shared("agent-resume.config")?.enabled !== false) return null;
  const id = l["resume.session"] ?? "", args = l["resume.args"] ?? "";
  return /^[0-9a-f-]{36}$/.test(id) && /^[\w.:/= -]*$/.test(args) ? `claude ${args} --resume ${id}`.replace(/\s+/g, " ") : null;
}

export const hibernated = (all) => all.filter((k) => local(k) && !k.status && command(k.labels))
  .map((k) => ({ ...k, sleepTitle: k.labels[TITLE] || k.labels.where || k.address, sleepAt: Number(k.labels[AT]) || 0 }));

async function get(address) {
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

// Ends the agent. Returns null, or why it was left running. auto: nobody asked for this one.
async function hibernate(cx, address, auto, idleMs) {
  const info = await get(address);
  const fg = info?.foreground;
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
  if (prompt === undefined || prompt.slice(1).trim()) return "its prompt isn't empty";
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
  await hc(["label", address, `${CMD}=${cmd}`, `${TITLE}=${s.name ?? info.title ?? ""}`, `${AT}=${Date.now()}`]);
  return null;
}

export class Hibernator {
  constructor(cx, skip) {
    this.skip = skip; // address -> true: never on its own (monitoring)
    this.waking = new Map(); // address -> when its command was typed
    this.clearing = new Set(); // addresses whose labels are being removed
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
        try { await hc(["label", k.address, `${CMD}=`, `${TITLE}=`, `${AT}=`]); } finally { this.clearing.delete(k.address); }
      });
    }
    const w = shared(WAKE);
    if (w?.at > this.handledWake) {
      this.handledWake = w.at;
      this.wake(cx, w.address);
    }
    const r = shared(REQUEST);
    if (r?.at > this.handled && !this.busy) {
      this.handled = r.at;
      this.run(cx, r.addresses, false, 0);
    }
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
          try { why = await hibernate(cx, address, auto, idleMs); } catch (e) { why = String(e.message ?? e); }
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
      notify({ title: "Agent not woken", body: `${k.sleepTitle}: ${why}.`, level: "error" });
    });
  }
}
