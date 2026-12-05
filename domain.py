"""Local support workflows and the approved-knowledge boundary."""

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from threading import Event
from uuid import uuid4

from dottie import DottieUnavailable
from fixtures import ACTORS, ROUTING, initial_state
from support import (
    APPLICATIONS, FAILED_STEP, GROUNDSWELL, application_name, explicit_topic, normalized,
    proposal_title, request_context, request_type, resolution_topic, search_terms,
    small_talk, terms_in, ticket_title,
)


DOTTIE = "Dottie"
MODEL_NAME = "qwen3:1.7b"
RESOLUTION_KINDS = {"reusable", "permission", "unconfirmed", "article_miss"}


class DemoError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def now():
    return datetime.now(timezone.utc)


def stamp(value=None):
    return (value or now()).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def seed():
    moment = now()
    return initial_state(stamp(moment), stamp(moment + timedelta(minutes=15)))


class Store:
    def __init__(self, location):
        self.path = location
        with self.edit() as data:
            correct_generated_claude_draft(data)

    def backup(self):
        directory = self.path.parent / "backups"
        directory.mkdir(exist_ok=True)
        target = directory / f"before-reset-{now():%Y%m%dT%H%M%S}-{uuid4().hex[:8]}.sqlite3"
        with contextmanager_database(self.path) as source, contextmanager_database(target) as destination:
            source.backup(destination)

    @contextmanager
    def edit(self):
        conn = sqlite3.connect(self.path, isolation_level=None)
        try:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("CREATE TABLE IF NOT EXISTS demo (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL)")
            original = conn.execute("SELECT snapshot FROM demo WHERE id = 1").fetchone()
            data = json.loads(original[0]) if original else seed()
            yield data
            snapshot = json.dumps(data, ensure_ascii=False)
            if not original or snapshot != original[0]:
                conn.execute("INSERT OR REPLACE INTO demo VALUES (1, ?)", (snapshot,))
            conn.commit()
        finally:
            conn.close()

    def read(self):
        conn = sqlite3.connect(self.path)
        try:
            return json.loads(conn.execute("SELECT snapshot FROM demo WHERE id = 1").fetchone()[0])
        finally:
            conn.close()


@contextmanager
def contextmanager_database(path):
    connection = sqlite3.connect(path)
    try:
        yield connection
    finally:
        connection.close()


def correct_generated_claude_draft(data):
    proposal = next((p for p in data["proposals"] if p["key"] == "KB-004" and p["source_key"] == "GW-104"), None)
    ticket = next((t for t in data["tickets"] if t["key"] == "GW-104"), None)
    if not proposal or not ticket or not ticket["resolution"]:
        return
    resolution = ticket["resolution"]
    draft = proposal["draft"]
    if (
        normalized(ticket["question"]) != "i need claude"
        or normalized(resolution["steps"]) != "for claude get approval from your manager"
        or proposal["resolution_id"] != resolution["id"]
        or proposal["status"] != "draft" or proposal["active_revision"] is not None or proposal["revisions"]
        or proposal["review_history"]
        or proposal["topic"] != GROUNDSWELL or proposal["title"] != "Access Groundswell for donation matching"
        or not draft or any(draft[field] != proposal[field] for field in ("title", "steps", "applicability"))
        or draft["steps"] != resolution["steps"]
    ):
        return
    application = "Claude"
    title = proposal_title("claude", application, resolution["steps"], ticket["title"])
    scope = "Employees requesting Claude access."
    proposal.update(title=title, topic="claude", application=application, applicability=scope,
                    search_terms=search_terms("claude", application))
    draft.update(title=title, applicability=scope)
    resolution.update(topic="claude", application=application)


