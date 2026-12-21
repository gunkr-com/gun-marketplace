// Shared by the badge and the detail dialog. install.mjs fills in the @...@ values.
export const PACKAGE = "herdr-questions";
export const NODE = "@NODE@";
export const CLI = "@QHOME@/bin/herdr-questions.mjs";
export const LANG = "@LANG@" === "ko" ? "ko" : "en";
// Counts only (never question text): shared state is saved by Herdr in shared.json.
export const SHARED_KEY = "herdr-questions.count";
export const TICK_KEY = "herdr-questions.tick";
export const DETAIL = "herdr-questions-detail";

export const now = () => Date.now();

/** "8s", "5m", "2h", "3d" (Korean: "8초", "5분", "2시간", "3일") */
export function elapsed(ms) {
  const u = LANG === "ko" ? ["초", "분", "시간", "일"] : ["s", "m", "h", "d"];
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}${u[0]}`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}${u[1]}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}${u[2]}`;
  return `${Math.floor(h / 24)}${u[3]}`;
}

const STRINGS = {
  en: {
    none: "No open Codex questions",
    short: "Questions",
    shortCount: (n) => `${n} question${n === 1 ? "" : "s"}`,
    badge: (n, age) => `${n} open Codex question${n === 1 ? "" : "s"}, oldest waiting ${age}`,
    unavailable: "Cannot see Codex sessions right now",
    title: "Codex questions",
    refresh: "Refresh",
    close: "Close",
    open: "Open",
    recent: "Answered or dismissed (last day)",
    empty: "No open questions. New ones from Codex sessions in Herdr show up here.",
    ago: (a) => `${a} ago`,
    of: (i, n) => `question ${i} of ${n}`,
    session: { live: "open", offline: "not open", ambiguous: "unclear", unknown: "unknown" },
    answerLabel: "Your answer",
    placeholder: "Type an answer, or pick an option above",
    send: "Send to session",
    sending: "Sending…",
    dismiss: "Dismiss",
    restore: "Restore",
    pick: "Select a question to answer it.",
    answered: { herdr: "Answered from here", native: "Answered in the session" },
    dismissed: "Dismissed",
    delivery: { pending: "Sent; waiting to see it in the session", delivered: "Delivered", failed: "Not delivered (nothing was typed)", uncertain: "Delivery unconfirmed: check the session", superseded: "Native answer seen first; ours may also have been typed", astray: "Went to another conversation: check the session" },
    sendAgain: "I checked: send again",
    codes: {
      delivered: "Delivered: the session received the answer.",
      answered_elsewhere: "A native answer was seen in the session first; the answer being sent may also have been typed. Check the session.",
      pending: "Sent. Waiting to see it in the session's transcript.",
      not_found: "This question is no longer listed.",
      not_open: "This question is already answered or dismissed.",
      already_sending: "An answer to this question is already being sent.",
      invalid_answer: "Type an answer first (at most 4000 characters).",
      offline: "That session is not open in a Herdr terminal. Resume it (codex resume), then send.",
      unknown: "Codex sessions cannot be listed right now. Nothing was sent.",
      ambiguous: "Cannot tell which terminal or conversation to send to. Nothing was sent; answer in the session itself.",
      blocked: "The session is waiting on a dialog (such as an approval). Nothing was sent; handle it in the terminal first.",
      composer_not_visible: "The session's input box is not showing (a menu or another view is open). Nothing was sent.",
      draft: "The session's input box has text in it. Nothing was sent, so that text is kept: send or clear it first.",
      identity_unconfirmed: "Cannot confirm the terminal still shows this conversation. Nothing was sent.",
      different_conversation: "The terminal shows a different conversation now (after /clear or a hand-off). Nothing was sent.",
      status_changed: "The session changed state while sending. Nothing was sent; try again.",
      send_failed: "Typing into the terminal failed; nothing was typed.",
      other_conversation: "The answer went to another conversation in that terminal. Check the terminal.",
      busy: "Busy; try again in a moment. Nothing was sent.",
      uncertain: "Delivery could not be confirmed. It may still arrive: check the session before sending again.",
      catching_up: "Still reading this session's transcript. Nothing was sent; try again in a moment.",
      unconfirmed: "Could not confirm what happened. Check the list and the session before sending again.",
      error: "Could not confirm what happened. Check the list and the session before sending again.",
    },
  },
  ko: {
    none: "열린 Codex 질문 없음",
    short: "질문",
    shortCount: (n) => `질문 ${n}개`,
    badge: (n, age) => `미응답 Codex 질문 ${n}개, 가장 오래된 것 ${age}`,
    unavailable: "지금은 Codex 세션을 확인할 수 없음",
    title: "Codex 질문",
    refresh: "새로고침",
    close: "닫기",
    open: "미응답",
    recent: "답변·닫은 질문 (최근 하루)",
    empty: "미응답 질문이 없습니다. Herdr의 Codex 세션이 묻는 질문이 여기에 쌓입니다.",
    ago: (a) => `${a} 전`,
    of: (i, n) => `질문 ${i}/${n}`,
    session: { live: "열림", offline: "열려 있지 않음", ambiguous: "대상 불명확", unknown: "확인 불가" },
    answerLabel: "답변",
    placeholder: "답을 입력하거나 위의 선택지를 고르세요",
    send: "세션에 보내기",
    sending: "보내는 중…",
    dismiss: "닫기 처리",
    restore: "되돌리기",
    pick: "답할 질문을 고르세요.",
    answered: { herdr: "여기서 답변함", native: "세션에서 답변함" },
    dismissed: "닫음",
    delivery: { pending: "보냄, 세션 기록 확인 중", delivered: "전달됨", failed: "전달 안 됨 (입력되지 않음)", uncertain: "전달 확인 불가: 세션을 확인하세요", superseded: "네이티브 답변 먼저 확인, 보낸 답도 입력됐을 수 있음", astray: "다른 대화로 들어감: 세션을 확인하세요" },
    sendAgain: "확인함: 다시 보내기",
    codes: {
      delivered: "전달됨: 세션이 답을 받았습니다.",
      answered_elsewhere: "세션에서 네이티브 답변을 확인했습니다. 보내던 답변도 입력되었을 수 있으니 세션을 확인하세요.",
      pending: "보냈습니다. 세션 기록에 나타나기를 기다리는 중입니다.",
      not_found: "이 질문은 더 이상 목록에 없습니다.",
      not_open: "이미 답했거나 닫은 질문입니다.",
      already_sending: "이 질문의 답을 이미 보내는 중입니다.",
      invalid_answer: "먼저 답을 입력하세요 (최대 4000자).",
      offline: "이 세션은 Herdr 터미널에 열려 있지 않습니다. codex resume으로 다시 연 뒤 보내세요.",
      unknown: "지금은 Codex 세션을 확인할 수 없습니다. 보내지 않았습니다.",
      ambiguous: "어느 터미널·대화로 보낼지 확정할 수 없습니다. 보내지 않았습니다. 세션에서 직접 답하세요.",
      blocked: "세션이 승인 같은 대화상자를 기다리는 중입니다. 보내지 않았습니다. 터미널에서 먼저 처리하세요.",
      composer_not_visible: "세션 입력창이 보이지 않습니다(메뉴나 다른 화면이 열림). 보내지 않았습니다.",
      draft: "세션 입력창에 작성 중인 내용이 있습니다. 그 내용을 지키려고 보내지 않았습니다. 먼저 보내거나 지우세요.",
      identity_unconfirmed: "터미널이 아직 이 대화를 보여 주는지 확인할 수 없습니다. 보내지 않았습니다.",
      different_conversation: "터미널이 이제 다른 대화를 보여 줍니다(/clear 또는 인계 뒤). 보내지 않았습니다.",
      status_changed: "보내는 사이 세션 상태가 바뀌었습니다. 보내지 않았습니다. 다시 시도하세요.",
      send_failed: "터미널에 입력하지 못했습니다(입력되지 않음).",
      other_conversation: "답이 그 터미널의 다른 대화로 들어갔습니다. 터미널을 확인하세요.",
      busy: "처리 중입니다. 잠시 뒤 다시 시도하세요. 보내지 않았습니다.",
      uncertain: "전달을 확인하지 못했습니다. 늦게 도착할 수 있으니 다시 보내기 전에 세션을 확인하세요.",
      catching_up: "아직 이 세션 기록을 읽는 중입니다. 보내지 않았습니다. 잠시 뒤 다시 시도하세요.",
      unconfirmed: "결과를 확인하지 못했습니다. 다시 보내기 전에 목록과 세션을 확인하세요.",
      error: "결과를 확인하지 못했습니다. 다시 보내기 전에 목록과 세션을 확인하세요.",
    },
  },
};

export const L = STRINGS[LANG];
