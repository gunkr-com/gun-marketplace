// The badge: a small control at the top of the window with the number of open
// Codex questions and how long the oldest has waited. Quiet (dim, no fill) when
// there are none. Click, Enter or Space opens the detail dialog.
import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { theme, exec, openOverlay, shared, setShared, nextCommand, window, checking } from "herdr";
import { NODE, CLI, SHARED_KEY, TICK_KEY, DETAIL, L, now, elapsed } from "./qfmt.js";

export default class QuestionsBadge extends View {
  init(_props, cx) {
    this.count = shared(SHARED_KEY) ?? null;
    this.busy = false;
    this.tick = shared(TICK_KEY) ?? 0;
    this.last = 0;
    this.handle = cx.focus_handle();
    if (checking()) { this.count = { open: 2, oldest_at: now() - 600_000, pending: 1, failed: 0, discovery: "ok" }; return; }
    cx.spawn(async (cx) => this.collect(cx));
    // Every 5 s while the window is shown, every 30 s otherwise; the clock
    // label refreshes every 15 s on its own.
    cx.timer.every(5_000, (cx) => {
      const visible = window()?.visible !== false;
      if (visible || now() - this.last > 30_000) cx.spawn(async (cx) => this.collect(cx));
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "open") this.openDetail();
        else if (c === "refresh") await this.collect(cx);
      }
    });
  }

  async collect(cx) {
    if (this.busy) return;
    this.busy = true;
    try {
      const r = await exec(NODE, [CLI, "count"], { timeout: 100_000 });
      if (r.code === 0) {
        const c = JSON.parse(r.stdout);
        if (c?.schema === 1) { this.count = c; setShared(SHARED_KEY, { open: c.open, oldest_at: c.oldest_at, pending: c.pending, failed: c.failed, discovery: c.discovery, generated_at: c.generated_at }); }
      }
    } catch {}
    this.last = now();
    this.busy = false;
    cx.notify();
  }

  openDetail() {
    openOverlay({ mod: DETAIL, kind: "dialog", width: 720, height: 640 });
  }

  render(cx) {
    const t = theme();
    // The dialog bumps the tick after it changes something; collect again then.
    const tick = shared(TICK_KEY) ?? 0;
    if (tick !== this.tick) { this.tick = tick; cx.spawn(async (cx) => this.collect(cx)); }
    const c = shared(SHARED_KEY) ?? this.count;
    const n = c?.open ?? 0;
    const age = n && c.oldest_at ? elapsed(now() - c.oldest_at) : null;
    const unavailable = c?.discovery === "unavailable";
    const attention = n > 0;
    const warn = (c?.failed ?? 0) > 0;
    const label = attention ? L.badge(n, age) : unavailable ? L.unavailable : L.none;
    const fg = attention ? (warn ? t.blocked : t.accent_foreground) : t.dim;
    const bg = attention ? (warn ? t.raised : t.accent) : null;

    const mark = div().size(16).flex_none().rounded(8).border_1().border_color(attention ? fg : t.dim)
      .flex().items_center().justify_center().text_size(10.5).font_semibold().text_color(fg).child(unavailable && !attention ? "!" : "?");
    // Visible text, so it reads as questions at a glance: "질문 3개 · 24분" / "3 questions · 24m".
    const text = attention && age ? `${L.shortCount(n)} · ${age}` : L.shortCount(n);
    const pill = h_flex().id("questions-badge").role("button").accessibility_label(label).tooltip(label)
      .track_focus(this.handle).tab_index(0)
      .h(28).px(10).gap(6).items_center().flex_none().rounded(14).cursor_pointer()
      .when(Boolean(bg), (el) => el.bg(bg))
      .hover((s) => (attention ? s.opacity(0.9) : s.bg(t.hover)))
      .focus((s) => s.border_1().border_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => this.openDetail())
      .on_key_down((e, cx) => { if (e.key === "enter" || e.key === "space") { cx.stop_propagation(); this.openDetail(); } })
      .child(mark)
      .child(div().text_size(12).when(attention, (el) => el.font_semibold()).text_color(fg).whitespace_nowrap().child(text))
      .when((c?.pending ?? 0) > 0, (el) => el.child(div().size(6).rounded(3).bg(attention ? fg : t.working)));

    return h_flex().id("questions-root").size_full().px(8).items_center().justify_end()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(pill);
  }
}