def public(data, **extra):
    tickets = []
    for ticket in data["tickets"]:
        suggestion = ticket.get("suggestion")
        if suggestion and "model_status" not in suggestion:
            suggestion = suggestion | {"model_status": "legacy_unverified"}
            suggestion["match_status"] = (
                "matched" if suggestion.get("article") else
                "no_published_article" if suggestion.get("elapsed_ms") is not None and suggestion.get("kind") == "handoff"
                else "not_attempted"
            )
            if suggestion["match_status"] == "no_published_article":
                suggestion["text"] = "The recorded lookup found no matching published article. Review the request or assign it to the human queue."
            ticket = ticket | {"suggestion": suggestion}
            if extra.get("ticket", {}).get("key") == ticket["key"]:
                extra["ticket"] = ticket
        tickets.append(ticket)
    state = {key: value for key, value in data.items() if key not in {"generation", "counters"}}
    return {"state": state | {"tickets": tickets}, **extra}


def entry(data, collection, key, field="key"):
    for item in data[collection]:
        if item[field] == key:
            return item
    raise DemoError("This record could not be found. Refresh the workspace and try again.", 404)


def assert_generation(data, generation):
    if data["generation"] != generation:
        raise DemoError("The fictional demo was reset while this request was running. Refresh and try again.", 409)


def field(body, name, *, required=True, limit=4000, verbatim=False):
    value = body.get(name, "")
    if not isinstance(value, str) or len(value) > limit:
        raise DemoError(f"{name.replace('_', ' ').capitalize()} must be text of at most {limit} characters.")
    if required and not value.strip():
        raise DemoError(f"Enter {name.replace('_', ' ')} to continue.")
    return value.replace("\r\n", "\n") if verbatim else value.strip()


def article_for(data, topic):
    if not topic or topic == "unknown":
        return None
    for proposal in data["proposals"]:
        number = proposal["active_revision"]
        if topic == proposal["topic"] and number is not None:
            revision = next(revision for revision in proposal["revisions"] if revision["number"] == number)
            if revision["retired_at"] is None:
                source = next((t for t in data["tickets"] if t["key"] == proposal["source_key"]), None)
                if source:
                    source_topic = explicit_topic(source["question"])
                    if source_topic != "unknown" and source_topic != topic:
                        continue
                return {"key": proposal["key"], "revision": number, "title": revision["title"]}, revision["steps"]
    return None


def give_answer(data, classification, message, channel):
    topic = classification.get("topic") or "unknown"
    application = classification.get("application", "")
    model_status = classification["model_status"]
    answer = {
        "article": None, "attempted_step": "", "model": MODEL_NAME if model_status != "not_needed" else None,
        "elapsed_ms": classification.get("elapsed_ms"), "classified_at": stamp(), "request_id": uuid4().hex,
        "intent": classification.get("intent"), "topic": topic, "application": application,
        "request_type": classification.get("request_type", "general inquiry"),
        "model_status": model_status, "match_status": "not_attempted",
    }
    if classification.get("error"):
        failure = {
            "timeout": "The local Qwen lookup timed out.",
            "connection_error": "The local Ollama connection failed.",
            "model_error": "The local model could not complete the lookup.",
        }[model_status]
        return answer | {
            "kind": "unavailable", "reason": classification["error"],
            "attempted_step": message if classification.get("intent") == "blocked" else "",
            "text": failure + (" Retry on this ticket or assign it for human review." if channel == "jira"
                              else " Retry or get IT help."),
        }
    intent = classification["intent"]
    answer.update(
        load_ms=classification.get("load_ms"), inference_ms=classification.get("inference_ms"),
        raw_model_topic=classification.get("raw_model_topic"), raw_model_intent=classification.get("raw_model_intent"),
    )
    if intent == "greeting":
        return answer | {"kind": "info", "reason": "", "text": "Hi! How can I help?"}
    if intent == "clock":
        local = datetime.now().astimezone()
        offset = local.strftime("%z")
        zone = local.tzname() or "local device time"
        return answer | {"kind": "info", "reason": "", "text": (
            f"It's {local:%H:%M} on this device, {zone} (UTC{offset[:3]}:{offset[3:]})."
        )}
    if intent == "blocked":
        return answer | {
            "kind": "handoff", "attempted_step": message, "blocked_step_phrase": message,
            "reason": "The employee reported a step they could not complete.",
            "text": ("The employee reported a blocked step. Review the original wording and assign the ticket for human help."
                     if channel == "jira" else "A step is blocked. I can pass your exact description to IT."),
        }
    if intent in {"directions", "access"}:
        approved = article_for(data, topic)
        if approved:
            citation, steps = approved
            return answer | {"kind": "article", "text": steps, "article": citation, "reason": "", "match_status": "matched"}
    if intent == "clarify":
        hint = (f"Do you need access to {application}, or help using it?" if application
                else "Which app or task do you need help with? If you are stuck, tell me what you tried.")
        return answer | {
            "kind": "clarify", "reason": "More context is needed.",
            "text": (f"Clarify the employee’s request before sending guidance. {hint}" if channel == "jira" else hint),
        }
    subject = f" for {application}" if application else ""
    return answer | {
        "kind": "handoff", "match_status": "no_published_article",
        "reason": "No approved instructions match this request.",
        "text": (
            f"No matching published article was found{subject}. Review the request or assign this ticket for human help."
            if channel == "jira" else f"I couldn't find approved instructions{subject}. You can get IT help."
        ),
    }


