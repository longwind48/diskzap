// diskzap for the Herdr app. Two surfaces, matching the herdr TUI plugin:
//   - mod.open {name: "diskzap"}: a dialog scoped to the focused terminal's
//     folder (build artifacts only, sub-second via --only-roots). A `cwd`
//     prop (tab.new / pane.split) scopes it to that folder instead.
//   - tab.new {mod: "diskzap", props: {scope: "machine"}}: the whole-machine
//     report (package caches, Docker), which can take a minute.
// Report first; deleting takes two clicks on the same button.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, focused, spaces, props, closeOverlay, run, theme, appHome, checking } from "herdr";

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function human(n) {
  for (const unit of ["B", "KB", "MB", "GB", "TB"]) {
    if (n < 1024 || unit === "TB") return unit === "B" ? `${n}B` : `${n.toFixed(1)}${unit}`;
    n /= 1024;
  }
}

// The mod is installed as a symlink into the repo, so the binary sits three
// levels up from the resolved mod folder. Fall back to one on PATH.
const FIND_BIN =
  'd=$(cd -P "$1" 2>/dev/null && pwd) && b="$d/../../../target/release/diskzap" && [ -x "$b" ] && echo "$b" || command -v diskzap';

export default class Diskzap extends View {
  init(initProps, cx) {
    const p = props() ?? initProps ?? {};
    this.machine = p.scope === "machine";
    const f = focused();
    this.cwd = this.machine ? null : p.cwd ?? f?.cwd ?? null;
    this.remote = spaces().find((s) => s.id === f?.space)?.machine ?? null;
    this.state = "scanning"; // scanning | ready | applying | done | error
    this.items = [];
    this.armed = false;
    if (checking()) return;
    if (!this.machine && (!this.cwd || this.remote)) {
      this.state = "error";
      this.error = this.remote
        ? "diskzap runs on this computer; this space is on another machine."
        : "No focused folder to scope to. Use \"diskzap: reclaimable on this machine\".";
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", FIND_BIN, "sh", `${appHome()}/mods/diskzap`]);
        this.bin = r.stdout.trim();
        if (!this.bin) throw new Error("diskzap binary not found. Build it: cargo build --release");
        const d = await this.diskzap([]);
        this.items = d.items
          .filter((i) => i.verdict === "reclaimable" && i.bytes > 0)
          .filter((i) => this.machine || i.path.startsWith(this.cwd.replace(/\/$/, "") + "/"))
          .sort((a, b) => b.bytes - a.bytes);
        this.heldBack = this.machine ? d.total_opt_in_bytes : 0;
        this.state = "ready";
      } catch (e) {
        this.state = "error";
        this.error = String(e.message ?? e);
      }
      cx.notify();
    });
  }

  // Here: scoped and without delegated cleanups (docker/brew are not "this folder").
  async diskzap(extra) {
    const scope = this.machine ? [] : ["--root", this.cwd, "--only-roots", "--no-external"];
    const r = await exec(this.bin, [...scope, "--json", ...extra], { timeout: 600000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `diskzap exited ${r.code}`);
    return JSON.parse(r.stdout);
  }

  reclaim(cx) {
    if (!this.armed) {
      this.armed = true;
      return cx.notify();
    }
    this.state = "applying";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const d = await this.diskzap(["--apply"]);
        this.freed = d.total_deleted_bytes ?? 0;
        this.free = [d.free_bytes_before, d.free_bytes_after];
        this.state = "done";
      } catch (e) {
        this.state = "error";
        this.error = String(e.message ?? e);
      }
      cx.notify();
    });
  }

  // Not `close()`: Herdr calls View.close() itself when the tab or overlay goes,
  // and a tab.close from there closes whatever tab is active next.
  dismiss() {
    const o = props()?.overlay;
    if (o) closeOverlay(o);
    else run("tab.close", { id: focused()?.tab });
  }

  render(cx) {
    const t = theme();
    const total = this.items.reduce((s, i) => s + i.bytes, 0);
    const where = this.machine ? "This machine" : this.cwd ?? "";
    const rel = (p) => (this.machine || !p.startsWith(this.cwd) ? p : p.slice(this.cwd.replace(/\/$/, "").length + 1));
    const button = (id, label, primary, onClick) =>
      h_flex().id(id).h(32).px(14).items_center().rounded(8).border_1()
        .border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
        .text_color(primary ? t.solid_foreground : t.foreground)
        .cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick).child(label);
    const line = (text, color) => div().text_color(color ?? t.muted).child(text);

    let body;
    if (this.state === "scanning" || this.state === "applying") {
      body = h_flex().gap(8).child(div().text_color(t.accent).frames(SPIN, 80))
        .child(line(this.state === "scanning" ? "Scanning…" : "Reclaiming…"));
    } else if (this.state === "error") {
      body = line(this.error, t.blocked);
    } else if (this.state === "done") {
      const [before, after] = this.free ?? [];
      body = v_flex().gap(4).child(line(`Reclaimed ${human(this.freed)}`, t.done))
        .when(before && after > before, (el) => el.child(line(`Free on disk: ${human(before)} → ${human(after)}`, t.dim)));
    } else if (!this.items.length) {
      body = line(this.machine ? "Nothing reclaimable." : "Nothing reclaimable in this folder. Package caches live outside it.");
    } else {
      body = v_flex().gap(4)
        .child(div().text_color(t.foreground).font_semibold().child(`${human(total)} across ${this.items.length} item(s)`))
        .when(this.heldBack > 0, (el) => el.child(line(`${human(this.heldBack)} more held back (VM disks, app caches): needs the CLI's opt-in flags`, t.dim)))
        .children(this.items.slice(0, 12).map((i, n) =>
          h_flex().id(`i-${n}`).gap(10)
            .child(div().w(72).flex_none().text_color(t.foreground).child(human(i.bytes)))
            .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(rel(i.path)))))
        .when(this.items.length > 12, (el) => el.child(line(`… and ${this.items.length - 12} more`, t.dim)));
    }

    const canReclaim = this.state === "ready" && this.items.length > 0;
    return v_flex().id("diskzap").size_full().min_h(0).p(18).gap(12).bg(t.popover).text_size(13)
      .child(h_flex().items_center()
        .child(div().flex_1().truncate().text_size(15).font_semibold().text_color(t.foreground).child(where)))
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().child(body))
      .child(h_flex().justify_end().gap(8).text_size(12)
        .child(button("close", "Close", false, () => this.dismiss()))
        .when(canReclaim, (el) => el.child(button("reclaim",
          this.armed ? `Delete ${this.items.length} item(s)? Click again` : `Reclaim ${human(total)}`, true,
          (_e, cx) => this.reclaim(cx)))));
  }
}
