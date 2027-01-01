// Which conversation runs in each local terminal, so that after a reboot it shows as hibernated.
// Hooks (hooks/) write it as labels: resume.agent, resume.session, resume.pid (the shell's) and
// resume.args. This adds what they can't: Codex, which has no hook, and an agent's exit.
// From agent-resume (Douglas Cunha, MIT: LICENSE.agent-resume), as are codex.js and hooks/.

import { terminals, hc } from "herdr";
import { AGENTS, get, local } from "./hibernate.js";
import { codexSessions, matchCodex } from "./codex.js";

// Without a status for this long, it exited. In a shutdown agents can end well before their shells.
const EXIT_MS = 10000;
// herdr-core can bring Codex back in a new shell within a second, unseen here, and no hook
// records it again: look at its shell this often.
const SHELL_MS = 30000;

const label = (address, labels) => hc(["label", address, ...Object.entries(labels).map(([k, v]) => `resume.${k}=${v}`)]);
const drop = (address) => label(address, { agent: "", session: "", pid: "", args: "" });

export class Recorder {
  constructor(cx) {
    this.since = new Map(); // address -> when its agent started, 0 if before this mod
    this.quiet = new Map(); // address -> when its agent's status went away
    this.checked = new Map(); // address -> when its shell was last looked at
    cx.timer.every(3000, (cx) => {
      if (this.busy) return;
      this.busy = true;
      cx.spawn(async () => {
        try { await this.scan(); } finally { this.busy = false; this.scanned = true; }
      });
    });
  }

  async scan() {
    const now = Date.now();
    const all = terminals().filter(local);
    for (const k of all) {
      const address = k.address, recorded = k.labels?.["resume.agent"];
      if (k.status) {
        const started = !this.since.has(address);
        if (started) this.since.set(address, this.scanned ? now : 0);
        this.quiet.delete(address);
        const runs = Object.keys(AGENTS).find((id) => AGENTS[id].app === k.report?.app);
        if (runs === "codex" && recorded !== "codex" && !k.parent) {
          const info = await get(address);
          if (info) await label(address, { agent: "codex", session: "", pid: info.pid, args: "" });
        } else if (runs && recorded && runs !== recorded) await drop(address);
        else if (recorded && (started || (runs === "codex" && now - (this.checked.get(address) ?? 0) >= SHELL_MS))) {
          // Back after a restart: its shell is a new one.
          this.checked.set(address, now);
          const info = await get(address);
          if (info?.status && String(info.pid) !== k.labels["resume.pid"]) await label(address, { pid: info.pid });
        }
      } else if (this.since.has(address)) {
        if (!this.quiet.has(address)) this.quiet.set(address, now);
        if (now - this.quiet.get(address) < EXIT_MS) continue;
        this.since.delete(address);
        this.quiet.delete(address);
        this.checked.delete(address);
        const info = recorded && await get(address);
        // Same shell: it exited. A new shell: a restart ended it, so keep the record.
        if (info && !info.status && String(info.pid) === info.labels?.["resume.pid"]) await drop(address);
      }
    }
    const codex = all.filter((k) => k.labels?.["resume.agent"] === "codex");
    const running = codex.filter((k) => k.status);
    if (!running.length) return;
    const terms = running.map((k) => ({ address: k.address, cwd: k.cwd, session: k.labels["resume.session"] ?? "", since: this.since.get(k.address) ?? 0 }));
    const taken = codex.filter((k) => !k.status).map((k) => k.labels["resume.session"]).filter(Boolean);
    for (const { address, id } of matchCodex(terms, await codexSessions(), taken)) await label(address, { session: id });
  }
}
