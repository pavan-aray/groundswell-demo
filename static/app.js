const workspace = document.querySelector("#workspace");
const notice = document.querySelector("#notice");
const modal = document.querySelector("#modal");
const workspaceStorageKey = "groundswell-walkthrough";
const names = {slack: "Slack", jira: "Jira", knowledge: "Knowledge review", sources: "Data sources"};
const categories = {
  reusable: "Reusable directions",
  support_policy: "Support policy",
  routing_only: "Routing only",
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
  contact_only: "Support contact found",
  missing: "No guide match",
  ambiguous: "Multiple possible rules",
  unavailable: "Guide unavailable",
  simulated: "Simulated routing"
};
const proposalStatus = {draft: "In review", published: "Published", rejected: "Rejected", retired: "Retired"};
const reviewStatuses = {
  awaiting_review: "Awaiting review",
  needs_evidence: "Needs evidence",
  returned_to_analyst: "Returned to analyst",
  approved: "Published",
  rejected: "Rejected",
  retired: "Retired"
};
let state;
let workspaceId = sessionStorage.getItem(workspaceStorageKey) || "";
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
let requestingEvidence;
let creatingTicket = false;
let jiraComposer;
let scheduleOpen = false;
let pendingSchedule;
let busy = false;
let refreshNeeded = false;
let refreshingJira = false;
let refreshSequence = 0;
let statusSequence = 0;
let modalType;
let selectedDiagnostic;
let overrideDecision;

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
  if (workspaceId) options.headers = {...options.headers, "X-Groundswell-Workspace": workspaceId};
  const response = await fetch(`/api/${path}`, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error || `Local request failed (${response.status}).`);
    error.status = response.status;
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
  if (view === "jira") return selectedJiraTicket()?.suggestion;
}

