const workspace = document.querySelector("#workspace");
const notice = document.querySelector("#notice");
const modal = document.querySelector("#modal");
const names = {slack: "Slack", jira: "Jira", knowledge: "Knowledge review", sources: "Data sources"};
const categories = {
  reusable: "Reusable directions",
  permission: "One-off permission grant",
  unconfirmed: "Unconfirmed guess",
  article_miss: "Existing article missed the wording"
};
const modelStatuses = {
  completed: "Classified by local Qwen",
  timeout: "Ollama request timed out",
  connection_error: "Could not connect to Ollama",
  model_error: "Ollama returned a model error",
  not_needed: "Answered by the local app",
  legacy_unverified: "Original model status unavailable"
};
const matchStatuses = {
  matched: "Approved article matched",
  no_published_article: "No matching approved article",
  not_attempted: "Article match skipped"
};
const routeStatuses = {
  matched: "Guide rule matched",
  missing: "No guide match",
  ambiguous: "Multiple possible rules",
  unavailable: "Guide unavailable",
  simulated: "Simulated routing"
};
const proposalStatus = {draft: "In review", published: "Published", rejected: "Rejected", retired: "Retired"};
let state;
let model;
let sources;
let sourcesError;
let loadingSources = false;
let sourceImportOpen = false;
let sourceImportText = "";
let recentAnswer;
let currentThread;
let currentTicket;
let currentProposal;
let editingProposal;
let creatingTicket = false;
let scheduleOpen = false;
let pendingSchedule;
let busy = false;
let refreshNeeded = false;
let refreshSequence = 0;
let statusSequence = 0;
let modalType;
let selectedDiagnostic;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[char]);
}

const last = values => values.at(-1);
const initials = name => String(name).trim().split(/\s+/).slice(0, 2).map(part => part.charAt(0)).join("").toUpperCase();
const clamped = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

function timestamp(value, full = false) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return esc(value);
  const format = full ? {dateStyle: "medium", timeStyle: "short"} : {timeStyle: "short"};
  return `<time datetime="${esc(value)}" title="${esc(date.toLocaleString())}">${esc(date.toLocaleString(undefined, format))}</time>`;
}

function route() {
  const [view, id, revision] = location.hash.slice(1).split("/");
  return {view: Object.hasOwn(names, view) ? view : "slack", id, revision};
}

const href = (view, id, rev) => `#${view}${id ? `/${encodeURIComponent(id)}` : ""}${rev ? `/${rev}` : ""}`;
const test = id => id ? ` data-testid="${esc(id)}"` : "";
const pill = (text, tone = "") => `<span class="pill ${tone}">${esc(text)}</span>`;
const copy = text => `<p class="copy">${esc(text)}</p>`;
const button = (label, action, tone = "", id = "", attributes = "") =>
  `<button type="button" class="button ${tone}" data-action="${action}"${test(id)} ${attributes}>${esc(label)}</button>`;

function setNotice(text = "", error = false) {
  notice.textContent = text;
  notice.classList.toggle("error", error);
  notice.classList.toggle("busy", busy && !error && Boolean(text));
  notice.hidden = !text;
}

async function api(path, body) {
  const options = body === undefined ? {cache: "no-store"} : {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(body)
  };
  const response = await fetch(`/api/${path}`, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || `Local request failed (${response.status}).`);
    error.sources = data.sources;
    throw error;
  }
  return data;
}

function accept(result) {
  if (result.state) {
    state = result.state;
    refreshSequence++;
  }
  return result;
}

function displayedAnswer() {
  const {view} = route();
  if (view === "slack") return state?.slack_threads.find(item => item.id === currentThread)?.messages.filter(item => item.answer).at(-1)?.answer;
  if (view === "jira") return state?.tickets.find(item => item.key === currentTicket)?.suggestion;
}

function renderModelStatus() {
  const dot = document.querySelector("#model-dot");
  const label = document.querySelector("#model-label");
  const answer = displayedAnswer() ?? recentAnswer;
  if (!model) {
    dot.className = "status-dot pending";
    label.textContent = "Model diagnostics";
  } else if (!model.available) {
    dot.className = "status-dot offline";
    label.textContent = "Ollama unavailable";
  } else if (answer?.kind === "unavailable") {
    dot.className = "status-dot pending";
    label.textContent = "Model request failed";
  } else {
    dot.className = "status-dot";
    label.textContent = "Ollama ready";
  }
}

async function checkModel() {
  const generation = ++statusSequence;
  let result;
  try {
    result = await api("model");
  } catch (error) {
    result = {available: false, model: "qwen3:1.7b", detail: error.message};
  }
  if (generation === statusSequence) {
    model = result;
    renderModelStatus();
    if (modal.open && modalType === "model") renderModelDialog();
  }
}

function modelText(answer) {
  if (!answer?.model || answer.model_status === "not_needed") return "";
  return `${esc(answer.model)}${Number.isFinite(answer.elapsed_ms) ? ` · ${(answer.elapsed_ms / 1000).toFixed(2)} s` : ""}`;
}

function modelStatus(answer) {
  return modelStatuses[answer.model_status] ?? (answer.kind === "unavailable" ? "Classification failed" : "Classified locally");
}

function modelDialogContent() {
  const answer = selectedDiagnostic?.answer ?? displayedAnswer() ?? recentAnswer;
  const attempts = selectedDiagnostic?.attempts ?? [];
  return `<h2 id="modal-title">${selectedDiagnostic ? `Request diagnostics · ${esc(selectedDiagnostic.key)}` : "Model diagnostics"}</h2>
    <p class="small">${model ? esc(model.detail) : "Checking the local Ollama connection…"}</p>
    <dl class="evidence">
      <dt>Ollama</dt><dd>${model ? pill(model.available ? "Available" : "Unavailable", model.available ? "green" : "red") : "Checking"}</dd>
      <dt>Model</dt><dd>${esc(model?.model || "qwen3:1.7b")}</dd>
      ${answer ? `<dt>Request status</dt><dd data-testid="diagnostic-request-status">${esc(modelStatus(answer))}${modelText(answer) ? ` · ${modelText(answer)}` : ""}</dd>
      ${answer.match_status ? `<dt>Knowledge lookup</dt><dd data-testid="diagnostic-match-status">${esc(matchStatuses[answer.match_status] || answer.match_status)}</dd>` : ""}
      ${answer.request_id ? `<dt>Request ID</dt><dd class="source-value">${esc(answer.request_id)}</dd>` : ""}
      ${answer.application ? `<dt>App or service</dt><dd>${esc(answer.application)}</dd>` : ""}
      ${answer.intent ? `<dt>Intent</dt><dd>${esc(answer.intent)}</dd>` : ""}
      ${answer.topic ? `<dt>Topic</dt><dd>${esc(answer.topic)}</dd>` : ""}
      <dt>Approved revision</dt><dd>${answer.article ? citation(answer.article) : "None for this request"}</dd>
      ${answer.reason ? `<dt>Request detail</dt><dd>${esc(answer.reason)}</dd>` : ""}` : ""}
    </dl>
    ${attempts.length > 1 ? `<details class="spaced"><summary>Request attempts (${attempts.length})</summary>
      <ol class="clean-list spaced">${[...attempts].reverse().map(attempt => `<li class="event"><strong>${esc(modelStatus(attempt))}</strong> <span class="small">·</span> ${timestamp(attempt.classified_at, true)}${attempt.article ? citation(attempt.article) : ""}</li>`).join("")}</ol>
    </details>` : ""}
    <div class="actions">${button("Check connection", "model-check", "", "model-check")}${button("Close", "modal-close", "primary")}</div>`;
}