def next_key(data, counter, prefix):
    data["counters"][counter] += 1
    return f"{prefix}-{data['counters'][counter]:03d}"


def assignment(previous, owner, reason, at):
    return {"from": previous, "to": owner, "reason": reason, "at": at}


def new_ticket(data, question, origin, owner, previous, reason, topic="unknown", category="general inquiry"):
    created = stamp()
    app = application_name(topic)
    ticket = {
        "key": next_key(data, "tickets", "GW"),
        "origin": origin, "title": ticket_title(question, app, category), "question": question,
        "requester": ACTORS["employee"] if origin == "slack" else "Avery Quinn",
        "attempted_steps": "", "reason": reason, "owner": owner, "status": "open",
        "created_at": created, "history": [assignment(previous, owner, reason, created)],
        "suggestion": None, "replies": [], "private_notes": [], "resolution": None,
        "flagged": False, "reference_article": None, "model_requests": [],
        "topic": topic, "application": app, "request_type": category,
    }
    data["tickets"].insert(0, ticket)
    return ticket


def support_answer(thread, employee_message):
    for message in thread["messages"]:
        if message.get("in_reply_to") == employee_message["id"]:
            return message
    return None


def resolution_details(resolution):
    kind = resolution["kind"]
    if kind == "permission":
        return "Employee-specific access", "The analyst recorded a one-off permission grant."
    if kind == "article_miss":
        return "Search and wording review", "The analyst identified an existing article that failed to match the request."
    if kind == "unconfirmed" or not resolution["confirmation"]:
        return "Confirmation needed", "Employee success has not been recorded."
    if resolution["topic"] == "unknown":
        return "Scope needs review", "The analyst did not identify an application for this resolution."
    label = application_name(resolution["topic"], resolution.get("application", ""))
    return f"Employees seeking help with {label}.", "The employee confirmed a reusable resolution."


def qualify(resolution):
    return (
        resolution["kind"] == "reusable" and resolution["topic"] != "unknown"
        and bool(resolution["steps"].strip()) and bool(resolution["confirmation"].strip())
    )


def find_or_create_proposal(data, ticket, trigger):
    resolution = ticket["resolution"]
    for current in data["proposals"]:
        if current["source_key"] == ticket["key"] and current["resolution_id"] == resolution["id"]:
            return current, False
    scope, reason = resolution_details(resolution)
    if trigger in {"timer", "manual"}:
        reason = "The review found a resolution after Dottie handed this ticket to an analyst. " + reason
    else:
        reason = "An analyst flagged this resolution. " + reason
    key = next_key(data, "proposals", "KB")
    label = application_name(resolution["topic"], resolution.get("application", ""))
    title = resolution.get("title") or proposal_title(resolution["topic"], label, resolution["steps"], ticket["title"])
    proposal = {
        "id": key, "key": key, "source_key": ticket["key"], "resolution_id": resolution["id"],
        "title": title, "topic": resolution["topic"], "steps": resolution["steps"],
        "application": label, "search_terms": search_terms(resolution["topic"], label),
        "confirmation": resolution["confirmation"], "applicability": scope, "reason": reason,
        "kind": resolution["kind"], "trigger": trigger, "status": "draft",
        "publishable": qualify(resolution), "reference_article": ticket["reference_article"],
        "draft": {"title": title, "steps": resolution["steps"], "applicability": scope},
        "active_revision": None, "revisions": [], "review_history": [],
    }
    data["proposals"].insert(0, proposal)
    return proposal, True


