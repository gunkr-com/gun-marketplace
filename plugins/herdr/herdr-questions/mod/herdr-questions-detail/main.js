// The detail dialog: every open Codex question by project and session, with
// recently answered or dismissed ones below. Pick a question to answer it: an
// option fills the answer, or type a free one; Send types it into the session
// that asked, as Codex's own reply. Dismiss hides a question. What is typed here
// is kept per question while the dialog is open, and only cleared once that
// exact answer is confirmed in the session.
import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { theme, props, closeOverlay, exec, setShared, shared, checking } from "herdr";
import { NODE, CLI, TICK_KEY, L, now, elapsed } from "./qfmt.js";

export default class QuestionsDetail extends View {
  init(_props, cx) {
    this.snap = null;
    this.loading = true;
    this.loadSeq = 0; // single flight: only the newest load may replace the snapshot
    this.inFlight = false;
    this.again = false;
    this.selected = null;
    this.drafts = {}; // key -> text typed for that question (memory only)
    this.chosen = {}; // key -> option picked
    this.sending = {}; // key -> text being sent
    this.notes = {}; // key -> {code, ok}
    this.showRecent = false;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.input = InputState.new({ placeholder: L.placeholder });
    this.input.on("change", (_e, cx) => {
      if (!this.selected) return;
      const v = this.input.value();
      this.drafts[this.selected] = v;
      if (this.chosen[this.selected] != null && v !== this.chosen[this.selected]) delete this.chosen[this.selected];
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.send(cx, false));
    if (checking()) {
      // herdr-app check: draw every part once with a made-up question.
      this.loading = false;
      const q = (key, status, extra) => ({ key, title: "Which option?", options: ["One", "Two"], index: 0, count: 2, status, asked_at: now() - 90_000, answered_at: null, answered_by: null, dismissed_at: null, delivery: null, project: "project", thread: "abcd1234", session: { state: "live", where: "project / 1", terminal: "t1", status: "working" }, ...extra });
      this.snap = { schema: 1, generated_at: now(), discovery: "ok", questions: [q("a#0", "open", { delivery: { state: "uncertain", reason: "not_seen", at: now() } }), q("b#0", "dismissed", {})] };
      this.showRecent = true;
      this.selected = "a#0";
      this.chosen["a#0"] = "One";
      this.notes["a#0"] = { code: "draft", ok: false };
      return;
    }
    cx.spawn(async (cx) => this.load(cx));
    cx.timer.every(5_000, (cx) => cx.spawn(async (cx) => this.load(cx)));
  }

  async load(cx) {
    if (this.inFlight) { this.again = true; return; }
    this.inFlight = true;
    const seq = ++this.loadSeq;
    try {
      const r = await exec(NODE, [CLI, "snapshot"], { timeout: 100_000 });
      const s = r.code === 0 ? JSON.parse(r.stdout) : null;
      if (s?.schema === 1 && seq === this.loadSeq && (!this.snap || s.generated_at >= this.snap.generated_at)) this.snap = s;
    } catch {}
    this.loading = false;
    this.inFlight = false;
    const qs = this.snap?.questions ?? [];
    if (this.selected && !qs.some((q) => q.key === this.selected)) this.select(null);
    if (!this.selected) { const first = qs.find((q) => q.status === "open"); if (first) this.select(first.key); }
    cx.notify();
    if (this.again) { this.again = false; await this.load(cx); }
  }

  select(key) {
    if (key === this.selected) return;
    if (this.selected) this.drafts[this.selected] = this.input.value();
    this.selected = key;
    this.input.set_value(key ? this.drafts[key] ?? "" : "");
  }

  bump() { setShared(TICK_KEY, ((shared(TICK_KEY) ?? 0) + 1) % 1e9); }

  async cli(args) {
    try {
      const r = await exec(NODE, [CLI, ...args], { timeout: 255_000 });
      return r.code === 0 ? JSON.parse(r.stdout) : null;
    } catch { return null; }
  }

  send(cx, afterCheck) {
    const q = this.current();
    if (!q || this.sending[q.key] != null || q.status !== "open" || q.session?.state !== "live") return;
    const text = this.input.value();
    if (!text.trim()) { this.notes[q.key] = { code: "invalid_answer", ok: false }; cx.notify(); return; }
    const key = q.key;
    this.sending[key] = text;
    this.notes[key] = { code: "sending", ok: true };
    cx.notify();
    cx.spawn(async (cx) => {
      const res = await this.cli(["answer", key, text, ...(afterCheck ? ["--after-check"] : [])]);
      // No answer from the CLI (a timeout, a crash) is "unconfirmed", never "not sent".
      this.notes[key] = res ? { code: res.code, ok: res.ok } : { code: "unconfirmed", ok: false };
      delete this.sending[key];
      // Clear only that question's draft, and only while it still holds what was sent.
      if (res?.ok && res.code === "delivered" && this.drafts[key] === text) {
        delete this.drafts[key]; delete this.chosen[key];
        if (this.selected === key && this.input.value() === text) this.input.set_value("");
      }
      this.bump();
      await this.load(cx);
    });
  }

  act(cx, cmd, key) {
    if (this.sending[key] != null) return;
    this.notes[key] = { code: "sending", ok: true };
    cx.notify();
    cx.spawn(async (cx) => {
      const res = await this.cli([cmd, key]);
      if (res?.ok) delete this.notes[key];
      else this.notes[key] = res ? { code: res.code, ok: false } : { code: "unconfirmed", ok: false };
      this.bump();
      await this.load(cx);
    });
  }

  pick(cx, q, o) {
    this.chosen[q.key] = o;
    this.drafts[q.key] = o;
    if (this.selected === q.key) this.input.set_value(o);
    cx.notify();
  }

  current() { return (this.snap?.questions ?? []).find((q) => q.key === this.selected) ?? null; }

  key(e, cx) {
    if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); }
  }

  /** A button: click, Enter or Space runs action(cx) with that event's cx. */
  button(t, id, text, { primary = false, disabled = false, label, action }) {
    return h_flex().id(id).role("button").accessibility_label(label ?? text).tab_index(0).disabled(disabled)
      .h(30).px(12).items_center().flex_none().rounded(7).border_1()
      .border_color(primary && !disabled ? t.solid : t.input).bg(primary && !disabled ? t.solid : t.raised)
      .text_color(disabled ? t.dim : primary ? t.solid_foreground : t.foreground).text_size(12.3)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((_e, cx) => action(cx))
        .on_key_down((e, cx) => { if (e.key === "enter" || e.key === "space") { cx.stop_propagation(); action(cx); } }))
      .focus((s) => s.border_color(t.accent))
      .child(text);
  }

  chip(text, color) {
    return div().px(6).h(17).flex_none().rounded(8).border_1().border_color(color).text_color(color).text_size(10.5).flex().items_center().child(text);
  }

  statusLine(q) {
    if (q.status === "answered") return { text: L.answered[q.answered_by] ?? L.answered.native, bad: false };
    if (q.status === "dismissed") return { text: L.dismissed, bad: false };
    const d = q.delivery?.state;
    if (d) return { text: L.delivery[d] ?? d, bad: ["failed", "uncertain", "astray"].includes(d) };
    return null;
  }

  row(t, q, n) {
    const sel = q.key === this.selected;
    const meta = [q.project, q.session?.where, q.session?.terminal, q.thread ? `#${q.thread}` : null, L.ago(elapsed(n - q.asked_at))].filter(Boolean).join(" · ");
    const st = this.statusLine(q);
    const ss = q.session?.state ?? "unknown";
    const choose = (cx) => { this.select(q.key); cx.notify(); };
    return v_flex().id(`q-${q.key}`).role("button").accessibility_label(`${q.title}. ${meta}`).selected(sel).tab_index(0)
      .gap(4).px(12).py(9).rounded(8).cursor_pointer()
      .border_1().border_color(sel ? t.accent : t.border).bg(sel ? t.selected : t.surface)
      .hover((s) => s.bg(t.hover)).focus((s) => s.border_color(t.accent))
      .on_click((_e, cx) => choose(cx))
      .on_key_down((e, cx) => { if (e.key === "enter" || e.key === "space") { cx.stop_propagation(); choose(cx); } })
      .child(h_flex().gap(6).items_center().min_w(0)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(meta))
        .when(q.count > 1, (el) => el.child(div().flex_none().text_size(10.5).text_color(t.dim).child(L.of(q.index + 1, q.count))))
        .when(q.status === "open", (el) => el.child(this.chip(L.session[ss] ?? ss, ss === "live" ? t.done : ss === "offline" ? t.dim : t.blocked))))
      .child(div().text_size(12.6).text_color(q.status === "open" ? t.foreground : t.muted).max_h(36).overflow_hidden().child(q.title))
      .when(Boolean(st), (el) => el.child(div().text_size(11).text_color(st.bad ? t.blocked : t.dim).child(st.text)));
  }

  panel(t, q) {
    if (!q) return div().p(16).border_t(1).border_color(t.border).text_size(12).text_color(t.dim).child(L.pick);
    const note = this.notes[q.key];
    const sending = this.sending[q.key] != null;
    const live = q.session?.state === "live";
    const d = q.delivery?.state;
    const uncertain = d === "uncertain" || d === "astray";
    const canSend = q.status === "open" && live && !sending && d !== "pending" && !uncertain;
    const reason = q.status === "open" && !live ? L.codes[q.session?.state === "offline" ? "offline" : q.session?.state === "ambiguous" ? "ambiguous" : "unknown"] : null;
    const noteText = note ? (note.code === "sending" ? L.sending : L.codes[note.code] ?? L.codes.error) : null;
    return v_flex().gap(10).p(14).flex_none().border_t(1).border_color(t.border).bg(t.popover)
      .child(div().id("q-full").text_size(13.2).font_medium().text_color(t.foreground).max_h(96).overflow_y_scroll().child(q.title))
      .when(q.status === "open" && q.options.length > 0, (el) => el.child(h_flex().flex_wrap().gap(6).children(q.options.map((o, i) => {
        const on = this.chosen[q.key] === o;
        return h_flex().id(`opt-${i}`).role("button").accessibility_label(o).selected(on).set_position(i + 1, q.options.length).tab_index(0)
          .min_h(28).px(10).py(4).items_center().rounded(7).border_1().cursor_pointer()
          .border_color(on ? t.accent : t.input).bg(on ? t.selected : t.raised).text_size(12).text_color(t.foreground)
          .hover((s) => s.bg(t.hover)).focus((s) => s.border_color(t.accent))
          .on_click((_e, cx) => this.pick(cx, q, o))
          .on_key_down((e, cx) => { if (e.key === "enter" || e.key === "space") { cx.stop_propagation(); this.pick(cx, q, o); } })
          .child(o);
      }))))
      .when(q.status === "open", (el) => el.child(v_flex().gap(5)
        .child(div().text_size(11).text_color(t.dim).child(L.answerLabel))
        .child(Input.new(this.input).accessibility_label(L.answerLabel).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.6).text_color(t.foreground))))
      .when(Boolean(reason), (el) => el.child(div().text_size(11.5).text_color(t.blocked).child(reason)))
      .when(Boolean(noteText), (el) => el.child(div().role("status").text_size(11.5).text_color(note && !note.ok ? t.blocked : t.muted).child(noteText)))
      .child(h_flex().gap(8).justify_end()
        .when(q.status === "open", (el) => el
          .child(this.button(t, "q-dismiss", L.dismiss, { disabled: sending || d === "pending", action: (cx) => this.act(cx, "dismiss", q.key) }))
          .when(uncertain && live, (el) => el.child(this.button(t, "q-again", L.sendAgain, { disabled: sending, action: (cx) => this.send(cx, true) })))
          .child(this.button(t, "q-send", sending ? L.sending : L.send, { primary: true, disabled: !canSend, action: (cx) => this.send(cx, false) })))
        .when(q.status === "dismissed", (el) => el.child(this.button(t, "q-restore", L.restore, { action: (cx) => this.act(cx, "restore", q.key) }))));
  }

  render(cx) {
    const t = theme();
    const n = now();
    const qs = this.snap?.questions ?? [];
    const open = qs.filter((q) => q.status === "open").sort((a, b) => (a.project ?? "").localeCompare(b.project ?? "") || (a.session?.where ?? "").localeCompare(b.session?.where ?? "") || a.asked_at - b.asked_at);
    const recent = qs.filter((q) => q.status !== "open").sort((a, b) => b.asked_at - a.asked_at);
    const unavailable = this.snap?.discovery === "unavailable";
    const toggleRecent = (cx) => { this.showRecent = !this.showRecent; cx.notify(); };

    const header = h_flex().gap(8).items_center().px(16).h(48).flex_none().border_b(1).border_color(t.border)
      .child(div().text_size(14.5).font_semibold().text_color(t.foreground).child(L.title))
      .child(div().text_size(12).text_color(t.dim).child(`${open.length}`))
      .child(div().flex_1())
      .when(unavailable, (el) => el.child(div().text_size(11).text_color(t.blocked).child(L.unavailable)))
      .child(this.button(t, "q-refresh", L.refresh, { action: (cx) => cx.spawn(async (cx) => this.load(cx)) }))
      .child(this.button(t, "q-close", L.close, { label: `${L.close} (Esc)`, action: () => closeOverlay(props().overlay) }));

    const list = v_flex().id("q-list").flex_1().min_h(0).overflow_y_scroll().p(12).gap(6)
      .when(this.loading && !this.snap, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child("…")))
      .when(!this.loading && !open.length, (el) => el.child(div().p(8).text_size(12).text_color(t.dim).child(L.empty)))
      .children(open.map((q) => this.row(t, q, n)))
      .when(recent.length > 0, (el) => el
        .child(h_flex().id("q-recent").role("button").accessibility_label(L.recent).tab_index(0).pt(10).gap(6).items_center().cursor_pointer()
          .on_click((_e, cx) => toggleRecent(cx))
          .on_key_down((e, cx) => { if (e.key === "enter" || e.key === "space") { cx.stop_propagation(); toggleRecent(cx); } })
          .child(div().text_size(11).text_color(t.dim).child(`${this.showRecent ? "▾" : "▸"} ${L.recent} (${recent.length})`)))
        .when(this.showRecent, (el) => el.children(recent.map((q) => this.row(t, q, n)))));

    return v_flex().id("questions-detail").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().bg(t.popover).text_color(t.foreground)
      .child(header)
      .child(list)
      .child(this.panel(t, this.current()));
  }
}