function renderModelDialog() {
  const focus = document.activeElement?.dataset.action;
  modal.innerHTML = modelDialogContent();
  if (focus) modal.querySelector(`[data-action="${focus}"]`)?.focus();
}

function citation(article) {
  if (!article) return "";
  const revision = article.revision;
  return `<div class="citation" data-testid="article-citation"><span>Source</span>
    <a href="${href("knowledge", article.key, revision)}">${esc(article.key)} · Revision ${esc(revision)}</a>
    <span>${esc(article.title)}</span></div>`;
}

function workspaceHeader(view, subtitle, controls = "") {
  return `<header class="workspace-head">
    <div class="workspace-heading"><span class="workspace-icon ${view}-icon" aria-hidden="true">${{slack: "#", jira: "◇", knowledge: "▤", sources: "▤"}[view]}</span>
      <div><h2>${names[view]}</h2><p>${subtitle}</p></div></div>
    ${controls ? `<div class="right-actions">${controls}</div>` : ""}
  </header>`;
}

function renderSlack() {
  const threads = state.slack_threads;
  const thread = threads.find(item => item.id === currentThread) ?? threads[0];
  currentThread = thread?.id;
  const strings = state.actors;
  const messages = thread?.messages ?? [];
  const latest = messages.filter(item => item.answer).at(-1);
  const threadList = threads.map(item =>
    `<a class="list-item" href="${href("slack", item.id)}" aria-current="${item.id === currentThread}" data-testid="slack-thread"><strong>${esc(clamped(item.title || "New IT help thread", 62))}</strong><small>${item.ticket_key ? `Ticket ${esc(item.ticket_key)}` : "#it-help"}</small></a>`).join("");
  const messageList = messages.map(item => {
    const dottie = item.author === "dottie";
    const author = dottie ? "Dottie" : strings.employee;
    return `<article class="message" data-testid="${dottie ? "slack-reply" : "slack-message"}"${item.answer ? ` data-answer-kind="${esc(item.answer.kind)}"` : ""}>
      <span class="avatar ${dottie ? "dottie" : ""}" aria-hidden="true">${esc(dottie ? "D" : initials(author))}</span>
      <div>
        <div class="byline"><strong>${esc(author)}</strong>${dottie ? pill("Employee-visible", "green") : ""}${timestamp(item.at)}</div>
        ${copy(item.text)}${citation(item.answer?.article)}
      </div>
    </article>`;
  }).join("");
  const help = latest && ["handoff", "clarify", "unavailable"].includes(latest.answer.kind);
  const ticket = state.tickets.find(item => item.key === thread?.ticket_key);
  const handoff = ticket ? `<div class="callout ticket-handoff" data-testid="slack-ticket"><strong>IT help requested</strong><p class="small">Your request is in local ticket <a href="${href("jira", ticket.key)}">${esc(ticket.key)}</a> · ${esc(ticket.owner)}</p></div>` : "";
  const canUpdateTicket = ticket?.status === "open" && ticket.slack_event_id !== latest?.in_reply_to;
  return `<section class="surface">
    ${workspaceHeader("slack", "Employee view · #it-help", button("New thread", "slack-new", "", "slack-new"))}
    <div class="workspace-layout">
      <aside class="workspace-list"><h3>IT help threads</h3><div class="list-items">${threadList || '<p class="list-empty">Your threads will appear here.</p>'}</div></aside>
      <div class="workspace-detail">
        <div class="thread-head"><h3>${esc(thread?.title || "#it-help")}</h3><span>${esc(strings.employee)} · employee</span></div>
        <div class="messages" aria-label="Thread messages">
          ${messageList || '<div class="empty-message"><h3>Ask Dottie for IT help</h3><p>Try “Where’s Groundswell?” or ask about another app. Your reply will appear in this thread.</p></div>'}
          ${handoff}
          ${help ? `<div class="actions">
            ${!ticket || canUpdateTicket ? button(ticket ? "Update IT help ticket" : "Get IT help", "slack-handoff", "primary", "slack-handoff") : ""}
            ${latest.answer.kind === "unavailable" ? button("Retry", "slack-retry", "", "slack-retry", `data-id="${esc(latest.id)}"`) : ""}
          </div>` : ""}
          ${latest?.answer.kind === "unavailable" && latest.answer.reason ? `<p class="small">${esc(latest.answer.reason)}</p>` : ""}
        </div>
        <form class="thread-composer" data-form="slack-send">
          <div class="composer-box"><label class="sr-only" for="slack-input">Message Dottie</label>
          <textarea id="slack-input" data-testid="slack-input" name="text" rows="2" maxlength="4000" required placeholder="Message Dottie…"></textarea>
          <div class="composer-footer"><small>Your message stays in this simulated thread.</small><button class="button primary" type="submit" data-testid="slack-send">Send <span aria-hidden="true">↗</span></button></div></div>
        </form>
      </div>
    </div>
  </section>`;
}

function ticketList(tickets, empty) {
  return `<div class="list-items">${tickets.map(ticket =>
    `<a class="list-item" href="${href("jira", ticket.key)}" aria-current="${ticket.key === currentTicket && !creatingTicket}" data-testid="jira-ticket"><strong>${esc(ticket.key)}</strong><small>${esc(clamped(ticket.title, 62))}</small></a>`).join("") || `<p class="list-empty">${empty}</p>`}</div>`;
}

