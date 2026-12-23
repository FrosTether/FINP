import {trainQuickReply} from "./frostwaiv.mjs";

export const items = Object.freeze(["Classic burger", "Fries", "Iced tea"]);
export const stages = Object.freeze(["New", "Preparing", "Ready", "Completed"]);
export const nextStage = stage => stages.includes(stage) && stage !== stages.at(-1) ? stages[stages.indexOf(stage) + 1] : null;
export const advanceLabel = Object.freeze({New: "Start prep", Preparing: "Mark ready", Ready: "Complete"});

const guides = [
  [["How do I send a ticket?", "Send an order to the kitchen", "How do I send a kitchen ticket?"], "Add a sample item in Build a ticket and tap Send to kitchen. The ticket appears as New."],
  [["How do I finish a kitchen ticket?", "How do I mark a ticket ready?", "Move a ticket through the kitchen"], "Tap Start prep, then Mark ready, then Complete after handoff."],
  [["How do I reset sample tickets?", "Reset the demo"], "Tap Reset sample tickets to clear this tab’s demo queue."],
];
const model = trainQuickReply(guides.flatMap(([questions, a]) => questions.map(q => ({q, a}))));

export function answerQuestion(q) {
  return typeof q === "string" && q.length <= 240 && q.trim() ? model.predict(q)?.row.a ?? null : null;
}

export function formatDraft(list) {
  if (!list.length) return "No items selected.";
  const counts = new Map();
  for (const item of list) counts.set(item, (counts.get(item) || 0) + 1);
  return [...counts].map(([item, count]) => count > 1 ? `${item} × ${count}` : item).join(" · ");
}

if (globalThis.document) {
  const $ = id => document.getElementById(id);
  let draft = [];
  let tickets = [];
  let serial = 7;

  function button(text, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.addEventListener("click", onClick);
    return b;
  }

  function drawMenu() {
    const counts = Object.fromEntries(items.map(item => [item, draft.filter(entry => entry === item).length]));
    $("menu").replaceChildren(...items.map(item => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "secondary";
      b.dataset.count = String(counts[item]);
      b.setAttribute("aria-label", counts[item] ? `Add ${item}, ${counts[item]} on ticket` : `Add ${item}`);
      const name = document.createElement("span");
      name.textContent = "+ " + item;
      const qty = document.createElement("span");
      qty.className = "qty";
      qty.textContent = counts[item] ? "× " + counts[item] : "";
      b.append(name, qty);
      b.addEventListener("click", () => {
        if (draft.length < 12) draft = [...draft, item];
        drawDraft();
        drawQueue();
      });
      return b;
    }));
  }

  function drawDraft() {
    $("draft").textContent = formatDraft(draft);
    $("draft-count").textContent = draft.length === 1 ? "1 item" : draft.length + " items";
    $("send").disabled = !draft.length || tickets.length >= 12;
    drawMenu();
  }

  function drawQueue(focus) {
    const open = tickets.filter(ticket => ticket.stage !== "Completed").length;
    $("queue-count").textContent = open + " open";
    const ticketList = tickets.map(({id, list, stage}) => {
      const card = document.createElement("article");
      card.className = "ticket";
      card.dataset.stage = stage;
      const top = document.createElement("div");
      top.className = "ticket-top";
      const heading = document.createElement("h3");
      heading.textContent = "Ticket " + id;
      const status = document.createElement("span");
      status.className = "stage";
      status.textContent = stage;
      top.append(heading, status);
      const rail = document.createElement("div");
      rail.className = "stages";
      rail.setAttribute("aria-hidden", "true");
      const short = {New: "New", Preparing: "Prep", Ready: "Ready", Completed: "Done"};
      for (const name of stages) {
        const mark = document.createElement("span");
        mark.textContent = short[name];
        if (stages.indexOf(name) <= stages.indexOf(stage)) mark.dataset.on = "yes";
        rail.append(mark);
      }
      const line = document.createElement("p");
      line.textContent = formatDraft(list);
      card.append(top, rail, line);
      if (nextStage(stage)) {
        const next = button(advanceLabel[stage], () => {
          tickets = tickets.map(ticket => ticket.id === id ? {...ticket, stage: nextStage(ticket.stage)} : ticket);
          drawQueue(id);
        });
        card.append(next);
        if (focus === id) queueMicrotask(() => next.focus());
      } else if (focus === id) {
        heading.tabIndex = -1;
        queueMicrotask(() => heading.focus());
      }
      return card;
    });
    $("queue").replaceChildren(...(ticketList.length ? ticketList : [Object.assign(document.createElement("p"), {textContent: "No sample tickets yet."})]));
    $("sample").disabled = tickets.length >= 12 || tickets.some(ticket => ticket.id === 7);
    $("reset").disabled = !tickets.length && !draft.length;
  }

  function addTicket(list, sample = false) {
    if (!list.length || tickets.length >= 12) return;
    const id = sample ? 7 : Math.max(serial++, 8);
    if (!sample && serial < 9) serial = 9;
    tickets = [...tickets, {id, list, stage: "New"}];
    drawDraft();
    drawQueue(id);
  }

  $("send").onclick = () => {
    const list = draft;
    draft = [];
    addTicket(list);
  };
  $("sample").onclick = () => addTicket([...items], true);
  $("reset").onclick = () => {
    draft = [];
    tickets = [];
    serial = 7;
    drawDraft();
    drawQueue();
    $("sample").focus();
  };

  function showAnswer() {
    $("answer").textContent = answerQuestion($("question").value) ?? "No reliable match. Ask about sending, finishing, or resetting a sample ticket.";
  }
  $("guide").onsubmit = event => {
    event.preventDefault();
    showAnswer();
  };
  $("example").onclick = () => {
    $("question").value = $("example").textContent;
    showAnswer();
  };

  drawDraft();
  drawQueue();
}