def run_review(data, trigger):
    result = {"trigger": trigger, "at": stamp(), "created": 0, "already_present": 0, "eligible": 0}
    for ticket in data["tickets"]:
        handed_off = any(item["from"] == DOTTIE and item["to"] != DOTTIE for item in ticket["history"])
        if ticket["status"] == "resolved" and ticket["resolution"] and handed_off:
            result["eligible"] += 1
            _, created = find_or_create_proposal(data, ticket, trigger)
            result["created" if created else "already_present"] += 1
    schedule = data["schedule"]
    schedule["last_run"] = result
    if trigger == "timer":
        schedule["next_at"] = stamp(now() + timedelta(seconds=schedule["interval_seconds"]))
    return result


class Demo:
    def __init__(self, store, dottie, router=None):
        self.store = store
        self.dottie = dottie
        self.router = router
        self.wake_review = Event()
        self.stopping = Event()

    def state(self):
        return public(self.store.read())["state"]

    def classify(self, question, history):
        intent = small_talk(question)
        if intent:
            return {"intent": intent, "model_status": "not_needed"}
        data = self.store.read()
        topic = request_context(question, history, data)
        app = application_name(topic)
        try:
            classification = self.dottie.classify(question, history)
        except DottieUnavailable as error:
            return {
                "error": str(error), "model_status": error.status, "topic": topic, "application": app,
                "request_type": request_type(question, history, ""), "intent": "blocked" if FAILED_STEP.search(question) else None,
            }
        intent = classification["intent"]
        if FAILED_STEP.search(question):
            intent = "blocked"
        elif topic == "claude" and normalized(question) in {"i need claude", "need claude", "claude"}:
            intent = "clarify"
        elif (topic == "aam" and question.strip().startswith("(")
              and request_type(question, history, "") == "access request"):
            intent = "access"
        elif intent == "directions" and topic == "unknown" and classification["topic"] in APPLICATIONS:
            intent = "clarify"
        # The same constrained intent and scope gate is shared by Jira and Slack.
        # A topic named in model output requires evidence in employee text.
        return classification | {
            "raw_model_topic": classification["topic"], "raw_model_intent": classification["intent"],
            "intent": intent, "topic": topic, "application": app, "model_status": "completed",
            "request_type": request_type(question, history, intent),
        }

    def routing(self, messages, application, category):
        if self.router:
            return self.router.decide(messages, application, category)
        return {
            "status": "unavailable", "owner": ROUTING["owner"], "rule": None, "at": stamp(),
            "detail": "Google Sheets is disabled in this isolated demo instance. Demo Service Desk is the simulated fallback.",
        }

    def stop(self):
        self.stopping.set()
        self.wake_review.set()

    def review_loop(self):
        while not self.stopping.is_set():
            with self.store.edit() as data:
                due_at = data["schedule"]["next_at"]
                if data["schedule"]["enabled"] and due_at and due_at <= stamp():
                    run_review(data, "timer")
                    due_at = data["schedule"]["next_at"]
            delay = 60
            if due_at:
                due = datetime.fromisoformat(due_at.replace("Z", "+00:00"))
                delay = max(0, min(delay, (due - now()).total_seconds()))
            self.wake_review.wait(delay)
            self.wake_review.clear()

    def slack_thread(self, body):
        with self.store.edit() as data:
            thread = {
                "id": next_key(data, "threads", "thread"), "title": "New conversation",
                "messages": [], "ticket_key": None,
            }
            data["slack_threads"].insert(0, thread)
            return public(data, thread=thread)

    def slack_send(self, body):
        question = field(body, "text", verbatim=True)
        event = field(body, "event_id", limit=128)
        thread_id = field(body, "thread_id", limit=80)
        with self.store.edit() as data:
            thread = entry(data, "slack_threads", thread_id, "id")
            employee = next((msg for msg in thread["messages"] if msg.get("event_id") == event), None)
            if employee:
                if employee["text"] != question:
                    raise DemoError("This Slack event already has a different message.", 409)
                if support_answer(thread, employee):
                    return public(data, thread=thread)
            else:
                employee = {"id": uuid4().hex, "event_id": event, "author": "employee", "text": question, "at": stamp()}
                if not thread["messages"]:
                    thread["title"] = ticket_title(question)[:80]
                thread["messages"].append(employee)
            generation = data["generation"]
        return self.answer_slack(thread, employee, generation)

    def slack_retry(self, body):
        data = self.store.read()
        thread = entry(data, "slack_threads", field(body, "thread_id", limit=80), "id")
        target_id = field(body, "message_id", limit=128)
        target = next((msg for msg in thread["messages"] if msg["id"] == target_id), None)
        if target is None:
            raise DemoError("This Slack message could not be found.", 404)
        employee_id = target.get("in_reply_to", target_id)
        employee = next(msg for msg in thread["messages"] if msg["id"] == employee_id)
        previous = support_answer(thread, employee)
        if previous and previous["answer"]["kind"] != "unavailable":
            return public(data, thread=thread)
        return self.answer_slack(thread, employee, data["generation"], retry=bool(previous))

    def answer_slack(self, thread, employee, generation, retry=False):
        history = []
        for message in thread["messages"]:
            if message["id"] == employee["id"]:
                break
            if message["author"] == "employee":
                history.append(message["text"])
        classification = self.classify(employee["text"], history)
        with self.store.edit() as data:
            assert_generation(data, generation)
            thread = entry(data, "slack_threads", thread["id"], "id")
            previous = support_answer(thread, employee)
            if previous and (not retry or previous["answer"]["kind"] != "unavailable"):
                return public(data, thread=thread)
            answer = give_answer(data, classification, employee["text"], "slack")
            reply = {
                "id": previous["id"] if previous else uuid4().hex, "author": "dottie",
                "text": answer["text"], "answer": answer, "at": stamp(), "in_reply_to": employee["id"],
            }
            index = next(i for i, message in enumerate(thread["messages"]) if message["id"] == employee["id"])
            thread["messages"][index + 1:index + 1 + int(bool(previous))] = [reply]
            return public(data, thread=thread)

    def slack_handoff(self, body):
        snapshot = self.store.read()
        thread_id = field(body, "thread_id", limit=80)
        thread = entry(snapshot, "slack_threads", thread_id, "id")
        employee_messages = [message for message in thread["messages"] if message["author"] == "employee"]
        if not employee_messages:
            raise DemoError("Send a message before asking for a handoff.")
        current = employee_messages[-1]
        reply = support_answer(thread, current)
        answer = reply["answer"] if reply else None
        key = thread["ticket_key"]
        existing = entry(snapshot, "tickets", key) if key else None
        handoff_kinds = {"handoff", "unavailable", "clarify"}
        if existing and (existing["status"] == "resolved" or existing.get("slack_event_id") == current["id"]
                         or not answer or answer["kind"] not in handoff_kinds):
            return public(snapshot, ticket=existing)
        if not answer or answer["kind"] not in handoff_kinds:
            raise DemoError("A handoff is available when a request needs IT help.")
        messages = [message["text"] for message in employee_messages]
        topic = answer.get("topic") or request_context(current["text"], messages[:-1], snapshot)
        application = answer.get("application") or application_name(topic)
        category = answer.get("request_type") or request_type(current["text"], messages[:-1], answer.get("intent"))
        decision = self.routing(messages, application, category)
        with self.store.edit() as data:
            assert_generation(data, snapshot["generation"])
            thread = entry(data, "slack_threads", thread_id, "id")
            latest = next(message for message in reversed(thread["messages"]) if message["author"] == "employee")
            if latest["id"] != current["id"]:
                raise DemoError("A newer message arrived. Review the thread and try the handoff again.", 409)
            key = thread["ticket_key"]
            reason = f"{answer['reason']} {decision['detail']}"
            if key:
                ticket = entry(data, "tickets", key)
                if ticket["status"] == "resolved" or ticket.get("slack_event_id") == current["id"]:
                    return public(data, ticket=ticket)
                if ticket["owner"] != decision["owner"]:
                    ticket["history"].append(assignment(ticket["owner"], decision["owner"], reason, stamp()))
            else:
                first = next((text for text in messages if not small_talk(text)), messages[0])
                ticket = new_ticket(data, first, "slack", decision["owner"], DOTTIE, reason, topic, category)
                thread["ticket_key"] = ticket["key"]
            attempted = answer["attempted_step"] or (current["text"] if answer["kind"] == "unavailable" else "")
            ticket.update(
                attempted_steps=attempted or ticket["attempted_steps"], reason=reason,
                reference_article=next((m["answer"]["article"] for m in reversed(thread["messages"])
                                        if "answer" in m and m["answer"]["article"]), None),
                slack_context=messages, slack_event_id=current["id"], latest_question=current["text"],
                routing=decision, owner=decision["owner"], topic=topic, application=application, request_type=category,
                title=ticket_title(ticket["question"], application, category),
            )
            return public(data, ticket=ticket)

    def jira_create(self, body):
        question = field(body, "text", verbatim=True)
        event = field(body, "event_id", limit=128)
        with self.store.edit() as data:
            ticket = next((ticket for ticket in data["tickets"] if ticket.get("event_id") == event), None)
            if ticket:
                if ticket["question"] != question:
                    raise DemoError("This Jira request already has a different question.", 409)
                if ticket["suggestion"] or ticket["owner"] != DOTTIE:
                    return public(data, ticket=ticket)
            else:
                topic = request_context(question, [], data)
                ticket = new_ticket(data, question, "jira", DOTTIE, None, "New Jira request.",
                                    topic, request_type(question, [], ""))
                ticket["event_id"] = event
            generation = data["generation"]
        return self.answer_jira(ticket, generation, only_if_empty=True)

    def jira_ask(self, body):
        data = self.store.read()
        ticket = entry(data, "tickets", field(body, "key", limit=32))
        failed = (ticket.get("suggestion") or {}).get("kind") == "unavailable"
        if ticket["origin"] != "jira" or (ticket["owner"] != DOTTIE and not failed) or ticket["status"] != "open":
            raise DemoError("Only open Jira requests assigned to Dottie receive private suggestions.", 409)
        return self.answer_jira(ticket, data["generation"])

    def answer_jira(self, ticket, generation, only_if_empty=False):
        classification = self.classify(ticket["question"], [])
        with self.store.edit() as data:
            assert_generation(data, generation)
            ticket = entry(data, "tickets", ticket["key"])
            failed = (ticket.get("suggestion") or {}).get("kind") == "unavailable"
            if ticket["status"] != "open" or (ticket["owner"] != DOTTIE and not failed) or (only_if_empty and ticket["suggestion"]):
                return public(data, ticket=ticket)
            answer = give_answer(data, classification, ticket["question"], "jira")
            ticket["suggestion"] = answer
            ticket.setdefault("model_requests", []).append(answer)
            ticket.update(topic=answer["topic"], application=answer["application"], request_type=answer["request_type"])
            if ticket["owner"] == DOTTIE:
                ticket["reason"] = answer["reason"]
                ticket["title"] = ticket_title(ticket["question"], answer["application"], answer["request_type"])
            if answer["attempted_step"]:
                ticket["attempted_steps"] = answer["attempted_step"]
            if answer["article"]:
                ticket["reference_article"] = answer["article"]
            return public(data, ticket=ticket)

    def jira_assign(self, body):
        snapshot = self.store.read()
        key = field(body, "key", limit=32)
        ticket = entry(snapshot, "tickets", key)
        if ticket["owner"] != DOTTIE or ticket["status"] != "open":
            return public(snapshot, ticket=ticket)
        suggestion = ticket.get("suggestion") or {}
        topic = ticket.get("topic") or suggestion.get("topic") or explicit_topic(ticket["question"])
        application = ticket.get("application") or application_name(topic)
        category = ticket.get("request_type") or request_type(ticket["question"], [], suggestion.get("intent"))
        decision = self.routing([ticket["question"]], application, category)
        with self.store.edit() as data:
            assert_generation(data, snapshot["generation"])
            ticket = entry(data, "tickets", key)
            if ticket["owner"] == DOTTIE and ticket["status"] == "open":
                reason = field(body, "reason", required=False) or ticket["reason"] or "Analyst intervention requested."
                reason = f"{reason} {decision['detail']}"
                ticket.update(owner=decision["owner"], reason=reason, routing=decision)
                ticket["history"].append(assignment(DOTTIE, decision["owner"], reason, stamp()))
            return public(data, ticket=ticket)

    def jira_send(self, body):
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            suggestion = ticket["suggestion"]
            if (ticket["status"] != "open" or ticket["origin"] != "jira"
                    or not suggestion or suggestion["kind"] != "article"):
                raise DemoError("This ticket has no approved draft to send.", 409)
            approved = article_for(data, suggestion["topic"])
            if not approved or approved[0] != suggestion["article"]:
                raise DemoError("This revision has changed. Request a fresh private suggestion before sending.", 409)
            if not any(reply["article"] == suggestion["article"] and reply["text"] == suggestion["text"]
                       for reply in ticket["replies"]):
                ticket["replies"].append({
                    "text": suggestion["text"], "article": suggestion["article"],
                    "at": stamp(), "suggestion_at": suggestion["classified_at"],
                })
            return public(data, ticket=ticket)

    def jira_resolve(self, body):
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            if ticket["status"] == "resolved":
                raise DemoError("This ticket already has a recorded resolution.", 409)
            if ticket["owner"] == DOTTIE:
                raise DemoError("Assign this ticket to the human queue before recording a resolution.", 409)
            kind = field(body, "kind", limit=32)
            chosen = field(body, "topic", required=False, limit=80)
            if kind not in RESOLUTION_KINDS:
                raise DemoError("Choose a valid resolution type and topic.")
            steps = field(body, "steps", verbatim=True)
            source_topic = request_context(ticket["question"], [], data)
            if source_topic == "unknown":
                source_topic = next((topic for text in ticket.get("slack_context", [])
                                     if (topic := explicit_topic(text)) != "unknown"), "unknown")
            steps_topic = explicit_topic(steps)
            topic = resolution_topic(chosen) if chosen else next(
                (value for value in (source_topic, steps_topic, ticket.get("topic"))
                 if value and value != "unknown"), "unknown")
            for reported_topic in (source_topic, steps_topic):
                if reported_topic != "unknown" and topic != "unknown" and reported_topic != topic:
                    raise DemoError("The selected application conflicts with the request or recorded steps. Review the source before resolving.", 409)
            application = application_name(topic, chosen if chosen and topic not in APPLICATIONS and topic != "unknown" else "")
            ticket["resolution"] = {
                "id": uuid4().hex, "steps": steps, "confirmation": field(body, "confirmation", required=False),
                "kind": kind, "topic": topic, "application": application, "by": ACTORS["analyst"],
                "title": field(body, "title", required=False, limit=180) or proposal_title(topic, application, steps, ticket["title"]),
                "at": stamp(),
            }
            ticket.update(topic=topic, application=application)
            if kind == "article_miss" and not ticket["reference_article"]:
                active = article_for(data, topic)
                if active:
                    ticket["reference_article"] = active[0]
            ticket["status"] = "resolved"
            return public(data, ticket=ticket)

    def jira_flag(self, body):
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            if ticket["status"] != "resolved" or not ticket["resolution"]:
                raise DemoError("Record a resolution before flagging this ticket.", 409)
            proposal, _ = find_or_create_proposal(data, ticket, "flag")
            ticket["flagged"] = True
            return public(data, ticket=ticket, proposal=proposal)

    def review_run(self, body):
        with self.store.edit() as data:
            result = run_review(data, "manual")
            return public(data, run=result)

    def review_schedule(self, body):
        enabled, interval = body.get("enabled"), body.get("interval_seconds")
        if type(enabled) is not bool or type(interval) is not int or not 1 <= interval <= 86400:
            raise DemoError("Choose an interval between 1 and 86,400 seconds.")
        with self.store.edit() as data:
            data["schedule"].update(
                enabled=enabled, interval_seconds=interval,
                next_at=stamp(now() + timedelta(seconds=interval)) if enabled else None,
            )
            result = public(data)
        self.wake_review.set()
        return result

    def review_edit(self, body):
        with self.store.edit() as data:
            proposal = entry(data, "proposals", field(body, "id", limit=32), "id")
            if proposal["status"] == "retired":
                raise DemoError("A retired article remains in the review history.", 409)
            proposal["draft"] = {
                "title": field(body, "title", limit=180, verbatim=True),
                "steps": field(body, "steps", verbatim=True),
                "applicability": field(body, "applicability", limit=1000, verbatim=True),
            }
            if proposal["active_revision"] is None:
                proposal["status"] = "draft"
            return public(data, proposal=proposal)

    def review_reject(self, body):
        with self.store.edit() as data:
            proposal = entry(data, "proposals", field(body, "id", limit=32), "id")
            if not proposal["draft"]:
                raise DemoError("Open a draft before rejecting it.", 409)
            proposal["review_history"].append({
                "action": "Rejected draft", "by": ACTORS["reviewer"], "at": stamp(), "draft": proposal["draft"],
            })
            proposal["draft"] = None
            if proposal["active_revision"] is None:
                proposal["status"] = "rejected"
            return public(data, proposal=proposal)

    def review_approve(self, body):
        with self.store.edit() as data:
            proposal = entry(data, "proposals", field(body, "id", limit=32), "id")
            if not proposal["draft"] or not proposal["publishable"]:
                raise DemoError("Publishing requires a draft from confirmed reusable directions.", 409)
            existing = article_for(data, proposal["topic"])
            if existing and existing[0]["key"] != proposal["key"]:
                raise DemoError("This topic already has an active article. Edit it to publish a new revision.", 409)
            number = len(proposal["revisions"]) + 1
            approved_at = stamp()
            if proposal["active_revision"] is not None:
                previous = proposal["revisions"][proposal["active_revision"] - 1]
                previous["superseded_at"] = approved_at
            proposal["revisions"].append(proposal["draft"] | {
                "number": number, "approved_by": ACTORS["reviewer"], "approved_at": approved_at,
                "retired_at": None, "topic": proposal["topic"],
                "search_terms": proposal.get("search_terms", []),
            })
            proposal.update(active_revision=number, draft=None, status="published")
            return public(data, proposal=proposal)

    def review_retire(self, body):
        with self.store.edit() as data:
            proposal = entry(data, "proposals", field(body, "id", limit=32), "id")
            active = proposal["active_revision"]
            if active is None:
                raise DemoError("This article has no active revision.", 409)
            retired_at = stamp()
            proposal["revisions"][active - 1].update(retired_at=retired_at, retired_by=ACTORS["reviewer"])
            proposal["review_history"].append({
                "action": "Retired article", "by": ACTORS["reviewer"], "at": retired_at, "draft": proposal["draft"],
            })
            proposal.update(active_revision=None, draft=None, status="retired")
            return public(data, proposal=proposal)

    def reset(self, body):
        self.store.backup()
        with self.store.edit() as data:
            data.clear()
            data.update(seed())
            result = public(data)
        self.wake_review.set()
        return result