function jiraDetails(ticket) {
  const {owner, status, suggestion, origin} = ticket;
  const isResolved = status === "resolved";
  const dottieOwned = owner === "Dottie" && !isResolved;
  const canAsk = origin === "jira" && dottieOwned;
  const active = state.proposals.some(item => item.key === suggestion?.article?.key && item.active_revision === suggestion?.article?.revision);
  const alreadySent = ticket.replies.some(reply =>
    reply.text === suggestion?.text && String(reply.article?.revision ?? "") === String(suggestion?.article?.revision ?? ""));
  const assignment = ticket.routing;
  const handoffOwner = assignment?.owner || state.routing.owner || "Demo Service Desk";
  const assign = dottieOwned ? button(assignment ? `Assign to ${handoffOwner}` : "Assign for human review", "jira-assign", "primary", "jira-assign") : "";
  const ask = canAsk ? button(suggestion?.kind === "unavailable" ? "Retry" : suggestion ? "Get new suggestion" : "Get private suggestion", "jira-ask", suggestion ? "" : "primary", "jira-ask") : "";
  const send = origin === "jira" && !isResolved && suggestion?.kind === "article" && active && !alreadySent ? button("Send reply to employee", "jira-send", "primary", "jira-send-reply") : "";
  const privateBox = suggestion && origin !== "slack" ? `<div class="callout private" data-testid="jira-suggestion" data-answer-kind="${esc(suggestion.kind)}" data-model-status="${esc(suggestion.model_status)}" data-match-status="${esc(suggestion.match_status)}">
      <div class="suggestion-heading"><h4>Private analyst suggestion</h4>${button("Request diagnostics", "jira-diagnostics", "slim", "jira-diagnostics")}</div>
      <div class="pills suggestion-status">${pill(modelStatus(suggestion), suggestion.kind === "unavailable" ? "red" : "purple")}${suggestion.match_status && suggestion.match_status !== "not_attempted" ? pill(matchStatuses[suggestion.match_status] || suggestion.match_status, suggestion.article ? "green" : "amber") : ""}</div>
      ${copy(suggestion.text)}
      ${citation(suggestion.article)}
      ${suggestion.kind === "article" && !active ? '<p class="small spaced">This revision has changed. Get a new suggestion before sending.</p>' : ""}
      ${suggestion.kind === "unavailable" && suggestion.reason ? `<p class="small spaced">${esc(suggestion.reason)}</p>` : ""}
      <div class="actions">${send}${ask}</div>
    </div>` : origin === "slack" ? '<p class="small">Employee updates for this request stay in the original Slack thread.</p>' : `<div class="callout private"><h4>Private analyst suggestion</h4><p class="small">No suggestion on this request yet.</p>${ask ? `<div class="actions">${ask}</div>` : ""}</div>`;
  const sentBox = ticket.replies.length ? ticket.replies.map(reply => `<div class="callout sent" data-testid="jira-employee-reply">
      <h4>Reply sent to employee</h4>${copy(reply.text)}${citation(reply.article)}<p class="small spaced">${timestamp(reply.at, true)}</p>
    </div>`).join("") : `<p class="small" data-testid="jira-no-reply">No Jira reply sent to the employee.</p>`;
  const attempted = Array.isArray(ticket.attempted_steps) ? ticket.attempted_steps.join("\n") : ticket.attempted_steps;
  const details = `<dl class="evidence">
    <dt>Question</dt><dd class="copy">${esc(ticket.question)}</dd>
    ${ticket.latest_question && ticket.latest_question !== ticket.question ? `<dt>Latest Slack message</dt><dd class="copy" data-testid="jira-latest-question">${esc(ticket.latest_question)}</dd>` : ""}
    <dt>Requested by</dt><dd>${esc(ticket.requester)}</dd>
    <dt>Owner</dt><dd><span data-testid="jira-owner">${esc(owner)}</span>${!assignment && owner === state.routing.owner ? `<p class="small">${esc(state.routing.detail)}</p>` : ""}</dd>
    ${attempted ? `<dt>Attempted steps</dt><dd class="copy" data-testid="jira-attempted">${esc(attempted)}</dd>` : ""}
    ${ticket.reason ? `<dt>Handoff reason</dt><dd class="copy" data-testid="jira-handoff-reason">${esc(ticket.reason)}</dd>` : ""}
    ${ticket.reference_article ? `<dt>Referenced article</dt><dd>${citation(ticket.reference_article)}</dd>` : ""}
  </dl>`;
  const routing = assignment ? `<div class="callout" data-testid="jira-routing">
    <div class="suggestion-heading"><h4>Handoff routing</h4>${pill(routeStatuses[assignment.status] || assignment.status || "Routing recorded", assignment.status === "matched" ? "green" : "amber")}</div>
    <dl class="evidence">
      <dt>Queue</dt><dd data-testid="jira-route-owner">${esc(handoffOwner)}</dd>
      <dt>Matched rule</dt><dd class="copy" data-testid="jira-route-rule">${esc(routingRule(assignment.rule))}</dd>
      ${assignment.rule?.conditions ? `<dt>Conditions</dt><dd class="copy">${esc(assignment.rule.conditions)}</dd>` : ""}
      <dt>Routing reason</dt><dd class="copy" data-testid="jira-route-reason">${esc(assignment.detail)}</dd>
    </dl>
    ${assign ? `<div class="actions">${assign}</div>` : ""}
  </div>` : assign ? `<div class="actions">${assign}</div><p class="small">${esc(state.routing.detail)}</p>` : "";
  const earlierMessages = (ticket.slack_context ?? []).slice(1, -1);
  const context = earlierMessages.length ? `<details class="content"><summary>Earlier Slack messages</summary><ul class="clean-list spaced">${earlierMessages.map(text => `<li class="event">${copy(text)}</li>`).join("")}</ul></details>` : "";
  const history = `<div class="content"><h4 class="section-title">Assignment history</h4>
    ${ticket.history.length ? `<ol class="clean-list">${ticket.history.map(event => `<li class="event"><strong>${esc(event.from || "New request")} → ${esc(event.to)}</strong> <span class="small">·</span> ${timestamp(event.at, true)}<p class="small">${esc(event.reason)}</p></li>`).join("")}</ol>` : '<p class="small">No recorded assignment changes.</p>'}
  </div>`;
  const notes = ticket.private_notes.length ? `<div class="content"><h4 class="section-title">Private analyst notes</h4><ul class="clean-list">${ticket.private_notes.map(note => `<li class="event">${copy(note.text)}${timestamp(note.at, true)}</li>`).join("")}</ul></div>` : "";
  const documented = ticket.resolution ? `<div class="content"><h4 class="section-title">Resolution</h4>
    <div class="pills">${pill(categories[ticket.resolution.kind] || ticket.resolution.kind, "blue")}${ticket.flagged ? pill("Flagged for Dottie", "purple") : pill("Unflagged")}</div>
    <dl class="evidence">
      ${ticket.resolution.title ? `<dt>Article title</dt><dd data-testid="jira-resolved-title">${esc(ticket.resolution.title)}</dd>` : ""}
      ${ticket.resolution.application || ticket.resolution.topic ? `<dt>Applies to</dt><dd>${esc(ticket.resolution.application || (ticket.resolution.topic === "groundswell_access" ? "Groundswell" : ticket.resolution.topic))}</dd>` : ""}
      <dt>Instructions or fix</dt><dd class="copy">${esc(ticket.resolution.steps)}</dd>
      <dt>Employee confirmation</dt><dd class="copy">${esc(ticket.resolution.confirmation || "Not recorded")}</dd>
      <dt>Recorded by</dt><dd>${esc(ticket.resolution.by)} · ${timestamp(ticket.resolution.at, true)}</dd>
    </dl>
    ${!ticket.flagged ? `<div class="actions spaced">${button("Flag resolution for Dottie", "jira-flag", "", "jira-flag")}</div>` : ""}
  </div>` : "";
  const canResolve = !isResolved && !dottieOwned;
  const resolution = canResolve ? `<details class="content" data-testid="jira-resolution">
    <summary>Document resolution</summary>
    <form class="fields spaced" data-form="jira-resolve">
      <label>Instructions or fix<textarea name="steps" required maxlength="4000"></textarea></label>
      <label>Employee confirmation<textarea name="confirmation" maxlength="4000" placeholder="What did the employee confirm?"></textarea></label>
      <div class="field-group">
        <label>Resolution type<select name="kind">${Object.entries(categories).map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>
        <label>App or service<input name="topic" maxlength="120" data-testid="resolution-topic" placeholder="Use the app name, or leave blank for automatic detection"></label>
      </div>
      <label>Article title<input name="title" maxlength="180" data-testid="resolution-title" placeholder="Optional. Leave blank to use a title based on the resolution."></label>
      <div class="actions"><button class="button primary" type="submit" data-testid="jira-resolve">Resolve ticket</button></div>
    </form>
  </details>` : "";
  return `<div class="content">
    <div class="detail-head"><div><p>${esc(ticket.key)} · ${origin === "slack" ? "Slack handoff" : "Jira or email request"}</p><h3>${esc(ticket.title)}</h3></div>
      <div class="pills">${pill(isResolved ? "Resolved" : dottieOwned ? "Assigned to Dottie" : "Human queue", isResolved ? "green" : dottieOwned ? "blue" : "amber")}</div></div>
      ${details}
  </div>
  <div class="content replies">${privateBox}${routing}${sentBox}</div>
  ${context}${history}${notes}${documented}${resolution}`;
}