function renderModelStatus() {
  const dot = document.querySelector("#model-dot");
  const label = document.querySelector("#model-label");
  const answer = displayedAnswer();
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

function requestHandling(answer) {
  if (isClockAnswer(answer)) return answer.recognition === "qwen"
    ? "Local Qwen recognized the request · device clock supplied the time"
    : "Local device clock · direct response";
  if (answer.recognition === "direct" || answer.model_status === "not_needed") return "Direct application response";
  if (answer.model_status === "legacy_unverified") return "Request handling unavailable for this record";
  return "Local Qwen";
}

function isClockAnswer(answer) {
  return ["current_time", "clock"].includes(answer?.intent);
}

function modelDialogContent() {
  const currentView = route().view;
  const answer = selectedDiagnostic?.answer ?? displayedAnswer() ??
    (["jira", "slack"].includes(currentView) ? undefined : recentAnswer);
  const attempts = selectedDiagnostic?.attempts ?? [];
  return `<h2 id="modal-title">${selectedDiagnostic ? `Request diagnostics · ${esc(selectedDiagnostic.key)}` : "Model diagnostics"}</h2>
    <p class="small">${model ? esc(model.detail) : "Checking the local Ollama connection…"}</p>
    <dl class="evidence">
      <dt>Ollama</dt><dd>${model ? pill(model.available ? "Available" : "Unavailable", model.available ? "green" : "red") : "Checking"}</dd>
      <dt>Configured model</dt><dd>${esc(model?.model || "qwen3:1.7b")}</dd>
      ${answer ? `<dt>Request status</dt><dd data-testid="diagnostic-request-status">${esc(modelStatus(answer))}${modelText(answer) ? ` · ${modelText(answer)}` : ""}</dd>
      <dt>Request handling</dt><dd data-testid="diagnostic-handling">${esc(requestHandling(answer))}</dd>
      ${answer.recognition ? `<dt>Recognition</dt><dd>${esc(answer.recognition === "direct" ? "Direct" : "Local Qwen")}</dd>` : ""}
      ${answer.match_status ? `<dt>Knowledge lookup</dt><dd data-testid="diagnostic-match-status">${esc(matchStatuses[answer.match_status] || answer.match_status)}</dd>` : ""}
      ${answer.consulted_at ? `<dt>Consulted</dt><dd>${answer.consulted_by ? `${esc(answer.consulted_by)} · ` : ""}${timestamp(answer.consulted_at, true)}</dd>` : ""}
      ${answer.request_id ? `<dt>Request ID</dt><dd class="source-value">${esc(answer.request_id)}</dd>` : ""}
      ${answer.application ? `<dt>App or service</dt><dd>${esc(answer.application)}</dd>` : ""}
      ${answer.intent ? `<dt>Intent</dt><dd>${esc(answer.intent)}</dd>` : ""}
      ${answer.topic ? `<dt>Topic</dt><dd>${esc(answer.topic)}</dd>` : ""}
      <dt>Approved revision</dt><dd>${answer.article ? citation(answer.article) : "None for this request"}</dd>
      ${answer.knowledge_source ? `<dt>Answer source</dt><dd data-testid="diagnostic-knowledge-source">${esc(knowledgeSourceLabel(answer.knowledge_source))}
        ${answer.knowledge_source.detail ? `<p class="small">${esc(answer.knowledge_source.detail)}</p>` : ""}</dd>` : ""}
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
  const threadTicket = state.tickets.find(ticket => ticket.key === thread?.ticket_key);
  const latestHelp = messages.findLast(item => canOfferHelp(item.answer));
  const threadList = threads.map(item =>
    `<a class="list-item" href="${href("slack", item.id)}" aria-current="${item.id === currentThread}" data-testid="slack-thread"><strong>${esc(clamped(item.title || "New IT help thread", 62))}</strong><small>${item.ticket_key ? `Ticket ${esc(item.ticket_key)}` : "#it-help"}</small></a>`).join("");
  const messageList = messages.map(item => {
    const dottie = item.author === "dottie";
    const author = dottie ? "Dottie" : strings.employee;
    const answer = item.answer;
    const linkedTicket = item.in_reply_to && state.tickets.find(ticket => ticket.origin === "slack" &&
      (ticket.slack_event_id === item.in_reply_to || ticket.slack_event_ids?.includes(item.in_reply_to)));
    const ticket = linkedTicket || (item.id === latestHelp?.id && !threadTicket?.slack_event_id ? threadTicket : undefined);
    const helpAction = canOfferHelp(answer) && item.in_reply_to && !ticket
      ? button(threadTicket?.status === "open" ? "Update IT help ticket" : "Get IT help", "slack-handoff", "primary", "slack-handoff", `data-id="${esc(item.in_reply_to)}"`) : "";
    const retry = answer?.kind === "unavailable"
      ? button("Retry", "slack-retry", "", "slack-retry", `data-id="${esc(item.id)}"`) : "";
    const clock = isClockAnswer(answer);
    const diagnostics = clock ? button("Request diagnostics", "slack-diagnostics", "slim", "slack-diagnostics", `data-id="${esc(item.id)}"`) : "";
    return `<article class="message" data-testid="${dottie ? "slack-reply" : "slack-message"}" data-message-id="${esc(item.id)}"${answer ? ` data-answer-kind="${esc(answer.kind)}" data-answer-intent="${esc(answer.intent)}" data-recognition="${esc(answer.recognition)}" data-in-reply-to="${esc(item.in_reply_to)}"` : ""}>
      <span class="avatar ${dottie ? "dottie" : ""}" aria-hidden="true">${esc(dottie ? "D" : initials(author))}</span>
      <div>
        <div class="byline"><strong>${esc(author)}</strong>${dottie ? pill("Employee-visible", "green") : ""}${clock ? pill("Local device clock", "blue") : ""}${timestamp(item.at)}</div>
        ${copy(item.text)}${citation(answer?.article)}
        ${routingMetadata(answer?.routing, "slack")}
        ${supportContact(answer?.routing, true, answer?.request_type)}
        ${ticket ? `<div class="callout ticket-handoff" data-testid="slack-ticket"><strong>IT help requested</strong><p class="small">Local ticket <a href="${href("jira", ticket.key)}">${esc(ticket.key)}</a> · ${esc(ticket.owner)}</p></div>` : ""}
        ${helpAction || retry || diagnostics ? `<div class="actions spaced">${helpAction}${retry}${diagnostics}</div>` : ""}
        ${answer?.kind === "unavailable" && answer.reason ? `<p class="small spaced">${esc(answer.reason)}</p>` : ""}
      </div>
    </article>`;
  }).join("");
  return `<section class="surface">
    ${workspaceHeader("slack", "Employee view · #it-help", button("New thread", "slack-new", "", "slack-new"))}
    <div class="workspace-layout">
      <aside class="workspace-list"><h3>IT help threads</h3><div class="list-items">${threadList || '<p class="list-empty">Your threads will appear here.</p>'}</div></aside>
      <div class="workspace-detail">
        <div class="thread-head"><h3>${esc(thread?.title || "#it-help")}</h3><span>${esc(strings.employee)} · employee</span></div>
        <div class="messages" aria-label="Thread messages">
          ${messageList || '<div class="empty-message"><h3>Ask Dottie for IT help</h3><p>Try “Where’s Groundswell?” or ask about another app. Your reply will appear in this thread.</p></div>'}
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

function canOfferHelp(answer) {
  return answer && (answer.handoff_available === true || ["handoff", "clarify", "unavailable"].includes(answer.kind));
}

function supportContact(routing, compact = false, requestType = "") {
  const contact = routing?.contact;
  if (!contact) return "";
  const access = /\b(access|provisioning)\b/i.test(requestType || routing.rule?.request_type || "");
  const showAddress = contact.address && !(compact && access && /support/i.test(contact.purpose || ""));
  const missingOwner = access && contact.provisioning_owner_missing;
  if (!showAddress && !missingOwner) return "";
  return `<div class="callout support-contact spaced" data-testid="${compact ? "slack-support-contact" : "jira-support-contact"}">
    <h4>${showAddress ? "Support contact" : "Access routing"}</h4>
    ${showAddress ? `<p class="source-value"><strong>${esc(contact.address)}</strong></p>` : ""}
    ${showAddress && contact.purpose ? copy(contact.purpose) : ""}
    ${missingOwner ? '<p class="small spaced">The guide has no provisioning owner for this request.</p>' : ""}
  </div>`;
}

function routingMetadata(routing, area) {
  const source = routing?.source_label || (routing?.source === "live_sheet" ? "Google Sheet" : "");
  if (!source) return "";
  const row = routing.rule?.row;
  return `<div class="routing-meta small" data-testid="${area}-route-source">
    <strong>Routing source</strong> <span>${esc(source)}${row ? ` · ${routing.source === "live_sheet" ? "Sheet" : "Guide"} row ${esc(row)}` : ""}</span>
  </div>`;
}

function ticketList(tickets, empty) {
  return `<div class="list-items">${tickets.map(ticket =>
    `<a class="list-item" href="${href("jira", ticket.key)}" aria-current="${!archiveRoute() && ticket.key === currentTicket && !creatingTicket}" data-testid="jira-ticket"><strong>${esc(ticket.key)}</strong><small>${esc(clamped(ticket.title, 62))}</small></a>`).join("") || `<p class="list-empty">${empty}</p>`}</div>`;
}

const evidenceFieldNames = {
  scope: "topic", applicability: "applicability", procedure: "steps", confirmation: "confirmation",
  policy_basis: "policy_basis", kind: "kind"
};
const sourceEvidenceGaps = item => (item.evidence_gaps ?? []).filter(gap => Object.hasOwn(evidenceFieldNames, gap.code));

function resolutionFields(resolution = {}, {evidence = false, confirmations = [], gaps = []} = {}) {
  const policy = resolution.kind === "support_policy";
  const topic = resolution.application || (resolution.topic === "groundswell_access" ? "Groundswell" : resolution.topic !== "unknown" ? resolution.topic : "") || "";
  const selected = confirmations.find(entry => entry.id === resolution.confirmation_message_id && entry.text === resolution.confirmation);
  const fieldsWithGaps = new Map(gaps.map(gap => [evidenceFieldNames[gap.code], gap]));
  const prefix = evidence ? "jira-evidence" : "resolution";
  const id = name => `${prefix}-${name}`;
  const attributes = name => `id="${id(name)}"${test(id(name))}${fieldsWithGaps.has(name) ? ` aria-describedby="${id(name)}-gap"` : ""}`;
  const field = (name, label, control) => {
    const gap = fieldsWithGaps.get(name);
    return `<div class="resolution-field${gap ? " evidence-field-needed" : ""}"${gap ? ` data-gap-code="${esc(gap.code)}"` : ""}>
      <div class="resolution-field-heading"><label for="${id(name)}">${label}</label>${gap ? pill("Evidence needed", "amber") : ""}</div>
      ${control}
      ${gap ? `<p class="small evidence-field-detail" id="${id(name)}-gap">${esc(gap.detail || gap.label)}</p>` : ""}
    </div>`;
  };
  const textarea = (name, value, limit, placeholder, {required = false, disabled = false} = {}) =>
    `<textarea name="${name}" maxlength="${limit}" ${attributes(name)}${required ? " required" : ""}${disabled ? " disabled" : ""} placeholder="${placeholder}">
${esc(value)}</textarea>`;
  const confirmationPicker = confirmations.length ? `<div class="resolution-field">
    <label for="${id("confirmation-record")}">Use recorded employee confirmation</label>
    <select id="${id("confirmation-record")}" name="confirmation_message_id" data-confirmation-select${test(evidence ? "jira-evidence-confirmation-record" : "jira-resolution-confirmation-record")}${policy ? " disabled" : ""}>
      <option value="">Enter confirmation below</option>
      ${confirmations.map(entry => `<option value="${esc(entry.id)}" data-confirmation-text="${esc(entry.text)}"${selected?.id === entry.id ? " selected" : ""}>${esc(clamped(entry.text, 110))}</option>`).join("")}
    </select>
  </div>` : "";
  const conditional = (mode, shown, content) =>
    `<div class="fields" data-resolution-mode="${mode}"${shown ? "" : " hidden"}>${content}</div>`;
  const fields = {
    topic: field("topic", "App or service", `<input name="topic" maxlength="120" ${attributes("topic")} value="${esc(topic)}" placeholder="For example, Claude">`),
    kind: field("kind", "Resolution type", `<select name="kind" data-resolution-kind ${attributes("kind")}>${Object.entries(categories).map(([value, label]) => `<option value="${value}"${resolution.kind === value ? " selected" : ""}>${label}</option>`).join("")}</select>`),
    applicability: field("applicability", "Request applicability", textarea("applicability", resolution.applicability, 1000, "Who does this apply to, and for what request?")),
    steps: field("steps", `<span data-resolution-steps-label>${resolutionStepsLabel(policy)}</span>`,
      textarea("steps", resolution.steps, 4000, resolutionStepsPlaceholder(policy), {required: true})),
    confirmation: conditional("confirmation", !policy, confirmationPicker + field("confirmation", "Employee confirmation",
      textarea("confirmation", resolution.confirmation, 4000, "What did the employee confirm?", {disabled: policy}))),
    policy_basis: conditional("policy", policy, field("policy_basis", "Policy source or verification",
      textarea("policy_basis", resolution.policy_basis, 1000, "Which policy, owner, or documented decision verifies this?", {disabled: !policy}))),
    title: field("title", "Article title", `<input name="title" maxlength="180" ${attributes("title")} value="${esc(resolution.title)}" placeholder="Optional. Leave blank to use a title based on the resolution.">`)
  };
  if (!evidence) return `<div class="field-group">${fields.topic}${fields.kind}</div>${fields.applicability}${fields.steps}${fields.confirmation}${fields.policy_basis}${fields.title}`;
  const order = new Set([...fieldsWithGaps.keys(), ...Object.keys(fields)]);
  return [...order].map(name => fields[name]).join("");
}

const resolutionStepsLabel = policy => policy ? "Employee-facing policy" : "Verified steps or fix";
const resolutionStepsPlaceholder = policy => policy
  ? "Write the support policy as Dottie should tell the employee" : "Describe what the employee did and what worked";

function updateResolutionMode(select) {
  const policy = select.value === "support_policy";
  const form = select.form;
  for (const group of form.querySelectorAll("[data-resolution-mode]")) {
    const shown = group.dataset.resolutionMode === (policy ? "policy" : "confirmation");
    group.hidden = !shown;
    for (const control of group.querySelectorAll("textarea, select")) control.disabled = !shown;
  }
  form.querySelector("[data-resolution-steps-label]").textContent = resolutionStepsLabel(policy);
  form.elements.namedItem("steps").placeholder = resolutionStepsPlaceholder(policy);
}

const evidenceHref = key => href("jira", key, "evidence");
const employeeConfirmations = ticket => (ticket.employee_messages ?? []).filter(entry => entry.kind === "confirmation");
const archiveRoute = () => route().view === "jira" && route().revision?.startsWith("archived-");
const archiveSection = resolutionId => `archived-${encodeURIComponent(resolutionId)}`;

function selectedJiraTicket() {
  if (archiveRoute()) {
    const {id, revision} = route();
    return state?.archived_tickets?.find(item => item.key === id && item.resolution && archiveSection(item.resolution.id) === revision);
  }
  return state?.tickets.find(item => item.key === currentTicket);
}

function proposalSource(item) {
  const records = item.archived_source ? state.archived_tickets : state.tickets;
  return records?.find(ticket => ticket.key === item.source_key && ticket.resolution?.id === item.resolution_id);
}

function proposalSourceHref(item) {
  return href("jira", item.source_key, item.archived_source ? archiveSection(item.resolution_id) : undefined);
}

function analystEvidenceQueue(tickets) {
  const requested = tickets.filter(ticket => ticket.linked_proposal &&
    (awaitsAnalyst(ticket.linked_proposal) || (ticket.linked_proposal.review_status === "awaiting_review" && sourceEvidenceGaps(ticket.linked_proposal).length)));
  const entries = requested.map(ticket => {
    const item = ticket.linked_proposal;
    const gaps = item.evidence_gaps?.map(gap => gap.label).filter(Boolean).join(", ");
    return `<a class="list-item" href="${evidenceHref(ticket.key)}" data-testid="jira-evidence-ticket" aria-current="${ticket.key === currentTicket && route().revision === "evidence" && !creatingTicket}">
      <strong>${esc(ticket.key)} · ${esc(clamped(ticket.title, 62))}</strong>
      <small>${esc(item.key)} · ${esc(proposalLabel(item))}</small>
      ${gaps ? `<small>${esc(gaps)}</small>` : ""}
    </a>`;
  }).join("");
  return `<h3>Evidence requests</h3><div class="list-items" data-testid="jira-evidence-queue">
    ${entries || '<p class="list-empty">No resolutions waiting for evidence.</p>'}
  </div>`;
}

function analystEvidence(ticket) {
  const link = ticket.linked_proposal;
  if (!link) return "";
  const item = state.proposals.find(proposal => proposal.id === link.id) ?? link;
  const waiting = awaitsAnalyst(item);
  const gaps = sourceEvidenceGaps(item);
  const blocked = item.review_status === "awaiting_review" && gaps.length > 0;
  const editable = waiting || (route().revision === "evidence" && blocked);
  const lastRequest = link.evidence_request ?? (waiting ? item.review_history?.findLast(entry =>
    ["request_evidence", "return_to_analyst"].includes(entry.action) ||
    /evidence requested|requested evidence|returned to analyst/i.test(entry.action || "")) : undefined);
  return `<div class="content analyst-evidence" id="ticket-evidence" data-testid="jira-evidence">
    <div class="detail-head"><div><h4 class="section-title">${editable ? "Add missing evidence" : "Knowledge review"}</h4>
      <p>Proposal <a href="${href("knowledge", link.id)}">${esc(link.key)}</a> · Reviewer ${esc(link.reviewer || state.actors.reviewer)}${editable ? ` · Analyst ${esc(state.actors.analyst)}` : ""}</p></div>
      <div class="actions">${pill(proposalLabel(item), waiting || blocked ? "amber" : "blue")}
        ${editable ? button("Edit evidence", "jira-evidence-focus", "", "jira-edit-evidence") : blocked ? `<a class="button primary" href="${evidenceHref(ticket.key)}" data-testid="jira-edit-evidence">Edit evidence</a>` : ""}
      </div></div>
    ${item.draft ? '<p class="small spaced">This draft’s wording becomes available to Dottie after publication.</p>' : ""}
    ${lastRequest?.detail ? `<div class="callout warning"><h4>Reviewer note</h4>${copy(lastRequest.detail)}
      <p class="small spaced">${esc(lastRequest.by || lastRequest.actor)} · ${timestamp(lastRequest.at, true)}</p></div>` : ""}
    ${editable ? `<form class="fields evidence-editor" data-form="jira-resubmit" data-proposal="${esc(link.id)}" data-testid="jira-evidence-form">
      <p class="evidence-editor-intro">Edit the saved values below. Fields marked <strong>Evidence needed</strong> are listed first.</p>
      <div class="fields evidence-editor-fields" data-testid="jira-evidence-gaps">
        ${resolutionFields(ticket.resolution ?? {}, {evidence: true, confirmations: employeeConfirmations(ticket), gaps})}
      </div>
      <div class="actions"><button class="button primary" type="submit" data-testid="jira-evidence-submit">Save and resubmit</button></div>
    </form>` : blocked ? gapList(gaps, "jira-evidence-gaps") : ""}
  </div>`;
}

function employeeDraft(ticket) {
  const suggestion = ticket.suggestion;
  if (ticket.employee_route_draft) return {text: ticket.employee_route_draft};
  if (suggestion?.article && !state.proposals.some(item => item.key === suggestion.article.key && item.active_revision === suggestion.article.revision)) {
    return {};
  }
  const text = suggestion?.employee_draft;
  return text ? {text, suggestionId: suggestion.request_id} : {};
}

function jiraConversation(ticket, archived = false) {
  if (ticket.origin !== "jira") return "";
  const canReply = ticket.status === "open";
  const visibleComposer = !archived && jiraComposer?.key === ticket.key && (canReply || jiraComposer.kind !== "reply")
    ? jiraComposer : undefined;
  const analyst = state.actors.analyst;
  const events = [
    {text: ticket.question, at: ticket.created_at, role: "request"},
    ...ticket.replies.map(event => ({...event, role: "analyst"})),
    ...(ticket.employee_messages ?? []).map(event => ({...event, role: event.kind}))
  ].sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
  const transcript = events.map(entry => {
    const isAnalyst = entry.role === "analyst";
    const name = isAnalyst ? (entry.by || analyst) : ticket.requester;
    const labels = {
      request: "Employee request",
      analyst: "Reply sent to employee",
      follow_up: "Employee follow-up · simulated",
      confirmation: "Employee confirmation · simulated"
    };
    return `<article class="message jira-conversation-entry" data-testid="${isAnalyst ? "jira-employee-reply" : "jira-employee-message"}" data-kind="${esc(entry.role)}">
      <span class="avatar ${isAnalyst ? "dottie" : ""}" aria-hidden="true">${esc(initials(name))}</span>
      <div>
        <div class="byline"><strong>${esc(name)}</strong>${pill(labels[entry.role] || "Employee message", isAnalyst ? "green" : "blue")}${timestamp(entry.at)}</div>
        ${copy(entry.text)}${citation(entry.article)}
      </div>
    </article>`;
  }).join("");
  let actions = "";
  if (!archived) {
    if (visibleComposer) {
      const replying = visibleComposer.kind === "reply";
      const label = replying ? "Reply to employee" : visibleComposer.kind === "confirmation" ? "Simulate employee confirmation" : "Simulate employee follow-up";
      actions = `<form class="fields jira-composer" data-form="${replying ? "jira-reply" : "jira-employee"}">
        <label>${label}<textarea name="text" required maxlength="4000" data-testid="${replying ? "jira-reply-text" : "jira-employee-text"}" placeholder="${replying ? "Write an employee-facing reply" : "Enter the employee’s exact words"}">
${esc(visibleComposer.text)}</textarea></label>
        ${replying && visibleComposer.suggestionId ? '<p class="small">Prefilled from Dottie’s draft. You can edit it before sending.</p>' : ""}
        <div class="actions"><button class="button primary" type="submit" data-testid="${replying ? "jira-send-reply" : "jira-employee-submit"}">${replying ? "Send reply to employee" : "Record employee message"}</button>
          ${button("Cancel", "jira-composer-cancel")}</div>
      </form>`;
    } else {
      actions = `<div class="actions spaced">
        ${canReply ? button("Reply to employee", "jira-reply-open", "primary", "jira-reply-open") : ""}
        ${button("Simulate employee follow-up", "jira-follow-up-open", "", "jira-follow-up-open")}
        ${button("Simulate employee confirmation", "jira-confirmation-open", "", "jira-confirmation-open")}
      </div>`;
    }
  }
  return `<section class="content" data-testid="jira-conversation">
    <h4 class="section-title">Conversation</h4>
    <div class="jira-transcript">${transcript}</div>
    ${!ticket.replies.length ? '<p class="small spaced" data-testid="jira-no-reply">No Jira reply sent to the employee.</p>' : ""}
    ${actions}
  </section>`;
}

function publishedInstructions(answer) {
  if (answer.article) return "Matching published instructions";
  if (answer.kind === "unavailable") return "Lookup unavailable";
  if (answer.match_status === "no_published_article") return "No matching published instructions";
  return "No published instructions selected";
}

function jiraRoutePreview(decision) {
  if (!decision?.rule) return "";
  const rule = decision.rule;
  const access = /access|provision/i.test(rule.request_type || "");
  const owner = decision.status === "matched" ? decision.owner : "";
  const source = decision.source_label || (decision.source === "live_sheet" ? "Google Sheet" : "");
  return `<div class="jira-route-preview" data-testid="jira-route-preview">
    <h5>Guide routing preview</h5>
    <dl class="evidence">
      ${owner ? `<dt>${access ? "Provisioning team" : "Matched team"}</dt><dd data-testid="jira-preview-owner">${esc(owner)}</dd>` : ""}
      ${rule.service ? `<dt>Service</dt><dd>${esc(rule.service)}</dd>` : ""}
      ${source ? `<dt>Routing source</dt><dd data-testid="jira-preview-source">${esc(source)}</dd>` : ""}
      ${rule.row ? `<dt>Matched row</dt><dd data-testid="jira-preview-row">${esc(rule.row)}</dd>` : ""}
      ${!owner && decision.detail ? `<dt>Routing detail</dt><dd>${esc(decision.detail)}</dd>` : ""}
    </dl>
  </div>`;
}

const pendingDottie = ticket => ticket?.dottie_automation?.status === "queued";
const autoDottieEnabled = () => state?.jira_settings?.auto_dottie !== false;

function jiraConsultationPanels(ticket, archived = false) {
  const {owner, status, suggestion, origin} = ticket;
  const isResolved = status === "resolved";
  const dottieOwned = owner === "Dottie" && !isResolved;
  const intake = owner === "Jira Intake" && !isResolved;
  const canAsk = !archived && origin === "jira" && !isResolved;
  const active = state.proposals.some(item => item.key === suggestion?.article?.key && item.active_revision === suggestion?.article?.revision);
  const assignment = ticket.routing;
  const preview = suggestion?.routing;
  const previewOwner = preview?.status === "matched" && preview.owner ? preview.owner : "";
  const previewPanel = jiraRoutePreview(preview);
  const handoffOwner = assignment?.owner || state.routing.owner || "Demo Service Desk";
  const assign = !archived && (intake || dottieOwned)
    ? button(previewOwner ? `Route to ${previewOwner}` : "Route using guide", "jira-assign", "", "jira-assign",
      previewOwner ? `data-expected-owner="${esc(previewOwner)}"` : "") : "";
  const automaticPending = canAsk && pendingDottie(ticket);
  const useDottie = canAsk && !suggestion && !automaticPending ? button("Use Dottie", "jira-ask", "primary", "jira-use-dottie") : "";
  const askAgain = canAsk && suggestion && !automaticPending ? button(suggestion.kind === "unavailable" ? "Retry" : "Use Dottie again", "jira-ask", "", "jira-ask") : "";
  const progress = '<p class="small jira-dottie-progress" role="status" data-testid="jira-dottie-progress" hidden>Getting a private suggestion from Dottie…</p>';
  const queued = automaticPending ? `<div class="callout private" data-testid="jira-auto-progress">
    <h4>Dottie suggestion · private</h4>
    <p class="small jira-dottie-progress jira-auto-waiting" role="status" data-testid="jira-dottie-progress">Automatic consultation queued or in progress…</p>
  </div>` : "";
  const baseline = ticket.jira_response ? `<div class="callout jira-baseline" data-testid="jira-agent-simulated">
      <h4>Jira agent response · simulated</h4>
      ${copy(ticket.jira_response.text)}
      ${ticket.jira_response.at ? `<p class="small spaced">${timestamp(ticket.jira_response.at, true)}</p>` : ""}
      ${useDottie ? `<div class="actions">${useDottie}</div>${progress}` : ""}
    </div>` : "";
  const privateBox = queued || (suggestion && origin !== "slack" ? `<div class="callout private" data-testid="jira-suggestion" data-answer-kind="${esc(suggestion.kind)}" data-model-status="${esc(suggestion.model_status)}" data-match-status="${esc(suggestion.match_status)}">
      <div class="suggestion-heading"><h4>Dottie suggestion · private</h4>${button("Request diagnostics", "jira-diagnostics", "slim", "jira-diagnostics")}</div>
      <div class="pills suggestion-status">${pill(modelStatus(suggestion), suggestion.kind === "unavailable" ? "red" : "purple")}${suggestion.match_status && suggestion.match_status !== "not_attempted" ? pill(matchStatuses[suggestion.match_status] || suggestion.match_status, suggestion.article ? "green" : "amber") : ""}</div>
      ${copy(suggestion.text)}
      <dl class="evidence jira-instructions-status"><dt>Published instructions</dt><dd data-testid="jira-published-status">${esc(publishedInstructions(suggestion))}</dd></dl>
      ${citation(suggestion.article)}
      ${previewPanel}
      ${suggestion.kind === "article" && !active ? '<p class="small spaced">This revision has changed. Use Dottie again for a current draft.</p>' : ""}
      ${suggestion.kind === "unavailable" && suggestion.reason ? `<p class="small spaced">${esc(suggestion.reason)}</p>` : ""}
      ${suggestion.consulted_at ? `<p class="small spaced">${suggestion.consultation_mode === "automatic" ? "Automatic consultation" : `Requested by ${esc(suggestion.consulted_by || state.actors.analyst)}`} · ${timestamp(suggestion.consulted_at, true)}</p>` : ""}
      ${(previewPanel && assign) || askAgain ? `<div class="actions">${previewPanel ? assign : ""}${askAgain}</div>${progress}` : ""}
    </div>` : origin === "slack" ? '<p class="small">Employee updates for this request stay in the original Slack thread.</p>' : !baseline && useDottie ? `<div class="actions">${useDottie}</div>${progress}` : "");
  const routing = assignment ? `<div class="callout" data-testid="jira-routing">
    <div class="suggestion-heading"><h4>Handoff routing</h4>${pill(routeStatuses[assignment.status] || assignment.status || "Routing recorded", assignment.status === "matched" ? "green" : "amber")}</div>
    <dl class="evidence">
      <dt>Queue</dt><dd data-testid="jira-route-owner">${esc(handoffOwner)}</dd>
      ${assignment.source_label ? `<dt>Routing source</dt><dd data-testid="jira-route-source">${esc(assignment.source_label)}</dd>` : ""}
      <dt>Matched rule</dt><dd class="copy" data-testid="jira-route-rule">${esc(routingRule(assignment.rule, assignment.source_label))}</dd>
      ${assignment.rule?.conditions ? `<dt>Conditions</dt><dd class="copy">${esc(assignment.rule.conditions)}</dd>` : ""}
      <dt>Routing reason</dt><dd class="copy" data-testid="jira-route-reason">${esc(assignment.detail)}</dd>
    </dl>
    ${supportContact(assignment)}
    ${assign ? `<div class="actions">${assign}</div>` : ""}
  </div>` : assign && !previewPanel ? `<div class="actions">${assign}</div>` : "";
  return `${baseline}${privateBox}${routing}`;
}

function jiraDetails(ticket, archived = false) {
  const {owner, status, origin} = ticket;
  const isResolved = status === "resolved";
  const dottieOwned = owner === "Dottie" && !isResolved;
  const intake = owner === "Jira Intake" && !isResolved;
  const assignment = ticket.routing;
  const handedOff = assignment || origin === "slack" ||
    ticket.history.some(event => ["Jira Intake", "Dottie"].includes(event.from) && !["Jira Intake", "Dottie"].includes(event.to));
  const attempted = Array.isArray(ticket.attempted_steps) ? ticket.attempted_steps.join("\n") : ticket.attempted_steps;
  const details = `<dl class="evidence">
    ${origin !== "jira" ? `<dt>Question</dt><dd class="copy">${esc(ticket.question)}</dd>` : ""}
    ${ticket.request_context_text ? `<dt>Request context</dt><dd class="copy" data-testid="jira-request-context">${esc(ticket.request_context_text)}</dd>` : ""}
    ${ticket.latest_question && ticket.latest_question !== ticket.question ? `<dt>Latest Slack message</dt><dd class="copy" data-testid="jira-latest-question">${esc(ticket.latest_question)}</dd>` : ""}
    <dt>Requested by</dt><dd>${esc(ticket.requester)}</dd>
    <dt>Owner</dt><dd><span data-testid="jira-owner">${esc(owner)}</span>${!assignment && owner === state.routing.owner ? '<p class="small">Simulated owner in this replay</p>' : ""}</dd>
    ${attempted ? `<dt>Attempted steps</dt><dd class="copy" data-testid="jira-attempted">${esc(attempted)}</dd>` : ""}
    ${ticket.reason ? `<dt>${handedOff ? "Handoff reason" : "Intake status"}</dt><dd class="copy" data-testid="jira-handoff-reason">${esc(ticket.reason)}</dd>` : ""}
    ${ticket.reference_article ? `<dt>Referenced article</dt><dd>${citation(ticket.reference_article)}</dd>` : ""}
  </dl>`;
  const earlierMessages = (ticket.slack_context ?? []).slice(1, -1);
  const context = earlierMessages.length ? `<details class="content"><summary>Earlier Slack messages</summary><ul class="clean-list spaced">${earlierMessages.map(text => `<li class="event">${copy(text)}</li>`).join("")}</ul></details>` : "";
  const history = `<div class="content"><h4 class="section-title">Assignment history</h4>
    ${ticket.history.length ? `<ol class="clean-list">${ticket.history.map(event => `<li class="event"><strong>${esc(event.from || "New request")} → ${esc(event.to)}</strong> <span class="small">·</span> ${timestamp(event.at, true)}<p class="small">${esc(event.reason)}</p></li>`).join("")}</ol>` : '<p class="small">No recorded assignment changes.</p>'}
  </div>`;
  const notes = ticket.private_notes.length ? `<div class="content"><h4 class="section-title">Private analyst notes</h4><ul class="clean-list">${ticket.private_notes.map(note => `<li class="event">${copy(note.text)}${timestamp(note.at, true)}</li>`).join("")}</ul></div>` : "";
  const policyResolution = ticket.resolution?.kind === "support_policy";
  const documented = ticket.resolution ? `<div class="content"><h4 class="section-title">Resolution</h4>
    <div class="pills">${pill(categories[ticket.resolution.kind] || ticket.resolution.kind, "blue")}${ticket.flagged ? pill("Flagged for Dottie", "purple") : pill("Unflagged")}</div>
    <dl class="evidence">
      ${ticket.resolution.title ? `<dt>Article title</dt><dd data-testid="jira-resolved-title">${esc(ticket.resolution.title)}</dd>` : ""}
      ${ticket.resolution.application || ticket.resolution.topic ? `<dt>Applies to</dt><dd>${esc(ticket.resolution.application || (ticket.resolution.topic === "groundswell_access" ? "Groundswell" : ticket.resolution.topic))}</dd>` : ""}
      ${ticket.resolution.applicability ? `<dt>Request applicability</dt><dd class="copy">${esc(ticket.resolution.applicability)}</dd>` : ""}
      <dt>${policyResolution ? "Employee-facing policy" : "Instructions or fix"}</dt><dd class="copy">${esc(ticket.resolution.steps)}</dd>
      ${policyResolution
        ? `<dt>Policy source or verification</dt><dd class="copy">${esc(ticket.resolution.policy_basis || "Not recorded")}</dd>`
        : `<dt>Employee confirmation</dt><dd class="copy">${esc(ticket.resolution.confirmation || "Not recorded")}</dd>`}
      <dt>Recorded by</dt><dd>${esc(ticket.resolution.by)} · ${timestamp(ticket.resolution.at, true)}</dd>
    </dl>
    ${!archived && !ticket.flagged ? `<div class="actions spaced">${button("Flag resolution for Dottie", "jira-flag", "", "jira-flag")}</div>` : ""}
  </div>` : "";
  const canResolve = !archived && !isResolved && (origin === "jira" || (!dottieOwned && !intake));
  const resolution = canResolve ? `<details class="content" data-testid="jira-resolution">
    <summary>Document outcome</summary>
    <form class="fields spaced" data-form="jira-resolve">
      ${resolutionFields({application: ticket.application, topic: ticket.topic}, {confirmations: employeeConfirmations(ticket)})}
      <div class="actions">
        <button class="button primary" type="submit" name="finish" value="flag" data-testid="jira-resolve-flag">Resolve and flag for Dottie review</button>
        <button class="button" type="submit" name="finish" value="resolve" data-testid="jira-resolve">Resolve ticket</button>
      </div>
    </form>
  </details>` : "";
  return `<div class="content">
    <div class="detail-head"><div><p>${esc(ticket.key)} · ${archived ? "Archived source · Read-only" : origin === "slack" ? "Slack handoff" : "Jira or email request"}</p><h3>${esc(ticket.title)}</h3></div>
      <div class="pills">${pill(isResolved ? "Resolved" : dottieOwned ? "Assigned to Dottie" : intake ? "Jira intake" : "Human queue", isResolved ? "green" : dottieOwned || intake ? "blue" : "amber")}</div></div>
      ${details}
  </div>
  ${!archived && route().revision === "evidence" ? analystEvidence(ticket) : ""}
  <div class="content replies" data-jira-panels>${jiraConsultationPanels(ticket, archived)}</div>
  ${jiraConversation(ticket, archived)}${resolution}
  ${!archived && route().revision !== "evidence" ? analystEvidence(ticket) : ""}${context}${history}${notes}${documented}`;
}

function renderJira() {
  const ordered = state.tickets;
  const archived = archiveRoute();
  const current = selectedJiraTicket() ?? (archived ? undefined : ordered.find(ticket => ticket.status === "open" || ticket.jira_response));
  currentTicket = current?.key;
  const newForm = `<div class="content"><div class="detail-head"><div><h3>New Jira request</h3><p>Creates a local ticket with a simulated Jira response.</p></div></div>
    <form class="fields" data-form="jira-create">
      <label>Employee question<textarea name="text" data-testid="jira-input" maxlength="4000" required placeholder="What does the employee need help with?"></textarea></label>
      <label>Request context <span class="small">(optional)</span><textarea name="context" data-testid="jira-context" maxlength="4000" placeholder="Anything that helps clarify the request"></textarea></label>
      <div class="actions"><button class="button primary" type="submit" data-testid="jira-create">Create ticket</button>${button("Cancel", "jira-cancel")}</div>
    </form></div>`;
  return `<section class="surface">
    ${workspaceHeader("jira", `Analyst view · ${esc(state.actors.analyst)}`, current && !archived && !creatingTicket ? button("New Jira request", "jira-new", "primary", "jira-new") : "")}
    <div class="jira-settings">
      <label for="jira-auto-dottie" class="checkbox"><input id="jira-auto-dottie" type="checkbox" data-testid="jira-auto-dottie"${autoDottieEnabled() ? " checked" : ""}> Consult Dottie automatically for new Jira requests</label>
      <span class="small" role="status" data-jira-settings-status>${autoDottieEnabled() ? "Queues a private suggestion on each new Jira request." : "Use Dottie is available on new Jira requests."}</span>
    </div>
    <div class="workspace-layout">
      <aside class="workspace-list">
        ${analystEvidenceQueue(ordered)}
        <h3>Jira intake</h3>${ticketList(ordered.filter(ticket => ticket.owner === "Jira Intake" && ticket.status === "open"), "No open intake tickets.")}
        <h3>Assigned to Dottie</h3>${ticketList(ordered.filter(ticket => ticket.owner === "Dottie" && ticket.status === "open"), "No open tickets assigned to Dottie.")}
        <h3>Human queue</h3>${ticketList(ordered.filter(ticket => !["Dottie", "Jira Intake"].includes(ticket.owner) && ticket.status === "open"), "No open human tickets.")}
        <h3>Resolved</h3>${ticketList(ordered.filter(ticket => ticket.status === "resolved"), "No resolved tickets.")}
      </aside>
      <div class="workspace-detail">${creatingTicket ? newForm : current ? jiraDetails(current, archived) : archived
        ? '<div class="content"><p>Archived source could not be found.</p></div>' : `<div class="content" data-testid="jira-empty">
        <div class="empty-message"><h3>Jira intake is ready</h3><p>Enter an employee request to compare the simulated Jira response with Dottie’s private suggestion.</p>
          <div class="actions spaced">${button("Create your first Jira request", "jira-new", "primary", "jira-new")}</div>
        </div>
      </div>`}</div>
    </div>
  </section>`;
}

function routingRule(rule, source = "") {
  if (!rule) return "No applicable rule";
  if (typeof rule === "string") return rule;
  const row = source.startsWith("Local guide snapshot") ? "Guide row" : "Sheet row";
  return [...new Set([rule.heading, rule.service, rule.request_type, rule.row ? `${row} ${rule.row}` : ""].filter(Boolean))].join(" · ");
}

function runSummary(run) {
  if (!run) return "No review run yet.";
  const source = run.trigger === "scheduled" || run.trigger === "timer" ? "Scheduled review" : "Manual review";
  const created = run.created ?? 0;
  const summary = [source, `${created} new ${created === 1 ? "proposal" : "proposals"}`];
  if (run.needs_evidence) summary.push(`${run.needs_evidence} need${run.needs_evidence === 1 ? "s" : ""} evidence`);
  if (run.already_present) summary.push(`${run.already_present} already linked to proposals`);
  if (run.inspected === 0) summary.push("No resolved tickets to review");
  const skipped = Object.entries(run.skipped_by_kind ?? {});
  if (skipped.length) {
    summary.push(`Skipped ${skipped.map(([kind, count]) => `${count} ${(categories[kind] || kind).toLowerCase()}`).join(", ")}`);
  }
  return summary.join(" · ");
}

function proposalLabel(item) {
  if (!item.draft && item.active_revision &&
      item.revisions?.some(entry => entry.number === item.active_revision && entry.approval_override)) {
    return "Published with gaps";
  }
  return reviewStatuses[item.review_status] ||
    (item.status === "published" && item.draft ? "Published + draft" : proposalStatus[item.status] || item.status);
}

const linkedProposalMessage = proposal => `${proposal.key} linked · ${proposalLabel(proposal)}.`;

function knowledgeSourceLabel(result) {
  return result.source === "google_sheet" ? `Google Sheets · Approved Knowledge · Row ${result.row}` : "Local SQLite fallback";
}

function publicationNotice(result, suffix = "") {
  const published = `${result.proposal.key} revision ${result.proposal.active_revision} published${suffix}.`;
  const sheet = result.knowledge_sync;
  if (!sheet) return published;
  return `${published} ${sheet.source === "google_sheet" ? `Saved to Approved Knowledge · Row ${sheet.row}.` : `Saved in local SQLite. ${sheet.detail}`}`;
}

function awaitsAnalyst(item) {
  return ["needs_evidence", "returned_to_analyst"].includes(item.review_status);
}

const approvalGapLabel = gap => gap.code === "procedure" ? "Verified steps or fix" : gap.label || gap;

function gapList(gaps, id = "", heading = "Evidence needed") {
  if (!gaps?.length) return "";
  return `<div class="review-gaps"${test(id)}><strong>${esc(heading)}</strong>
    <ul>${gaps.map(gap => `<li data-gap-code="${esc(gap.code)}"><span>${esc(approvalGapLabel(gap))}</span>${gap.detail ? `<p class="small">${esc(gap.detail)}</p>` : ""}</li>`).join("")}</ul>
  </div>`;
}

function reviewQueueItem(item, selected) {
  const title = item.draft?.title || item.revisions.find(entry => entry.number === item.active_revision)?.title || last(item.revisions)?.title || item.title;
  const waiting = awaitsAnalyst(item);
  const owner = item.assignee || (waiting ? state.actors.analyst : item.reviewer) || state.actors.reviewer;
  const status = proposalLabel(item);
  return `<article class="review-queue-item${selected ? " selected" : ""}">
    <a href="${href("knowledge", item.id)}" class="queue-proposal" aria-current="${selected}" data-testid="proposal-link"><strong>${esc(title)}</strong><small>${esc(item.key)}</small></a>
    <div class="pills">${pill(status, waiting || item.draft || status === "Published with gaps" ? "amber" : item.active_revision ? "green" : "")}</div>
    <p class="small queue-meta"><strong>Assigned to</strong> ${esc(owner)} <span aria-hidden="true">·</span> <a href="${proposalSourceHref(item)}">${esc(item.source_key)}${item.archived_source ? " · Archived" : ""}</a></p>
    ${item.evidence_gaps?.length ? `<ul class="queue-gaps">${item.evidence_gaps.map(gap => `<li>${esc(approvalGapLabel(gap))}</li>`).join("")}</ul>` : ""}
  </article>`;
}

function proposalDetails(item, linkedRevision) {
  const revision = item.revisions.find(entry => String(entry.number) === linkedRevision);
  const active = item.revisions.find(entry => entry.number === item.active_revision);
  const decisions = item.review_history ?? [];
  const rejected = decisions.findLast(entry => entry.action === "Rejected draft");
  const visible = revision ?? item.draft ?? active ?? last(item.revisions) ?? rejected?.draft ?? item;
  const source = proposalSource(item);
  const kind = visible.kind ?? (visible.number && item.kind === "support_policy" ? "reusable" : item.kind);
  const policy = kind === "support_policy";
  const answerType = policy ? "policy" : "instructions";
  const policyBasis = visible.number
    ? visible.policy_basis : visible.policy_basis ?? item.policy_basis ?? source?.resolution?.policy_basis;
  const activeTopic = active?.topic ?? item.topic;
  const available = active && visible.number === active.number && !active.retired_at && activeTopic && activeTopic !== "unknown";
  const application = item.application ?? source?.resolution?.application;
  const searchTerms = Array.isArray(item.search_terms) ? item.search_terms : [];
  const isEditing = editingProposal === item.id;
  const waiting = awaitsAnalyst(item);
  const canReview = !revision && Boolean(item.draft) && !waiting;
  const evidenceFormOpen = requestingEvidence?.id === item.id;
  const canPublish = canReview && item.publishable !== false && !item.evidence_gaps?.length && !isEditing && !evidenceFormOpen;
  const canOverride = Boolean(item.override_token) && !revision && !isEditing && !evidenceFormOpen;
  const approvalDisabled = !canPublish && !canOverride;
  const blockers = item.evidence_gaps?.map(approvalGapLabel).filter(Boolean).join(", ");
  const sourceBlockers = item.evidence_gaps?.some(gap => !["source", "draft_steps"].includes(gap.code));
  const canAddEvidence = !item.archived_source && source?.linked_proposal?.id === item.id &&
    !revision && !isEditing && !evidenceFormOpen && (sourceBlockers || waiting);
  const approvalReason = isEditing ? "Save the draft before publishing."
    : evidenceFormOpen ? "Finish the evidence request before publishing."
      : revision ? "Open the current draft to approve it."
        : canOverride ? `Missing evidence: ${blockers}. Review the gaps when you approve.`
          : waiting ? `Waiting for the analyst to resubmit evidence.${blockers ? ` Needed: ${blockers}.` : ""}`
            : blockers ? `Approval needs: ${blockers}.` : "The source evidence has to meet the approval requirements.";
  const approval = item.draft && !revision ? `<div class="approval-controls spaced">
    <div class="actions">
      ${button("Approve and publish", "proposal-publish", "primary", "proposal-publish", [
        approvalDisabled ? "disabled" : "",
        canPublish ? "" : 'aria-describedby="proposal-approval-reason"'
      ].filter(Boolean).join(" "))}
      ${canAddEvidence ? `<a class="button" href="${evidenceHref(source.key)}" data-testid="proposal-add-evidence">Add missing evidence</a>` : ""}
    </div>
    ${!canPublish ? `<p id="proposal-approval-reason" class="small" data-testid="proposal-approval-reason">${esc(approvalReason)}</p>` : ""}
  </div>` : "";
  const actions = isEditing || evidenceFormOpen ? "" : [
    !revision && !waiting && item.status !== "retired" ? button(item.draft ? "Edit" : "Edit as draft", "proposal-edit", "", "proposal-edit") : "",
    canReview && !item.archived_source ? button("Request evidence", "proposal-request-evidence", canPublish ? "" : "primary", "proposal-request-evidence") : "",
    canReview && !item.archived_source ? button("Return to analyst", "proposal-return", "", "proposal-return") : "",
    canReview ? button("Reject", "proposal-reject", "danger", "proposal-reject") : "",
    item.active_revision ? button("Retire article", "article-retire", "danger", "article-retire") : ""
  ].join("");
  const evidenceAction = requestingEvidence?.action === "return_to_analyst" ? "Return to analyst" : "Request evidence";
  const evidenceForm = evidenceFormOpen ? `<form class="fields spaced" data-form="proposal-request-evidence">
    <label>Reviewer note <span class="small">(optional)</span><textarea name="detail" data-testid="proposal-evidence-request-notes" maxlength="1000" placeholder="What should the analyst check or add?"></textarea></label>
    <div class="actions"><button class="button primary" type="submit" data-testid="proposal-evidence-request-submit">${evidenceAction}</button>${button("Cancel", "proposal-evidence-cancel")}</div>
  </form>` : "";
  const form = `<form class="fields" data-form="proposal-save">
    <label>Article title<input name="title" required maxlength="180" value="${esc(visible.title || item.title)}"></label>
    <label>Proposed ${answerType}<textarea class="steps" name="steps" data-testid="proposal-steps" required maxlength="4000">
${esc(visible.steps)}</textarea></label>
    <label>Applicability<textarea name="applicability" required maxlength="1000">
${esc(visible.applicability || item.applicability)}</textarea></label>
    <div class="actions"><button class="button primary" type="submit" data-testid="proposal-save">Save draft</button>${button("Cancel", "proposal-cancel")}</div>
  </form>`;
  const routeNote = item.trigger === "flag" || item.trigger === "manual_flag" ? "Analyst flagged the resolution" : "Review found the resolution in the handoff history";
  const status = proposalLabel(item);
  const tagTone = waiting || item.draft || status === "Published with gaps" ? "amber" : item.status === "published" ? "green" : item.status === "rejected" ? "red" : "";
  const statusNote = available
    ? "Dottie can use this published revision for matching new Slack and Jira requests in this workspace."
    : active && item.draft
    ? `Revision ${item.active_revision} stays active while the draft is reviewed.`
    : waiting ? "The assigned analyst can add evidence and resubmit on the source ticket."
      : item.status === "retired" ? "Fresh requests no longer use this article."
        : item.status === "rejected" ? "This draft was rejected."
          : item.draft ? "Dottie can use this draft after it is published in this workspace." : "";
  const revisionList = item.revisions.length ? `<ul class="clean-list">${[...item.revisions].reverse().map(entry =>
    `<li class="event"><strong><a href="${href("knowledge", item.key, entry.number)}">Revision ${esc(entry.number)}</a></strong> ${entry.number === item.active_revision ? pill("Active", "green") : entry.retired_at ? pill("Retired") : entry.superseded_at ? pill("Superseded") : ""}
    ${entry.approval_override ? `<span data-testid="revision-approval-override">${pill("Published with gaps", "amber")}</span>` : ""}
    <p class="small">Approved by ${esc(entry.approved_by)} · ${timestamp(entry.approved_at, true)}${entry.retired_at ? ` · retired ${timestamp(entry.retired_at, true)}` : ""}</p></li>`).join("")}</ul>` : '<p class="small">No approved revisions.</p>';
  const audit = visible.approval_override ? `<section class="approval-override-record" data-testid="proposal-published-with-gaps">
    <h4>Published with gaps · Revision ${esc(visible.number)}</h4>
    <p class="small">Approved by ${esc(visible.approved_by)} · ${timestamp(visible.approved_at, true)}</p>
    ${!visible.topic || visible.topic === "unknown" ? '<p class="small">Dottie needs a scoped revision to retrieve this article.</p>' : ""}
    ${gapList(visible.approval_override.evidence_gaps, "proposal-override-gaps", "Evidence missing at publication")}
  </section>` : "";
  const decisionList = decisions.length ? `<div class="content" data-testid="proposal-decisions"><h4 class="section-title">Edits and decisions</h4><ul class="clean-list">
    ${[...decisions].reverse().map(entry => `<li class="event"><strong>${esc(reviewAction(entry.action))}</strong>
      <p class="small">${esc(entry.by || entry.actor)} · ${timestamp(entry.at, true)}</p>
      ${entry.detail ? copy(entry.detail) : ""}
      ${entry.action === "Approved and published with gaps" ? `<details><summary class="small">Recorded evidence gaps</summary>
        ${gapList(entry.evidence_gaps, "", "Evidence missing at publication")}
      </details>` : ""}
      ${entry.draft || entry.updated_draft ? `<details><summary class="small">View ${entry.updated_draft ? "draft changes" : "draft at this decision"}</summary>
        ${entry.draft ? draftHistory(entry.draft, entry.updated_draft ? "Previous draft" : "Draft at decision") : ""}
        ${entry.updated_draft ? draftHistory(entry.updated_draft, "Updated draft") : ""}
      </details>` : ""}</li>`).join("")}
  </ul></div>` : "";
  return `<div class="content" data-testid="proposal-details">
    <div class="detail-head"><div><p>${esc(item.key)} · Source <a href="${proposalSourceHref(item)}">${esc(item.source_key)}${item.archived_source ? " · Archived" : ""}</a> · Reviewer ${esc(item.reviewer || state.actors.reviewer)}</p><h3 tabindex="-1">${esc(visible.title || item.title)}</h3></div>
      ${pill(status, tagTone)}</div>
    ${statusNote ? `<p class="small spaced" data-testid="proposal-status-note">${esc(statusNote)}</p>` : ""}
    ${approval}
    <div class="proposal-columns spaced">
      <section class="evidence-card">
        <h4>${revision ? `Reviewed ${answerType} · revision ${esc(revision.number)}` : item.draft ? `Proposed ${answerType}` : item.status === "rejected" ? `Rejected ${answerType}` : `Reviewed ${answerType}`}</h4>
        ${isEditing ? form : `<div data-testid="proposal-preview">${copy(visible.steps)}</div>`}
        ${actions ? `<div class="actions spaced">${actions}</div>` : ""}
        ${evidenceForm}
      </section>
      <section class="evidence-card">
        <h4>Evidence from <a href="${proposalSourceHref(item)}">${esc(item.source_key)}</a></h4>
        <div class="pills">${pill(categories[kind] || kind, kind === "reusable" || policy ? "green" : "amber")}${item.trigger !== "flag" ? pill("Unflagged at discovery") : ""}</div>
        ${source ? `<p><strong>Source request</strong></p>${copy(source.question)}` : ""}
        ${policy
          ? `<p><strong>Policy source or verification</strong></p><div data-testid="proposal-policy-basis">${copy(policyBasis || "Policy source not recorded.")}</div>`
          : `<p><strong>Employee confirmation</strong></p>${copy(item.confirmation || "Confirmation not recorded.")}`}
        <p><strong>Applicability</strong></p>${copy(visible.applicability || item.applicability)}
        ${source?.resolution && Object.hasOwn(source.resolution, "applicability") && source.resolution.applicability !== visible.applicability
          ? `<p><strong>Source request applicability</strong></p>${copy(source.resolution.applicability || "Applicability not recorded.")}` : ""}
        ${application ? `<p><strong>App or service</strong></p>${copy(application)}` : ""}
        ${searchTerms.length ? `<p><strong>Search terms</strong></p>${copy(searchTerms.join(", "))}` : ""}
        <p><strong>Reason for review at discovery</strong></p>${copy(item.reason || routeNote)}
        ${gapList(item.evidence_gaps, "proposal-blockers")}
        ${item.kind === "article_miss" && item.reference_article ? citation(item.reference_article) : ""}
      </section>
    </div>
    ${audit}
  </div>
  <div class="content"><h4 class="section-title">Revision history</h4>${revisionList}</div>${decisionList}`;
}

function reviewAction(action) {
  return {
    request_evidence: "Requested evidence",
    return_to_analyst: "Returned to analyst",
    resubmitted: "Resubmitted with evidence",
    edited: "Edited draft",
    approved: "Approved and published",
    rejected: "Rejected draft",
    retired: "Retired article"
  }[action] ?? action;
}

function draftHistory(draft, label) {
  return `<div class="evidence-card spaced"><h4>${esc(label)}</h4><p><strong>${esc(draft.title)}</strong></p>
    ${copy(draft.steps)}${draft.applicability ? copy(draft.applicability) : ""}</div>`;
}

function renderKnowledge() {
  const items = state.proposals;
  const schedule = state.schedule;
  const {revision} = route();
  const current = items.find(item => item.id === currentProposal || item.key === currentProposal) ?? items[0];
  currentProposal = current?.id;
  const count = items.filter(item => item.active_revision).length;
  const queue = items.filter(item => item.draft || item.status === "draft" || awaitsAnalyst(item));
  const queued = queue.filter(item => !awaitsAnalyst(item)).length;
  const waiting = queue.length - queued;
  const archive = items.filter(item => !queue.includes(item));
  const queueCards = entries => entries.map(item => reviewQueueItem(item, item.id === currentProposal)).join("");
  return `<section class="surface">
    ${workspaceHeader("knowledge", `Reviewer view · ${esc(state.actors.reviewer)}`, button("Run review now", "review-run", "primary", "review-run"))}
    <div class="review-overview">
      <div>
        <div class="pills">${pill(`${count} published`, count ? "green" : "")}${pill(`${queued} awaiting review`, queued ? "amber" : "")}${waiting ? pill(`${waiting} with analyst`, "blue") : ""}</div>
        <p class="small spaced" data-testid="review-publication-explanation">Review creates drafts. Publishing a revision makes it available to Dottie in this workspace.</p>
      </div>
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
      <aside class="workspace-list">
        <h3>Reviewer queue</h3>
        <div class="list-items" data-testid="review-queue">${queueCards(queue) || '<p class="list-empty">No proposals awaiting work.</p>'}</div>
        ${archive.length ? `<h3>Article history</h3><div class="list-items">${queueCards(archive)}</div>` : ""}
      </aside>
      <div class="workspace-detail">${current ? proposalDetails(current, revision) : '<div class="content"><div class="empty-message"><h3>Find reusable knowledge</h3><p>Run a review to find reusable fixes and support policies, including unflagged cases that still need evidence.</p></div></div>'}</div>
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
  const knowledge = sources.knowledge;
  const allowLive = guide.live_enabled !== false;
  const linkedSheet = Boolean(guide.sheet_url);
  const localSnapshot = guide.source === "snapshot";
  const snapshotLabel = guide.source_version ? `Local guide snapshot · v${String(guide.source_version).replace(/^v/i, "")}` : "Local guide snapshot";
  const signInUrl = guide.can_sign_in ? (guide.sign_in_path || "/api/sources/oauth/start") : "";
  const signIn = signInUrl.startsWith("/api/") && !signInUrl.startsWith("//")
    ? `<a class="button primary" href="${esc(signInUrl)}" data-testid="source-sign-in">Connect Google Sheets</a>` : "";
  const verified = guide.connected && guide.last_access?.status === "ok";
  const sheetAccess = !linkedSheet ? "No Guide Sheet linked"
    : !allowLive ? (sources.workspace === "walkthrough" ? "Local snapshot mode in this walkthrough" : "Local snapshot mode")
      : verified ? "Windows app access verified"
        : guide.connected ? "Signed in · check access"
          : guide.can_sign_in ? "Google sign-in needed" : "Windows Desktop OAuth setup needed";
  const connection = localSnapshot ? snapshotLabel : verified ? "Guide access verified"
    : sheetAccess;
  const knowledgeAccess = knowledge?.connected ? "Signed in on Windows"
    : knowledge?.can_sign_in ? "Google sign-in needed" : "Windows Desktop OAuth setup needed";
  const knowledgeStatus = knowledge?.last_lookup;
  return `<section class="surface">
    ${header}
    <div class="source-grid">
      <section class="source-card">
        <div class="detail-head"><div><h3>Approved knowledge — ${knowledge?.sheet_url ? "Google Sheet" : "local SQLite"}</h3>
          <p>${knowledge?.sheet_url ? "Dottie checks the Approved Knowledge tab for each matching answer. Review drafts and the local fallback stay in SQLite." : "This database stores the workspace’s flagged drafts and published revisions."}</p></div></div>
        <dl class="evidence">
          ${knowledge?.sheet_url ? `<dt>Approved answers</dt><dd>${sourceLink(knowledge.sheet_url, "docs.google.com", "Open the private Sheet", "source-knowledge-sheet")} · ${esc(knowledge.tab)}</dd>
          <dt>Windows app access</dt><dd data-testid="source-knowledge-access">${esc(knowledgeAccess)}</dd>` : ""}
          ${knowledgeStatus ? `<dt>Last knowledge sync or lookup</dt><dd data-testid="source-knowledge-last-lookup">${esc(knowledgeSourceLabel(knowledgeStatus))}
            ${knowledgeStatus.detail ? `<p class="small">${esc(knowledgeStatus.detail)}</p>` : ""}</dd>` : ""}
          <dt>Local database</dt><dd class="source-value" data-testid="source-storage-path">${esc(sources.storage_path)}</dd>
        </dl>
        ${!allowLive && knowledge?.can_sign_in && !knowledge.connected ? '<div class="actions spaced"><a class="button primary" href="/api/sources/oauth/start" data-testid="source-knowledge-sign-in">Connect Google Sheets</a></div>' : ""}
        ${!allowLive && knowledge?.sheet_url && !knowledge.connected && knowledge.sign_in_help ? `<p class="small copy spaced">${esc(knowledge.sign_in_help)}</p>` : ""}
      </section>
      <section class="source-card">
        <div class="detail-head"><div><h3>Routing guide — Google Sheet or local snapshot</h3><p>The guide holds assignment rules and support contacts for handoffs.</p></div><span data-testid="source-connection">${pill(connection, localSnapshot ? "blue" : verified ? "green" : "amber")}</span></div>
        <dl class="evidence">
          <dt>Guide Sheet</dt><dd class="source-value">${linkedSheet ? sourceLink(guide.sheet_url, "docs.google.com", "Open the private demo Sheet", "source-sheet-link") : "No Sheet reference is set."}</dd>
          <dt>Windows app access</dt><dd data-testid="source-sheet-access">${esc(sheetAccess)}</dd>
          ${guide.tab ? `<dt>Tab</dt><dd>${esc(guide.tab)}</dd>` : ""}
          ${guide.guide_source_url ? `<dt>Original guide</dt><dd>${sourceLink(guide.guide_source_url, "dotdash.atlassian.net", "Ticket Assignment Guide", "source-guide-link")}</dd>` : ""}
          ${guide.source_version ? `<dt>Guide version</dt><dd>${esc(guide.source_version)}</dd>` : ""}
          ${guide.snapshot_path ? `<dt>Local snapshot</dt><dd class="source-value" data-testid="source-snapshot-path">${esc(guide.snapshot_path)}</dd>` : ""}
          ${guide.downloaded_at ? `<dt>Snapshot saved</dt><dd>${timestamp(guide.downloaded_at, true)}</dd>` : ""}
          ${guide.last_routing ? `<dt>Last routing lookup</dt><dd data-testid="source-last-routing">${accessStatus(guide.last_routing)}</dd>` : ""}
          ${allowLive ? `<dt>Last Sheet access</dt><dd data-testid="source-last-access">${accessStatus(guide.last_access)}</dd>` : ""}
          ${guide.guide_error ? `<dt>Access detail</dt><dd class="copy" data-testid="source-error">${esc(guide.guide_error)}</dd>` : ""}
        </dl>
        <div class="actions spaced">
          ${allowLive && guide.configured ? button("Check guide access", "source-check", "", "source-check") : ""}
          ${allowLive && guide.connected ? button("Verify Sheet routing", "source-verify", "", "source-verify", 'aria-describedby="source-verify-description"') : ""}
          ${allowLive && !verified ? signIn : ""}
        </div>
        ${allowLive && guide.connected ? '<p class="small spaced" id="source-verify-description">Runs an isolated check with a temporary fictional row in the demo Sheet.</p>' : ""}
        ${allowLive && linkedSheet && !verified && guide.sign_in_help ? `<p class="small copy spaced" data-testid="source-sign-in-help">${esc(guide.sign_in_help)}</p>` : ""}
      </section>
    </div>
    ${allowLive ? `<details class="source-import"${sourceImportOpen ? " open" : ""}>
      <summary>Paste or import routing rows</summary>
      <form class="fields spaced" data-form="source-import">
        <p class="small">${esc(guide.import_help || "Paste TSV, CSV, or HTML routing rows from the approved guide, or choose an exported file. Import appends new rows to the private demo Sheet and preserves existing rows.")}</p>
        <label>Local export file<input type="file" data-testid="source-import-file" accept=".tsv,.csv,.txt,.html,.htm,text/plain,text/csv,text/html"></label>
        <label>Routing rows<textarea name="text" class="steps" data-testid="source-import-text" required placeholder="Paste the routing rows here">
${esc(sourceImportText)}</textarea></label>
        <div class="actions"><button class="button primary" type="submit" data-testid="source-import">Import routing rows</button></div>
      </form>
    </details>` : ""}
  </section>`;
}

async function loadSources() {
  if (loadingSources) return;
  loadingSources = true;
  const mode = workspaceId;
  try {
    const status = await api("sources");
    if (mode === workspaceId) {
      sources = status;
      sourcesError = undefined;
    }
  } catch (error) {
    if (mode === workspaceId) sourcesError = error.message;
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
  const mode = document.querySelector("#demo-mode");
  mode.textContent = workspaceId ? "Clean walkthrough" : "Rehearsal";
  mode.hidden = false;
  mode.classList.toggle("blue", Boolean(workspaceId));
  for (const [control, hide] of [["walkthrough-start", Boolean(workspaceId)], ["walkthrough-return", !workspaceId], ["reset-open", false]]) {
    document.querySelector(`[data-action="${control}"]`).hidden = hide;
  }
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
  const {view, id, revision} = route();
  if (view === "slack" && id) currentThread = id;
  if (view === "jira") {
    if (id) currentTicket = id;
    creatingTicket = false;
  }
  if (view === "knowledge") {
    if (id) currentProposal = id;
    editingProposal = undefined;
    requestingEvidence = undefined;
  }
  setNotice();
  render();
  if (view === "jira" && revision === "evidence") focusAnalystEvidence();
  if (view === "sources") void loadSources();
}

function focusAnalystEvidence() {
  const panel = workspace.querySelector("#ticket-evidence");
  const form = panel?.querySelector("form");
  const gap = panel?.querySelector("[data-gap-code]")?.dataset.gapCode;
  const target = form?.elements.namedItem(evidenceFieldNames[gap] || "topic") ?? panel?.querySelector("a");
  (target?.closest(".resolution-field") ?? panel)?.scrollIntoView({block: "center", inline: "nearest"});
  target?.focus({preventScroll: true});
}

function navigate(view, id, {replace = false, section = ""} = {}) {
  const hash = href(view, id, section);
  if (location.hash !== hash || replace) history[replace ? "replaceState" : "pushState"](null, "", hash);
  if (view === "slack") currentThread = id;
  if (view === "jira") currentTicket = id;
  if (view === "knowledge") currentProposal = id;
}

function clearSelections() {
  currentThread = currentTicket = currentProposal = editingProposal = requestingEvidence = recentAnswer = pendingSchedule = undefined;
  jiraComposer = undefined;
  creatingTicket = scheduleOpen = false;
  navigate("slack", undefined, {replace: true});
}

async function changeWorkspace(id, nextState) {
  const previous = workspaceId;
  workspaceId = id;
  try {
    state = nextState ?? await api("state");
  } catch (error) {
    workspaceId = previous;
    throw error;
  }
  if (id) sessionStorage.setItem(workspaceStorageKey, id);
  else sessionStorage.removeItem(workspaceStorageKey);
  sources = sourcesError = undefined;
  sourceImportText = "";
  sourceImportOpen = false;
  clearSelections();
}

function showDialog(type, diagnostic = undefined) {
  modalType = type;
  selectedDiagnostic = diagnostic;
  if (type === "model") {
    renderModelDialog();
    modal.showModal();
    void checkModel();
  } else {
    const target = workspaceId ? "walkthrough" : "rehearsal";
    modal.innerHTML = `<h2 id="modal-title">Reset ${target} data?</h2>
      <p>The demo saves a database copy before restoring the fictional starting ticket and schedule in this ${target}.</p>
      <div class="actions">${button("Cancel", "modal-close", "", "", "autofocus")}${button(`Reset ${target} data`, "reset-confirm", "danger", "reset-confirm")}</div>`;
    modal.showModal();
  }
}

function openOverrideDialog() {
  const item = state.proposals.find(proposal => proposal.id === currentProposal);
  if (modal.open || !item?.draft || !item.override_token || !item.evidence_gaps?.length) return;
  overrideDecision = {id: item.id, override_token: item.override_token};
  modalType = "publish-with-gaps";
  modal.dataset.testid = "publish-with-gaps-dialog";
  modal.setAttribute("aria-describedby", "publish-with-gaps-description");
  const scoped = item.topic && item.topic !== "unknown";
  modal.innerHTML = `<h2 id="modal-title">Approve and publish with gaps?</h2>
    <p id="publish-with-gaps-description">${scoped
      ? "The saved draft will become available to Slack and Jira. The revision will keep a record of these gaps."
      : "The saved draft will be published as an unscoped revision. Dottie needs a scoped revision to retrieve it."}</p>
    ${gapList(item.evidence_gaps, "publish-with-gaps-evidence", "Missing evidence")}
    <p class="override-dialog-error" role="alert" data-testid="publish-with-gaps-error" hidden></p>
    <div class="actions">
      ${button("Cancel", "modal-close", "", "publish-with-gaps-cancel", "autofocus")}
      ${button("Publish with gaps", "proposal-confirm-with-gaps", "caution", "publish-with-gaps-confirm")}
    </div>`;
  modal.showModal();
}

async function publishWithGaps(confirm) {
  if (!modal.open || modalType !== "publish-with-gaps" || !overrideDecision) return;
  const decision = overrideDecision;
  const current = state.proposals.find(item => item.id === decision.id);
  const cancel = modal.querySelector('[data-testid="publish-with-gaps-cancel"]');
  const error = modal.querySelector('[data-testid="publish-with-gaps-error"]');
  confirm.disabled = true;
  if (current?.override_token !== decision.override_token) {
    error.textContent = "The draft or evidence changed. Reopen publication with gaps to review it again.";
    error.hidden = false;
    cancel.focus();
    return;
  }
  cancel.disabled = true;
  confirm.textContent = "Publishing…";
  const result = await perform(async () => accept(await api("review/approve-with-gaps", decision)), {
    pending: "Publishing this draft with recorded evidence gaps…",
    success: response => publicationNotice(response, " with gaps")
  });
  if (result) {
    modal.close();
    workspace.querySelector('[data-testid="proposal-details"] h3')?.focus();
  } else {
    confirm.textContent = "Publish with gaps";
    cancel.disabled = false;
    error.textContent = notice.textContent || "Publication could not be saved.";
    error.hidden = false;
    cancel.focus();
  }
}

async function perform(operation, {pending = "Updating local demo…", success = "", focus = "", renderView = true} = {}) {
  if (busy) return;
  busy = true;
  refreshSequence++;
  workspace.setAttribute("aria-busy", "true");
  setNotice(pending);
  try {
    const result = await operation();
    setNotice(typeof success === "function" ? success(result) : success);
    if (renderView) render();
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

async function saveJiraSettings(checkbox) {
  if (!state || busy) {
    checkbox.checked = autoDottieEnabled();
    return;
  }
  const enabled = checkbox.checked;
  const focused = document.activeElement === checkbox;
  const status = workspace.querySelector("[data-jira-settings-status]");
  const create = workspace.querySelector('[data-testid="jira-create"]');
  checkbox.disabled = true;
  if (create) create.disabled = true;
  if (status) status.textContent = "Saving Jira consultation setting…";
  try {
    const result = await perform(async () => accept(await api("jira/settings", {auto_dottie: enabled})), {
      pending: "Saving Jira consultation setting…",
      renderView: false
    });
    if (status?.isConnected) {
      status.textContent = !result ? "The previous setting is still in use."
        : autoDottieEnabled() ? "On for new Jira requests." : "Off for new Jira requests.";
    }
  } finally {
    checkbox.checked = autoDottieEnabled();
    checkbox.disabled = false;
    if (create) create.disabled = false;
    if (focused && checkbox.isConnected && document.activeElement === document.body) checkbox.focus({preventScroll: true});
  }
}

function rememberAnswer(answer) {
  if (!answer) return;
  recentAnswer = answer;
  if (answer.model_status !== "not_needed") void checkModel();
}

async function askDottie(element, key) {
  const eventId = element.dataset.eventId || crypto.randomUUID();
  element.dataset.eventId = eventId;
  element.disabled = true;
  const progress = workspace.querySelector('[data-testid="jira-dottie-progress"]');
  if (progress) progress.hidden = false;
  try {
    let result = await api("jira/ask", {key, event_id: eventId});
    if (result.pending) result = await awaitConsultation(key, result.ticket.model_requests?.length ?? 0);
    delete element.dataset.eventId;
    accept(result);
    rememberAnswer(result.ticket.suggestion);
  } finally {
    element.disabled = false;
    if (progress) progress.hidden = true;
  }
}

async function awaitConsultation(key, earlierAttempts) {
  const deadline = Date.now() + 310000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const update = await api("state");
    const ticket = update.tickets.find(item => item.key === key);
    if (!ticket || ticket.status !== "open") throw new Error("The ticket changed while Dottie was reading it.");
    if (ticket.model_requests?.length > earlierAttempts) return {state: update, ticket};
  }
  throw new Error("The Dottie consultation did not finish. Retry on this ticket.");
}

function handleAction(action, element) {
  if (action === "model-open") return showDialog("model");
  if (action === "slack-diagnostics") {
    const thread = state.slack_threads.find(item => item.id === currentThread);
    const answer = thread?.messages.find(item => item.id === element.dataset.id)?.answer;
    return showDialog("model", {key: "Slack", answer});
  }
  if (action === "jira-diagnostics") {
    const ticket = selectedJiraTicket();
    return showDialog("model", {key: ticket?.key, answer: ticket?.suggestion, attempts: ticket?.model_requests});
  }
  if (action === "model-check") return void checkModel();
  if (action === "reset-open") return showDialog("reset");
  if (action === "modal-close") {
    if (modalType !== "publish-with-gaps" || !busy) modal.close();
    return;
  }
  if (busy || !state) return;
  switch (action) {
    case "walkthrough-start":
      return perform(async () => {
        const result = await api("walkthrough/start", {});
        await changeWorkspace(result.workspace_id, result.state);
      }, {success: "Clean walkthrough started with fictional records and a paused review schedule."});
    case "walkthrough-return":
      return perform(() => changeWorkspace(""), {success: "Rehearsal reopened."});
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
      return perform(async () => accept(await api("slack/handoff", {thread_id: currentThread, message_id: element.dataset.id})), {
        success: result => `IT help requested in ${result.ticket.key}.`,
        focus: `[data-in-reply-to="${CSS.escape(element.dataset.id)}"] [data-testid="slack-ticket"] a`
      });
    case "slack-retry":
      return perform(async () => {
        const result = accept(await api("slack/retry", {thread_id: currentThread, message_id: element.dataset.id}));
        rememberAnswer(result.thread.messages.find(message => message.id === element.dataset.id)?.answer);
      }, {pending: "Retrying this Slack message…"});
    case "jira-new":
      creatingTicket = true;
      render();
      workspace.querySelector('[data-testid="jira-input"]').focus();
      break;
    case "jira-evidence-focus":
      focusAnalystEvidence();
      break;
    case "jira-cancel":
      creatingTicket = false;
      render();
      workspace.querySelector('[data-testid="jira-new"]').focus();
      break;
    case "jira-ask":
      return perform(() => askDottie(element, currentTicket), {pending: "Dottie is reading the Jira request…"});
    case "jira-assign":
      return perform(async () => accept(await api("jira/assign", {
        key: currentTicket, expected_owner: element.dataset.expectedOwner
      })), {
        success: result => `${result.ticket.key} is now assigned to ${result.ticket.owner}.`
      });
    case "jira-reply-open":
    case "jira-follow-up-open":
    case "jira-confirmation-open": {
      const ticket = selectedJiraTicket();
      if (!ticket || archiveRoute() || (action === "jira-reply-open" && ticket.status !== "open")) return;
      const kind = {"jira-reply-open": "reply", "jira-follow-up-open": "follow_up", "jira-confirmation-open": "confirmation"}[action];
      const draft = kind === "reply" ? employeeDraft(ticket) : {};
      jiraComposer = {key: ticket.key, kind, text: draft.text || "", suggestionId: draft.suggestionId};
      render();
      workspace.querySelector('[data-form="jira-reply"] textarea, [data-form="jira-employee"] textarea')?.focus();
      break;
    }
    case "jira-composer-cancel":
      jiraComposer = undefined;
      render();
      workspace.querySelector('[data-testid="jira-reply-open"]')?.focus();
      break;
    case "jira-flag":
      return perform(async () => accept(await api("jira/flag", {key: currentTicket})), {
        success: result => linkedProposalMessage(result.proposal)
      });
    case "review-run":
      return perform(async () => {
        const result = accept(await api("review/run", {}));
        if (result.run.created && route().view === "knowledge" && !editingProposal && !requestingEvidence) {
          navigate("knowledge", result.state.proposals[0].id);
        }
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
    case "proposal-request-evidence":
    case "proposal-return":
      requestingEvidence = {id: currentProposal, action: action === "proposal-return" ? "return_to_analyst" : "request_evidence"};
      render();
      workspace.querySelector('[data-testid="proposal-evidence-request-notes"]')?.focus();
      break;
    case "proposal-evidence-cancel":
      requestingEvidence = undefined;
      render();
      workspace.querySelector('[data-testid="proposal-request-evidence"]')?.focus();
      break;
    case "proposal-reject":
      return perform(async () => accept(await api("review/reject", {id: currentProposal})), {success: "Draft rejected."});
    case "proposal-publish":
      if (state.proposals.find(item => item.id === currentProposal)?.override_token) {
        return openOverrideDialog();
      }
      return perform(async () => accept(await api("review/approve", {id: currentProposal})), {
        success: publicationNotice
      });
    case "proposal-confirm-with-gaps":
      return publishWithGaps(element);
    case "article-retire":
      return perform(async () => accept(await api("review/retire", {id: currentProposal})), {
        success: "Article retired. New requests in both channels will skip it."
      });
    case "reset-confirm":
      modal.close();
      return perform(async () => {
        accept(await api("reset", {}));
        clearSelections();
      }, {success: workspaceId ? "Walkthrough data reset." : "Rehearsal data reset."});
  }
}

function eventId(form, text) {
  if (form.dataset.eventText !== text) {
    form.dataset.eventId = crypto.randomUUID();
    form.dataset.eventText = text;
  }
  return form.dataset.eventId;
}

function handleForm(form, submitter) {
  if (busy || !state) return;
  const values = Object.fromEntries(submitter ? new FormData(form, submitter) : new FormData(form));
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
        const requestIdentity = JSON.stringify([values.text, values.context]);
        const result = accept(await api("jira/create", {...values, event_id: eventId(form, requestIdentity)}));
        creatingTicket = false;
        currentTicket = result.ticket.key;
        if (route().view === "jira") navigate("jira", result.ticket.key);
      }, {pending: "Creating the local Jira ticket…"});
    case "jira-reply":
    case "jira-employee": {
      const composer = jiraComposer;
      if (!composer || composer.key !== currentTicket || archiveRoute()) return;
      const replying = composer.kind === "reply";
      const body = {key: composer.key, text: values.text, event_id: eventId(form, values.text)};
      if (replying && composer.suggestionId) body.suggestion_id = composer.suggestionId;
      if (!replying) body.kind = composer.kind;
      return perform(async () => {
        accept(await api(replying ? "jira/send" : "jira/employee", body));
        jiraComposer = undefined;
      }, {success: replying ? "Reply sent to the employee in the local demo." : "Simulated employee message recorded on this ticket."});
    }
    case "jira-resolve":
      return perform(async () => {
        const {finish, ...fields} = values;
        return accept(await api("jira/resolve", {...fields, key: currentTicket, flag: finish === "flag"}));
      }, {
        success: result => result.proposal ? linkedProposalMessage(result.proposal) : "Resolution recorded on the local ticket."
      });
    case "jira-resubmit":
      return perform(async () => {
        const result = accept(await api("jira/resubmit", {
          ...values, key: currentTicket, proposal_id: form.dataset.proposal
        }));
        navigate("knowledge", result.proposal.id || result.proposal.key);
      }, {success: "Evidence saved on the source ticket and resubmitted to this proposal.",
        focus: '[data-testid="proposal-details"] h3'});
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
    case "proposal-request-evidence":
      return perform(async () => {
        const result = accept(await api("review/request-evidence", {...values, id: currentProposal, action: requestingEvidence.action}));
        requestingEvidence = undefined;
        return result;
      }, {success: "The analyst can add the requested evidence on the source Jira ticket."});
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
    if (refreshNeeded && !editingProposal && !requestingEvidence && !formHasFocus()) {
      refreshNeeded = false;
      render();
    }
  } catch {
    // A retry on the next poll lets the current review stay readable if the local server pauses.
  }
}

async function refreshJiraAutomation() {
  const {view} = route();
  if (!state || busy || refreshingJira || view !== "jira" || creatingTicket || archiveRoute()) return;
  const ticket = selectedJiraTicket();
  const panels = workspace.querySelector("[data-jira-panels]");
  if (!pendingDottie(ticket) || !panels) return;
  const sequence = refreshSequence;
  const mode = workspaceId;
  refreshingJira = true;
  try {
    const update = await api("state");
    if (busy || sequence !== refreshSequence || mode !== workspaceId || !panels.isConnected) return;
    const current = update.tickets.find(item => item.key === ticket.key && item.created_at === ticket.created_at);
    if (!current) return;
    state = update;
    if (!pendingDottie(current)) {
      panels.innerHTML = jiraConsultationPanels(current);
      renderModelStatus();
    }
  } catch {
    // Keep the currently displayed ticket and its draft while the next poll retries.
  } finally {
    refreshingJira = false;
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
  if (target) {
    void handleAction(target.dataset.action, target);
    return;
  }
  const link = event.target.closest('a[href^="#"]');
  const hash = link?.getAttribute("href");
  if (hash && /^#(?:slack|jira|knowledge|sources)(?:\/|$)/.test(hash)
      && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey
      && !event.shiftKey && !event.altKey) {
    event.preventDefault();
    if (location.hash !== hash) {
      history.pushState(null, "", hash);
      renderRoute();
    } else if (hash.endsWith("/evidence")) focusAnalystEvidence();
  }
});
document.addEventListener("submit", event => {
  if (!event.target.dataset.form) return;
  event.preventDefault();
  void handleForm(event.target, event.submitter);
});
document.addEventListener("input", event => {
  const field = event.target;
  if (jiraComposer && field.matches('[data-form="jira-reply"] textarea, [data-form="jira-employee"] textarea')) {
    jiraComposer.text = field.value;
  }
  if (field.matches('textarea[name="confirmation"]')) {
    const select = field.form?.elements.namedItem("confirmation_message_id");
    if (select?.value && field.value !== select.selectedOptions[0]?.dataset.confirmationText) select.value = "";
  }
});
document.addEventListener("change", async event => {
  if (event.target.matches('[data-testid="jira-auto-dottie"]')) {
    await saveJiraSettings(event.target);
    return;
  }
  if (event.target.matches("[data-resolution-kind]")) {
    updateResolutionMode(event.target);
    return;
  }
  if (event.target.matches("[data-confirmation-select]")) {
    const field = event.target.form.elements.namedItem("confirmation");
    const quote = event.target.selectedOptions[0]?.dataset.confirmationText;
    if (field && quote !== undefined) field.value = quote;
    return;
  }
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
modal.addEventListener("cancel", event => {
  if (modalType === "publish-with-gaps" && busy) event.preventDefault();
});
modal.addEventListener("close", () => {
  if (!modal.open && modalType === "publish-with-gaps") {
    modalType = undefined;
    overrideDecision = undefined;
    modal.removeAttribute("data-testid");
    modal.removeAttribute("aria-describedby");
  }
});

try {
  try {
    state = await api("state");
  } catch (error) {
    if (!workspaceId || error.status !== 404) throw error;
    workspaceId = "";
    sessionStorage.removeItem(workspaceStorageKey);
    state = await api("state");
  }
  renderRoute();
} catch (error) {
  workspace.innerHTML = '<div class="surface loading">The local demo state could not be loaded. Refresh to try again.</div>';
  setNotice(error.message, true);
}
void checkModel();
setInterval(refreshReview, 1500);
setInterval(refreshJiraAutomation, 900);