function renderJira() {
  const ordered = state.tickets;
  const current = state.tickets.find(ticket => ticket.key === currentTicket) ?? ordered[0];
  currentTicket = current?.key;
  const newForm = `<div class="content"><div class="detail-head"><div><h3>New Jira request</h3><p>Creates a local ticket assigned to Dottie.</p></div></div>
    <form class="fields" data-form="jira-create">
      <label>Employee question<textarea name="text" data-testid="jira-input" maxlength="4000" required placeholder="What does the employee need help with?"></textarea></label>
      <div class="actions"><button class="button primary" type="submit" data-testid="jira-create">Create ticket</button>${button("Cancel", "jira-cancel")}</div>
    </form></div>`;
  return `<section class="surface">
    ${workspaceHeader("jira", `Analyst view · ${esc(state.actors.analyst)}`, button("New Jira request", "jira-new", "primary", "jira-new"))}
    <div class="workspace-layout">
      <aside class="workspace-list">
        <h3>Assigned to Dottie</h3>${ticketList(ordered.filter(ticket => ticket.owner === "Dottie" && ticket.status === "open"), "No open tickets assigned to Dottie.")}
        <h3>Human queue</h3>${ticketList(ordered.filter(ticket => ticket.owner !== "Dottie" && ticket.status === "open"), "No open human tickets.")}
        <h3>Resolved</h3>${ticketList(ordered.filter(ticket => ticket.status === "resolved"), "No resolved tickets.")}
      </aside>
      <div class="workspace-detail">${creatingTicket ? newForm : current ? jiraDetails(current) : '<div class="content"><p class="small">Create a request to test Dottie in Jira.</p></div>'}</div>
    </div>
  </section>`;
}

function routingRule(rule) {
  if (!rule) return "No applicable rule";
  if (typeof rule === "string") return rule;
  return [...new Set([rule.heading, rule.service, rule.request_type, rule.row ? `Sheet row ${rule.row}` : ""].filter(Boolean))].join(" · ");
}

function runSummary(run) {
  if (!run) return "No review run yet.";
  const source = run.trigger === "scheduled" || run.trigger === "timer" ? "Scheduled review" : "Manual review";
  const created = run.created ?? 0;
  const duplicates = run.already_present ?? 0;
  return `${source} · ${created} new ${created === 1 ? "proposal" : "proposals"}, 0 duplicates created${duplicates ? ` · ${duplicates} already in review history` : ""}`;
}

function proposalLabel(item) {
  return item.status === "published" && item.draft ? "Published + draft" : proposalStatus[item.status] || item.status;
}

function proposalDetails(item, linkedRevision) {
  const revision = item.revisions.find(entry => String(entry.number) === linkedRevision);
  const active = item.revisions.find(entry => entry.number === item.active_revision);
  const decisions = item.review_history ?? [];
  const rejected = decisions.findLast(entry => entry.action === "Rejected draft");
  const visible = revision ?? item.draft ?? active ?? last(item.revisions) ?? rejected?.draft ?? item;
  const source = state.tickets.find(ticket => ticket.key === item.source_key);
  const application = item.application ?? source?.resolution?.application;
  const searchTerms = Array.isArray(item.search_terms) ? item.search_terms : [];
  const isEditing = editingProposal === item.id;
  const actions = isEditing ? "" : [
    !revision && item.status !== "retired" ? button(item.draft ? "Edit" : "Edit as draft", "proposal-edit", "", "proposal-edit") : "",
    item.draft || item.status === "draft" ? button("Reject", "proposal-reject", "danger", "proposal-reject") : "",
    (item.draft || item.status === "draft") && item.publishable !== false ? button("Approve and publish", "proposal-publish", "primary", "proposal-publish") : "",
    item.active_revision ? button("Retire article", "article-retire", "danger", "article-retire") : ""
  ].join("");
  const form = `<form class="fields" data-form="proposal-save">
    <label>Article title<input name="title" required maxlength="180" value="${esc(visible.title || item.title)}"></label>
    <label>Proposed instructions<textarea class="steps" name="steps" data-testid="proposal-steps" required maxlength="4000">
${esc(visible.steps)}</textarea></label>
    <label>Applicability<textarea name="applicability" required maxlength="1000">
${esc(visible.applicability || item.applicability)}</textarea></label>
    <div class="actions"><button class="button primary" type="submit" data-testid="proposal-save">Save draft</button>${button("Cancel", "proposal-cancel")}</div>
  </form>`;
  const routeNote = item.trigger === "flag" || item.trigger === "manual_flag" ? "Analyst flagged the resolution" : "Review found the resolution in the handoff history";
  const tagTone = item.status === "published" ? "green" : item.status === "draft" ? "amber" : item.status === "rejected" ? "red" : "";
  const statusNote = active && item.draft
    ? `Revision ${item.active_revision} stays active while the draft is reviewed.`
    : item.status === "retired" ? "Fresh requests no longer use this article."
      : item.status === "rejected" ? "This draft was rejected."
        : item.draft && item.publishable === false ? "Review only. Publishing requires confirmed reusable directions."
          : item.draft ? "Dottie can use these instructions after approval." : "";
  const revisionList = item.revisions.length ? `<ul class="clean-list">${[...item.revisions].reverse().map(entry =>
    `<li class="event"><strong><a href="${href("knowledge", item.key, entry.number)}">Revision ${esc(entry.number)}</a></strong> ${entry.number === item.active_revision ? pill("Active", "green") : entry.retired_at ? pill("Retired") : entry.superseded_at ? pill("Superseded") : ""}<p class="small">Approved by ${esc(entry.approved_by)} · ${timestamp(entry.approved_at, true)}${entry.retired_at ? ` · retired ${timestamp(entry.retired_at, true)}` : ""}</p></li>`).join("")}</ul>` : '<p class="small">No approved revisions.</p>';
  const decisionList = decisions.length ? `<div class="content"><h4 class="section-title">Review decisions</h4><ul class="clean-list">
    ${[...decisions].reverse().map(entry => `<li class="event"><strong>${esc(entry.action)}</strong><p class="small">${esc(entry.by)} · ${timestamp(entry.at, true)}</p>${entry.draft ? `<details><summary class="small">View draft at this decision</summary>${copy(entry.draft.steps)}</details>` : ""}</li>`).join("")}
  </ul></div>` : "";
  return `<div class="content" data-testid="proposal-details">
    <div class="detail-head"><div><p>${esc(item.key)} · Source <a href="${href("jira", item.source_key)}">${esc(item.source_key)}</a></p><h3>${esc(visible.title || item.title)}</h3></div>
      ${pill(proposalLabel(item), tagTone)}</div>
    ${statusNote ? `<p class="small spaced">${esc(statusNote)}</p>` : ""}
    <div class="proposal-columns spaced">
      <section class="evidence-card">
        <h4>${revision ? `Reviewed instructions · revision ${esc(revision.number)}` : item.draft ? "Proposed instructions" : item.status === "rejected" ? "Rejected instructions" : "Reviewed instructions"}</h4>
        ${isEditing ? form : `<div data-testid="proposal-preview">${copy(visible.steps)}</div>`}
        ${actions ? `<div class="actions spaced">${actions}</div>` : ""}
      </section>
      <section class="evidence-card">
        <h4>Evidence from <a href="${href("jira", item.source_key)}">${esc(item.source_key)}</a></h4>
        <div class="pills">${pill(categories[item.kind] || item.kind, item.kind === "reusable" ? "green" : "amber")}${item.trigger !== "flag" ? pill("Unflagged at discovery") : ""}</div>
        ${source ? `<p><strong>Source request</strong></p>${copy(source.question)}` : ""}
        <p><strong>Employee confirmation</strong></p>${copy(item.confirmation || "Confirmation not recorded.")}
        <p><strong>Applicability</strong></p>${copy(visible.applicability || item.applicability)}
        ${application ? `<p><strong>App or service</strong></p>${copy(application)}` : ""}
        ${searchTerms.length ? `<p><strong>Search terms</strong></p>${copy(searchTerms.join(", "))}` : ""}
        <p><strong>Reason for review</strong></p>${copy(item.reason || routeNote)}
        ${item.kind === "article_miss" && item.reference_article ? citation(item.reference_article) : ""}
      </section>
    </div>
  </div>
  <div class="content"><h4 class="section-title">Revision history</h4>${revisionList}</div>${decisionList}`;
}

function renderKnowledge() {
  const items = state.proposals;
  const schedule = state.schedule;
  const {revision} = route();
  const current = items.find(item => item.id === currentProposal || item.key === currentProposal) ?? items[0];
  currentProposal = current?.id;
  const count = items.filter(item => item.active_revision).length;
  const queued = items.filter(item => item.draft || item.status === "draft").length;
  const list = items.map(item => {
    const title = item.draft?.title || item.revisions.find(entry => entry.number === item.active_revision)?.title || last(item.revisions)?.title || item.title;
    return `<a href="${href("knowledge", item.id)}" class="list-item" aria-current="${item.id === currentProposal}" data-testid="proposal-link"><strong>${esc(title)}</strong><small>${esc(proposalLabel(item))} · ${esc(item.source_key)}</small></a>`;
  }).join("");
  return `<section class="surface">
    ${workspaceHeader("knowledge", `Reviewer view · ${esc(state.actors.reviewer)}`, button("Run review now", "review-run", "primary", "review-run"))}
    <div class="review-overview">
      <div class="pills">${pill(`${count} published`, count ? "green" : "")}${pill(`${queued} awaiting review`, queued ? "amber" : "")}</div>
      <p data-testid="review-last-run">${esc(runSummary(schedule.last_run))}${schedule.last_run?.at ? ` · ${timestamp(schedule.last_run.at)}` : ""}</p>
    </div>
    <details class="schedule-details"${scheduleOpen ? " open" : ""}>
      <summary>Review schedule · ${schedule.enabled ? `every ${esc(schedule.interval_seconds)} seconds` : "paused"}</summary>
      <div><form class="schedule-form" data-form="review-schedule">
        <label class="checkbox"><input type="checkbox" name="enabled" data-testid="schedule-enabled"${(pendingSchedule?.enabled ?? schedule.enabled) ? " checked" : ""}> Recurring review</label>
        <label class="field">Interval (seconds)<input type="number" name="interval_seconds" data-testid="schedule-interval" min="1" max="86400" required value="${esc(pendingSchedule?.interval_seconds ?? schedule.interval_seconds)}"></label>
        <button type="submit" class="button" data-testid="schedule-save">Save schedule</button>
        ${schedule.next_at && schedule.enabled ? `<span class="small">Next run ${timestamp(schedule.next_at)}</span>` : ""}
      </form></div>
    </details>
    <div class="workspace-layout">
      <aside class="workspace-list"><h3>Review and article history</h3><div class="list-items">${list || '<p class="list-empty">No proposals to review.</p>'}</div></aside>
      <div class="workspace-detail">${current ? proposalDetails(current, revision) : '<div class="content"><div class="empty-message"><h3>Find reusable fixes</h3><p>Run a review to find resolved tickets previously handed from Dottie to an analyst, including fixes nobody flagged.</p></div></div>'}</div>
    </div>
  </section>`;
}

function sourceLink(value, host, label, name) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== host || url.username || url.password) return esc(value || "Not configured");
    return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer"${test(name)}>${esc(label || value)}</a>`;
  } catch {
    return esc(value || "Not configured");
  }
}

function accessStatus(lastAccess) {
  if (!lastAccess) return "No access attempt recorded.";
  if (typeof lastAccess === "string") return timestamp(lastAccess, true);
  const {status, detail, at, operation} = lastAccess;
  return `<span>${esc([operation, status].filter(Boolean).join(" · "))}</span>${at ? ` <span class="small">·</span> ${timestamp(at, true)}` : ""}${detail ? `<p class="small spaced">${esc(detail)}</p>` : ""}`;
}

function renderSources() {
  const header = workspaceHeader("sources", "Local demo storage and routing access");
  if (!sources) return `<section class="surface">${header}<div class="content">
    <p class="small" data-testid="source-error">${esc(sourcesError || "Loading source status…")}</p>
    ${sourcesError ? `<div class="actions spaced">${button("Retry", "source-load", "", "source-retry")}</div>` : ""}
  </div></section>`;
  const guide = sources.guide || {};
  const signInUrl = guide.can_sign_in ? (guide.sign_in_path || "/api/sources/oauth/start") : "";
  const signIn = signInUrl.startsWith("/api/") && !signInUrl.startsWith("//")
    ? `<a class="button primary" href="${esc(signInUrl)}" data-testid="source-sign-in">Connect Google Sheets</a>` : "";
  const verified = guide.connected && guide.last_access?.status === "ok";
  const connection = verified ? "Guide access verified"
    : guide.connected ? "Signed in · check access"
      : guide.configured ? "Google sign-in needed" : "Guide Sheet unavailable";
  return `<section class="surface">
    ${header}
    <div class="source-grid">
      <section class="source-card">
        <div class="detail-head"><div><h3>Demo records</h3><p>Threads, tickets, and knowledge revisions</p></div>${pill("SQLite", "blue")}</div>
        <dl class="evidence"><dt>Database path</dt><dd class="source-value" data-testid="source-storage-path">${esc(sources.storage_path)}</dd></dl>
      </section>
      <section class="source-card">
        <div class="detail-head"><div><h3>Routing guide</h3><p>Assignment rules for local handoffs</p></div><span data-testid="source-connection">${pill(connection, verified ? "green" : "amber")}</span></div>
        <dl class="evidence">
          <dt>Guide Sheet</dt><dd class="source-value">${sourceLink(guide.sheet_url, "docs.google.com", "Open the private demo Sheet", "source-sheet-link")}</dd>
          ${guide.tab ? `<dt>Tab</dt><dd>${esc(guide.tab)}</dd>` : ""}
          ${guide.guide_source_url ? `<dt>Original guide</dt><dd>${sourceLink(guide.guide_source_url, "dotdash.atlassian.net", "Ticket Assignment Guide", "source-guide-link")}</dd>` : ""}
          ${guide.source_version ? `<dt>Guide version</dt><dd>${esc(guide.source_version)}</dd>` : ""}
          ${guide.snapshot_path ? `<dt>Local snapshot</dt><dd class="source-value" data-testid="source-snapshot-path">${esc(guide.snapshot_path)}</dd>` : ""}
          ${guide.downloaded_at ? `<dt>Snapshot saved</dt><dd>${timestamp(guide.downloaded_at, true)}</dd>` : ""}
          <dt>Last access</dt><dd data-testid="source-last-access">${accessStatus(guide.last_access)}</dd>
          ${guide.guide_error ? `<dt>Access detail</dt><dd class="copy" data-testid="source-error">${esc(guide.guide_error)}</dd>` : ""}
        </dl>
        <div class="actions spaced">
          ${guide.configured ? button("Check guide access", "source-check", "", "source-check") : ""}
          ${guide.connected ? button("Verify Sheet routing", "source-verify", "", "source-verify", 'aria-describedby="source-verify-description"') : ""}
          ${!verified ? signIn : ""}
        </div>
        ${guide.connected ? '<p class="small spaced" id="source-verify-description">Runs an isolated check with a temporary fictional row in the demo Sheet.</p>' : ""}
        ${!verified && guide.sign_in_help ? `<p class="small copy spaced" data-testid="source-sign-in-help">${esc(guide.sign_in_help)}</p>` : ""}
      </section>
    </div>
    <details class="source-import"${sourceImportOpen ? " open" : ""}>
      <summary>Paste or import routing rows</summary>
      <form class="fields spaced" data-form="source-import">
        <p class="small">${esc(guide.import_help || "Paste TSV, CSV, or HTML routing rows from the approved guide, or choose an exported file. Import appends new rows to the private demo Sheet and preserves existing rows.")}</p>
        <label>Local export file<input type="file" data-testid="source-import-file" accept=".tsv,.csv,.txt,.html,.htm,text/plain,text/csv,text/html"></label>
        <label>Routing rows<textarea name="text" class="steps" data-testid="source-import-text" required placeholder="Paste the routing rows here">
${esc(sourceImportText)}</textarea></label>
        <div class="actions"><button class="button primary" type="submit" data-testid="source-import">Import routing rows</button></div>
      </form>
    </details>
  </section>`;
}

async function loadSources() {
  if (loadingSources) return;
  loadingSources = true;
  try {
    sources = await api("sources");
    sourcesError = undefined;
  } catch (error) {
    sourcesError = error.message;
  } finally {
    loadingSources = false;
    if (route().view === "sources") render();
  }
}

function render() {
  if (!state) return;
  const {view} = route();
  const selected = document.activeElement;
  const testId = workspace.contains(selected) ? selected?.dataset?.testid : "";
  document.querySelector("#breadcrumb-current").textContent = names[view];
  for (const link of document.querySelectorAll(".nav a, .utility-link")) {
    if (link.getAttribute("href") === `#${view}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  workspace.innerHTML = {slack: renderSlack, jira: renderJira, knowledge: renderKnowledge, sources: renderSources}[view]();
  const scheduleDetails = workspace.querySelector(".schedule-details");
  scheduleDetails?.addEventListener("toggle", () => {
    if (scheduleDetails.isConnected) scheduleOpen = scheduleDetails.open;
  });
  scheduleDetails?.addEventListener("input", event => {
    const fields = event.target.form.elements;
    pendingSchedule = {enabled: fields.enabled.checked, interval_seconds: fields.interval_seconds.value};
  });
  const sourceDetails = workspace.querySelector(".source-import");
  sourceDetails?.addEventListener("toggle", () => {
    if (sourceDetails.isConnected) sourceImportOpen = sourceDetails.open;
  });
  sourceDetails?.addEventListener("input", event => {
    if (event.target.name === "text") sourceImportText = event.target.value;
  });
  const messages = workspace.querySelector(".messages");
  if (messages) messages.scrollTop = messages.scrollHeight;
  if (testId) {
    const matches = workspace.querySelectorAll(`[data-testid="${CSS.escape(testId)}"]`);
    if (matches.length === 1 && matches[0].matches("input, textarea, button, a")) matches[0].focus({preventScroll: true});
  }
  renderModelStatus();
}

function renderRoute() {
  const {view, id} = route();
  if (view === "slack" && id) currentThread = id;
  if (view === "jira") {
    if (id) currentTicket = id;
    creatingTicket = false;
  }
  if (view === "knowledge") {
    if (id) currentProposal = id;
    editingProposal = undefined;
  }
  setNotice();
  render();
  if (view === "sources") void loadSources();
}

function navigate(view, id, {replace = false} = {}) {
  const hash = href(view, id);
  if (location.hash !== hash || replace) history[replace ? "replaceState" : "pushState"](null, "", hash);
  if (view === "slack") currentThread = id;
  if (view === "jira") currentTicket = id;
  if (view === "knowledge") currentProposal = id;
}

function showDialog(type, diagnostic = undefined) {
  modalType = type;
  selectedDiagnostic = diagnostic;
  if (type === "model") {
    renderModelDialog();
    modal.showModal();
    void checkModel();
  } else {
    modal.innerHTML = `<h2 id="modal-title">Reset demo data?</h2>
      <p>The demo saves a copy of the current database before restoring the fictional starting ticket and schedule.</p>
      <div class="actions">${button("Cancel", "modal-close", "", "", "autofocus")}${button("Reset demo data", "reset-confirm", "danger", "reset-confirm")}</div>`;
    modal.showModal();
  }
}

async function perform(operation, {pending = "Updating local demo…", success = "", focus = ""} = {}) {
  if (busy) return;
  busy = true;
  refreshSequence++;
  workspace.setAttribute("aria-busy", "true");
  setNotice(pending);
  try {
    const result = await operation();
    setNotice(typeof success === "function" ? success(result) : success);
    render();
    if (focus) workspace.querySelector(focus)?.focus();
    return result;
  } catch (error) {
    if (error.sources) {
      sources = error.sources;
      render();
    }
    setNotice(error.message, true);
  } finally {
    workspace.removeAttribute("aria-busy");
    busy = false;
    notice.classList.remove("busy");
  }
}

function rememberAnswer(answer) {
  if (!answer) return;
  recentAnswer = answer;
  void checkModel();
}

function handleAction(action, element) {
  if (action === "model-open") return showDialog("model");
  if (action === "jira-diagnostics") {
    const ticket = state.tickets.find(item => item.key === currentTicket);
    return showDialog("model", {key: ticket?.key, answer: ticket?.suggestion, attempts: ticket?.model_requests});
  }
  if (action === "model-check") return void checkModel();
  if (action === "reset-open") return showDialog("reset");
  if (action === "modal-close") return modal.close();
  if (busy || !state) return;
  switch (action) {
    case "slack-new":
      return perform(async () => {
        const result = accept(await api("slack/thread", {}));
        navigate("slack", result.thread.id);
      }, {focus: '[data-testid="slack-input"]'});
    case "source-load":
      return void loadSources();
    case "source-check":
      return perform(async () => {
        const result = await api("sources/check", {});
        sources = result.sources;
        return result;
      }, {pending: "Checking read access to the routing guide…"});
    case "source-verify":
      return perform(async () => {
        const result = await api("sources/verify", {});
        sources = result.sources;
        return result;
      }, {
        pending: "Checking Sheet routing with a temporary fictional row…",
        success: response => response.result.passed
          ? "Routing check passed. A fresh lookup used the edited owner. The temporary row was cleared."
          : "The Sheet routing check did not pass."
      });
    case "slack-handoff":
      return perform(async () => accept(await api("slack/handoff", {thread_id: currentThread})), {
        success: result => `IT help requested in ${result.ticket.key}.`
      });
    case "slack-retry":
      return perform(async () => {
        const result = accept(await api("slack/retry", {thread_id: currentThread, message_id: element.dataset.id}));
        rememberAnswer(last(result.thread.messages.filter(message => message.answer))?.answer);
      }, {pending: "Retrying this Slack message…"});
    case "jira-new":
      creatingTicket = true;
      render();
      workspace.querySelector('[data-testid="jira-input"]').focus();
      break;
    case "jira-cancel":
      creatingTicket = false;
      render();
      workspace.querySelector('[data-testid="jira-new"]').focus();
      break;
    case "jira-ask":
      return perform(async () => {
        const result = accept(await api("jira/ask", {key: currentTicket}));
        rememberAnswer(result.ticket.suggestion);
      }, {pending: "Dottie is reading the Jira request…"});
    case "jira-assign":
      return perform(async () => accept(await api("jira/assign", {key: currentTicket})), {
        success: result => `${result.ticket.key} is now assigned to ${result.ticket.owner}.`
      });
    case "jira-send":
      return perform(async () => accept(await api("jira/send", {key: currentTicket})), {
        success: "Reply sent to the employee in the local demo."
      });
    case "jira-flag":
      return perform(async () => accept(await api("jira/flag", {key: currentTicket})), {
        success: "Resolution flagged for Dottie. Open Knowledge review to see the proposal."
      });
    case "review-run":
      return perform(async () => {
        const result = accept(await api("review/run", {}));
        return result;
      }, {success: result => runSummary(result.run)});
    case "proposal-edit":
      editingProposal = currentProposal;
      render();
      workspace.querySelector('[data-testid="proposal-steps"]').focus();
      break;
    case "proposal-cancel":
      editingProposal = undefined;
      render();
      workspace.querySelector('[data-testid="proposal-edit"]')?.focus();
      break;
    case "proposal-reject":
      return perform(async () => accept(await api("review/reject", {id: currentProposal})), {success: "Draft rejected."});
    case "proposal-publish":
      return perform(async () => accept(await api("review/approve", {id: currentProposal})), {
        success: result => `${result.proposal.key} revision ${result.proposal.active_revision} is published for Slack and Jira.`
      });
    case "article-retire":
      return perform(async () => accept(await api("review/retire", {id: currentProposal})), {
        success: "Article retired. New requests in both channels will skip it."
      });
    case "reset-confirm":
      modal.close();
      return perform(async () => {
        accept(await api("reset", {}));
        currentTicket = currentProposal = editingProposal = recentAnswer = pendingSchedule = undefined;
        creatingTicket = scheduleOpen = false;
        navigate("slack", undefined, {replace: true});
      }, {success: "Demo data reset."});
  }
}

function eventId(form, text) {
  if (form.dataset.eventText !== text) {
    form.dataset.eventId = crypto.randomUUID();
    form.dataset.eventText = text;
  }
  return form.dataset.eventId;
}

function handleForm(form) {
  if (busy || !state) return;
  const values = Object.fromEntries(new FormData(form));
  switch (form.dataset.form) {
    case "source-import":
      return perform(async () => {
        const result = await api("sources/import", {text: values.text});
        sources = result.sources;
        sourceImportText = "";
        return result;
      }, {pending: "Importing routing rows…", success: response =>
        `Imported ${response.result.added} new rows. ${response.result.skipped} already existed.`});
    case "slack-send":
      return perform(async () => {
        if (!currentThread) {
          const result = accept(await api("slack/thread", {}));
          navigate("slack", result.thread.id);
        }
        const result = accept(await api("slack/send", {...values, thread_id: currentThread, event_id: eventId(form, values.text)}));
        rememberAnswer(last(result.thread.messages.filter(message => message.answer))?.answer);
      }, {pending: "Dottie is reading the Slack message…", focus: '[data-testid="slack-input"]'});
    case "jira-create":
      return perform(async () => {
        const result = accept(await api("jira/create", {...values, event_id: eventId(form, values.text)}));
        creatingTicket = false;
        currentTicket = result.ticket.key;
        if (route().view === "jira") navigate("jira", result.ticket.key);
        rememberAnswer(result.ticket.suggestion);
      }, {pending: "Creating the local ticket and asking Dottie for a private suggestion…"});
    case "jira-resolve":
      return perform(async () => accept(await api("jira/resolve", {...values, key: currentTicket})), {
        success: "Resolution recorded on the local ticket."
      });
    case "review-schedule":
      return perform(async () => {
        const result = accept(await api("review/schedule", {enabled: values.enabled === "on", interval_seconds: Number(values.interval_seconds)}));
        pendingSchedule = undefined;
        return result;
      }, {
        success: "Review schedule saved."
      });
    case "proposal-save":
      return perform(async () => {
        const result = accept(await api("review/edit", {...values, id: currentProposal}));
        editingProposal = undefined;
        navigate("knowledge", result.proposal.id, {replace: true});
        return result;
      }, {success: "Draft saved. Approval is required to use the edit in Dottie."});
  }
}

function formHasFocus() {
  return workspace.contains(document.activeElement) && document.activeElement.matches("input, textarea, select");
}

async function refreshReview() {
  if (!state || busy || route().view !== "knowledge") return;
  const generation = ++refreshSequence;
  try {
    const update = await api("state");
    if (generation !== refreshSequence) return;
    if (JSON.stringify(update) !== JSON.stringify(state)) {
      state = update;
      refreshNeeded = true;
    }
    if (refreshNeeded && !editingProposal && !formHasFocus()) {
      refreshNeeded = false;
      render();
    }
  } catch {
    // A retry on the next poll lets the current review stay readable if the local server pauses.
  }
}

document.addEventListener("click", event => {
  if (event.target.closest(".skip")) {
    event.preventDefault();
    workspace.focus();
    workspace.scrollIntoView({block: "start"});
    return;
  }
  const target = event.target.closest("[data-action]");
  if (modal.open && event.target.closest("dialog a")) modal.close();
  if (target) void handleAction(target.dataset.action, target);
});
document.addEventListener("submit", event => {
  if (!event.target.dataset.form) return;
  event.preventDefault();
  void handleForm(event.target);
});
document.addEventListener("change", async event => {
  if (!event.target.matches('[data-testid="source-import-file"]')) return;
  const file = event.target.files[0];
  if (file) {
    try {
      sourceImportText = await file.text();
      event.target.form.elements.text.value = sourceImportText;
    } catch (error) {
      setNotice(error.message, true);
    }
  }
});
window.addEventListener("hashchange", renderRoute);

try {
  state = await api("state");
  renderRoute();
} catch (error) {
  workspace.innerHTML = '<div class="surface loading">The local demo state could not be loaded. Refresh to try again.</div>';
  setNotice(error.message, true);
}
void checkModel();
setInterval(refreshReview, 1500);
