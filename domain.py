"""Local support workflows and the approved-knowledge boundary."""

import json
import logging
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from threading import Event, Lock, Thread
from uuid import uuid4

from dottie import DottieUnavailable
from fixture_cleanup import is_shipped_fixture, remove_shipped_fixture
from fixtures import ACTORS, ROUTING, initial_state
from knowledge_sheet import approved_row
from review_workflow import REVIEWABLE_KINDS, WAITING_FOR_ANALYST, evidence_gaps, review_status
from support import (
    APPLICATIONS, FAILED_STEP, active_revision_for, application_name, explicit_topic, normalized,
    guide_intent, proposal_title, request_context, request_type, resolution_topic, search_terms,
    small_talk, terms_in, ticket_title,
)


DOTTIE = "Dottie"
JIRA_INTAKE = "Jira Intake"
JIRA_INTAKE_TEXT = "Request received. An analyst should review the details and determine the next step."
MODEL_NAME = "qwen3:1.7b"
RESOLUTION_KINDS = REVIEWABLE_KINDS | {"permission", "unconfirmed", "article_miss", "routing_only"}
LOG = logging.getLogger(__name__)


class DemoError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def now():
    return datetime.now(timezone.utc)


def stamp(value=None):
    return (value or now()).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def seed(start_paused=False):
    moment = now()
    data = initial_state(stamp(moment), stamp(moment + timedelta(minutes=15)))
    if start_paused:
        data["schedule"].update(enabled=False, next_at=None)
    return data


class Store:
    def __init__(self, location, *, start_paused=False):
        self.path = location
        self.start_paused = start_paused
        with self.edit() as data:
            remove_shipped_fixture(data)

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
            data = json.loads(original[0]) if original else seed(self.start_paused)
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


def archived_tickets(data):
    return data.get("archive", {}).get("tickets", [])


def source_identity(ticket):
    return ticket["key"], (ticket.get("resolution") or {}).get("id")


def proposal_identity(proposal):
    return proposal["source_key"], proposal["resolution_id"]


def proposal_gaps(proposal, source, *, archived=False):
    resolution = source["resolution"] if source else None
    # Legacy retained drafts already stored their reviewed applicability on the
    # proposal. A pristine retired source cannot be edited to add the new field.
    if archived and resolution and "applicability" not in resolution:
        resolution = resolution | {"applicability": (proposal.get("draft") or {}).get("applicability", "")}
    return evidence_gaps(resolution, proposal.get("draft"))


def jira_settings(data):
    return {"auto_dottie": data.get("jira_settings", {}).get("auto_dottie", True)}


def override_review_token(data, proposal, source, gaps):
    status = review_status(proposal)
    if (not source or not proposal.get("draft") or not gaps
            or status not in WAITING_FOR_ANALYST | {"awaiting_review"}):
        return None
    # The confirmation belongs to this workspace, wording, and evidence.
    snapshot = [
        data["generation"], proposal["id"], proposal_identity(proposal), status,
        proposal["active_revision"], len(proposal["review_history"]), proposal["topic"],
        proposal["draft"], source["resolution"], gaps,
    ]
    return sha256(json.dumps(snapshot, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def public(data, **extra):
    active = {source_identity(ticket): ticket for ticket in data["tickets"] if ticket.get("resolution")}
    archived = {source_identity(ticket): ticket for ticket in archived_tickets(data)}
    proposals = {}
    linked = {}
    for proposal in data["proposals"]:
        source = proposal_identity(proposal)
        status = review_status(proposal)
        is_archived = source not in active and source in archived
        ticket = active.get(source) or archived.get(source)
        gaps = proposal_gaps(proposal, ticket, archived=is_archived) if proposal.get("draft") else []
        request = None
        if status in WAITING_FOR_ANALYST:
            request = next((item for item in reversed(proposal["review_history"])
                            if item["action"] in {"Evidence requested", "Returned to analyst"}), None)
        view = proposal | {
            "reviewer": proposal.get("reviewer", data["actors"]["reviewer"]),
            "review_status": status, "evidence_gaps": gaps,
            "evidence_request": request, "archived_source": is_archived,
            "override_token": override_review_token(data, proposal, ticket, gaps),
            "publishable": bool(proposal.get("draft")) and not gaps and status == "awaiting_review",
        }
        proposals[proposal["id"]] = view
        linked[source] = {key: view[key] for key in (
            "id", "key", "reviewer", "review_status", "evidence_gaps", "evidence_request",
        )}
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
        if ticket.get("resolution"):
            proposal = linked.get((ticket["key"], ticket["resolution"]["id"]))
            if proposal:
                ticket = ticket | {"linked_proposal": proposal}
        if extra.get("ticket", {}).get("key") == ticket["key"]:
            extra["ticket"] = ticket
        tickets.append(ticket)
    if extra.get("proposal"):
        extra["proposal"] = proposals[extra["proposal"]["id"]]
    state = {key: value for key, value in data.items() if key not in {"generation", "counters", "archive"}}
    return {"state": state | {"tickets": tickets, "archived_tickets": list(archived.values()), "jira_settings": jira_settings(data),
                             "proposals": list(proposals.values())}, **extra}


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


def source_for(data, proposal):
    return next((ticket for ticket in (*data["tickets"], *archived_tickets(data))
                 if source_identity(ticket) == proposal_identity(proposal)), None)


def article_for(data, topic):
    if not topic or topic == "unknown":
        return None
    for proposal in data["proposals"]:
        revision = active_revision_for(proposal)
        if not revision or topic != revision.get("topic", proposal["topic"]):
            continue
        source = source_for(data, proposal)
        if not source:
            continue
        source_topic = explicit_topic(source["question"])
        if source_topic != "unknown" and source_topic != topic:
            continue
        return {"key": proposal["key"], "revision": revision["number"], "title": revision["title"]}, revision["steps"]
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
        "recognition": classification.get("recognition", "qwen"),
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
    if intent == "current_time":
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
        "suggestion": None, "replies": [], "employee_messages": [], "private_notes": [], "resolution": None,
        "flagged": False, "reference_article": None, "model_requests": [],
        "topic": topic, "application": app, "request_type": category,
    }
    data["tickets"].insert(0, ticket)
    return ticket


def record_resolution(data, ticket, body, resolution_id):
    kind = field(body, "kind", limit=32)
    chosen = field(body, "topic", required=False, limit=80)
    if kind not in RESOLUTION_KINDS:
        raise DemoError("Choose a valid resolution type.")
    steps = field(body, "steps", verbatim=True)
    source_topic = request_context(ticket["question"], ticket.get("slack_context", []), data)
    steps_topic = explicit_topic(steps)
    if steps_topic == "okta" and source_topic not in {"okta", "unknown"}:
        steps_topic = "unknown"
    topic = resolution_topic(chosen) if chosen else next(
        (value for value in (source_topic, steps_topic, ticket.get("topic")) if value and value != "unknown"), "unknown")
    for reported_topic in (source_topic, steps_topic):
        if reported_topic != "unknown" and topic != "unknown" and reported_topic != topic:
            raise DemoError("The selected application conflicts with the request or recorded steps. Review the source.", 409)
    application = application_name(topic, chosen if chosen and topic not in APPLICATIONS and topic != "unknown" else "")
    support_policy = kind == "support_policy"
    policy_basis = field(body, "policy_basis", required=False, limit=1000, verbatim=True) if support_policy else None
    confirmation = field(body, "confirmation", required=False, verbatim=True) if not support_policy else ""
    message_id = field(body, "confirmation_message_id", required=False, limit=128) if not support_policy else ""
    if message_id:
        message = next((m for m in ticket.get("employee_messages", [])
                        if m["id"] == message_id and m["kind"] == "confirmation"), None)
        if not message:
            raise DemoError("Choose a recorded employee confirmation on this ticket.", 409)
        if confirmation.strip() and confirmation != message["text"]:
            raise DemoError("Use the selected confirmation verbatim, or choose manual evidence.", 409)
        confirmation = message["text"]
    default_title = (f"{application} support policy" if support_policy and application
                     else proposal_title(topic, application, steps, ticket["title"]))
    resolution = {
        "id": resolution_id, "steps": steps, "confirmation": confirmation,
        "confirmation_message_id": message_id or None,
        "kind": kind, "topic": topic, "application": application, "by": data["actors"]["analyst"],
        "applicability": field(body, "applicability", required=False, limit=1000, verbatim=True),
        "title": field(body, "title", required=False, limit=180) or default_title,
        "at": stamp(),
    }
    if support_policy:
        resolution["policy_basis"] = policy_basis
    return resolution


def support_answer(thread, employee_message):
    for message in thread["messages"]:
        if message.get("in_reply_to") == employee_message["id"]:
            return message
    return None


HANDOFF_KINDS = {"handoff", "unavailable", "clarify"}


def support_messages(thread, through=None):
    for message in thread["messages"]:
        if message["author"] != "employee":
            continue
        reply = support_answer(thread, message)
        if not small_talk(message["text"]) and (not reply or reply["answer"]["kind"] != "info"):
            yield message
        if message["id"] == through:
            break


def answer_with_guide(data, classification, question, channel, decision):
    rule = decision.get("rule") if decision else None
    if rule:
        category = {"access": "access request", "technical": "technical problem"}.get(rule["request_type"])
        if classification.get("topic") in {None, "unknown"}:
            classification = classification | {
                "topic": resolution_topic(rule["service"]), "application": rule["service"],
            }
        if category:
            classification = classification | {"request_type": category}
            if category == "access request" and classification.get("intent") in {"clarify", "other"}:
                classification["intent"] = "access"
    answer = give_answer(data, classification, question, channel)
    if rule and channel == "jira":
        answer["routing"] = decision
    if not rule or answer["kind"] in {"info", "unavailable"}:
        return answer
    employee = decision.get("employee")
    if employee and (answer["kind"] != "article" or guide_intent(question) != "unspecified"):
        return answer | {
            "kind": "guide", "text": employee["text"], "routing": decision, "article": None,
            "match_status": "not_attempted", "reason": decision["detail"],
            "handoff_available": employee["kind"] == "notes" and rule["request_type"] == "access",
        }
    if answer["kind"] == "article":
        return answer
    if decision["reason_code"] == "request_type_unclear" and rule["provisioning_owner"] != rule["support_owner"]:
        return answer | {
            "kind": "clarify", "reason": "The request type needs clarification.",
            "text": f"Do you need access to {rule['service']}, or help using it?",
            "routing": decision, "match_status": "not_attempted",
        }
    if decision["status"] == "contact_only":
        text = decision["detail"]
        if channel == "slack" and rule["request_type"] == "access" and decision["contact"]["purpose"] == "support":
            text = f"The guide lists a support contact for {rule['service']}. Its provisioning owner field is blank."
        return answer | {"kind": "handoff", "text": text, "routing": decision}
    if decision["status"] == "matched":
        text = answer["text"]
        if channel == "slack" and rule["request_type"] == "access":
            text = f"The guide lists {decision['owner']} for access to {rule['service']}. I can route your request there."
        return answer | {"kind": "handoff", "text": text, "routing": decision}
    return answer


def resolution_review_reason(resolution, gaps):
    kind = resolution["kind"]
    if kind == "support_policy":
        return "The analyst recorded a support policy."
    if kind == "routing_only":
        return "The analyst recorded an assignment or contact without verified reusable steps."
    if kind == "permission":
        return "The analyst recorded a one-off permission grant."
    if kind == "article_miss":
        return "The analyst identified an existing article that failed to match the request."
    if kind == "unconfirmed":
        return "Employee success has not been recorded."
    if gaps:
        return "The analyst recorded reusable directions. Review the missing evidence."
    return "The employee confirmed a reusable resolution."


def find_or_create_proposal(data, ticket, trigger):
    resolution = ticket["resolution"]
    for current in data["proposals"]:
        if current["source_key"] == ticket["key"] and current["resolution_id"] == resolution["id"]:
            return current, False
    gaps = evidence_gaps(resolution)
    reason = resolution_review_reason(resolution, gaps)
    applicability = resolution.get("applicability", "")
    if trigger in {"timer", "manual"}:
        reason = "The review found this resolved ticket. " + reason
    else:
        reason = "An analyst flagged this resolution. " + reason
    key = next_key(data, "proposals", "KB")
    label = application_name(resolution["topic"], resolution.get("application", ""))
    title = resolution.get("title") or proposal_title(resolution["topic"], label, resolution["steps"], ticket["title"])
    proposal = {
        "id": key, "key": key, "source_key": ticket["key"], "resolution_id": resolution["id"],
        "title": title, "topic": resolution["topic"], "steps": resolution["steps"],
        "application": label, "search_terms": search_terms(resolution["topic"], label),
        "confirmation": resolution["confirmation"], "applicability": applicability, "reason": reason,
        "kind": resolution["kind"], "trigger": trigger, "status": "draft",
        "publishable": not gaps, "reference_article": ticket["reference_article"],
        "draft": {"title": title, "steps": resolution["steps"], "applicability": applicability},
        "active_revision": None, "revisions": [],
        "reviewer": data["actors"]["reviewer"], "review_status": "awaiting_review",
        "review_history": [{
            "action": "Assigned to reviewer",
            "by": {"flag": data["actors"]["analyst"], "manual": data["actors"]["reviewer"], "timer": "Scheduled review"}[trigger],
            "at": stamp(), "detail": f"{data['actors']['reviewer']} received this proposal in the local review queue.",
        }],
    }
    data["proposals"].insert(0, proposal)
    return proposal, True


def run_review(data, trigger):
    result = {
        "trigger": trigger, "at": stamp(), "created": 0, "already_present": 0, "eligible": 0,
        "inspected": 0, "needs_evidence": 0, "skipped_by_kind": {},
    }
    for ticket in data["tickets"]:
        resolution = ticket["resolution"]
        if ticket["status"] != "resolved" or not resolution or is_shipped_fixture(ticket):
            continue
        result["inspected"] += 1
        kind = resolution["kind"]
        if kind not in REVIEWABLE_KINDS:
            skipped = result["skipped_by_kind"]
            skipped[kind] = skipped.get(kind, 0) + 1
            continue
        result["eligible"] += 1
        proposal, created = find_or_create_proposal(data, ticket, trigger)
        result["created" if created else "already_present"] += 1
        if created and not proposal["publishable"]:
            result["needs_evidence"] += 1
    schedule = data["schedule"]
    schedule["last_run"] = result
    if trigger == "timer":
        schedule["next_at"] = stamp(now() + timedelta(seconds=schedule["interval_seconds"]))
    return result


def jira_request_context(ticket):
    context = [ticket["request_context_text"]] if ticket.get("request_context_text") else []
    followups = [message["text"] for message in ticket.get("employee_messages", []) if message["kind"] == "follow_up"]
    if followups:
        return followups[-1], [*context, ticket["question"], *followups[:-1]]
    return ticket["question"], context


def employee_safe_draft(answer):
    if answer["kind"] in {"article", "guide"}:
        return answer["text"]
    routing = answer.get("routing") or {}
    rule = routing.get("rule")
    if rule and routing["status"] == "matched":
        team, service = routing["owner"], rule["service"]
        purpose = "access to" if rule["request_type"] == "access" else "support for"
        return f"The Ticket Assignment Guide lists {team} as the team that handles {purpose} {service}."
    if rule and routing["status"] == "contact_only":
        contact = routing.get("contact")
        if contact:
            return f"The guide lists {contact['text']} as a {contact['purpose']} contact for {rule['service']}."
    return None


def existing_event(records, event, text, *, kind=None):
    found = next((record for record in records if record.get("event_id") == event), None)
    if found and (found["text"] != text or kind is not None and found.get("kind") != kind):
        raise DemoError("This conversation action already recorded different content.", 409)
    return found


class Demo:
    def __init__(self, store, dottie, router=None, *, knowledge=None):
        self.store = store
        self.dottie = dottie
        self.router = router
        self.knowledge = knowledge
        self.wake_review = Event()
        self.wake_jira = Event()
        self.stopping = Event()
        self.consult_lock = Lock()
        self.consults = set()

    def state(self):
        return public(self.store.read())["state"]

    def sheet_answer(self, classification, question, channel, decision, generation):
        if not self.knowledge:
            return None, None
        data = self.store.read()
        assert_generation(data, generation)
        preview = answer_with_guide(data, classification, question, channel, decision)
        citation = preview["article"]
        row = approved_row(data, citation) if citation else None
        return (citation, self.knowledge.lookup(row)) if row else (None, None)

    def apply_knowledge_source(self, answer, lookup):
        if not answer["article"]:
            return
        citation, result = lookup
        if result and answer["article"] == citation:
            if result["source"] == "google_sheet":
                answer["text"] = result["text"]
            answer["knowledge_source"] = {key: value for key, value in result.items() if key != "text"}
        elif self.knowledge:
            answer["knowledge_source"] = {
                "source": "sqlite", "detail": "The active revision changed during lookup.",
            }

    def classify(self, question, history):
        intent = small_talk(question)
        if intent:
            return {"intent": intent, "model_status": "not_needed", "recognition": "direct"}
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
        elif intent == "current_time":
            topic, app = "unknown", ""
        elif topic == "claude" and normalized(question) in {"i need claude", "need claude", "claude"}:
            intent = "clarify"
        elif (topic == "aam" and question.strip().startswith("(")
              and request_type(question, history, "") == "access request"):
            intent = "access"
        elif (topic != "unknown" and intent in {"clarify", "other"}
              and request_type(question, [], "") == "access request"):
            intent = "access"
        elif intent == "directions" and topic == "unknown" and classification["topic"] in APPLICATIONS:
            intent = "clarify"
        # The same constrained intent and scope gate is shared by Jira and Slack.
        # A topic named in model output requires evidence in employee text.
        return classification | {
            "raw_model_topic": classification["topic"], "raw_model_intent": classification["intent"],
            "intent": intent, "topic": topic, "application": app, "model_status": "completed",
            "request_type": request_type(question, history, intent) if intent != "current_time" else "general inquiry",
            "recognition": "qwen",
        }

    def routing(self, messages, application, category, *, intent="unspecified"):
        if self.router:
            result = self.router.decide(messages, application, category, intent=intent)
            if result["source"] == "snapshot":
                return result | {"source_label": f"Local guide snapshot · v{result['source_version']}"}
            return result
        return {
            "status": "unavailable", "owner": ROUTING["owner"], "rule": None, "at": stamp(),
            "detail": "The routing guide is unavailable in this instance. Demo Service Desk is the simulated fallback.",
        }

    def routing_preview(self, classification, context):
        category = classification.get("request_type")
        if classification["intent"] in {"greeting", "current_time"}:
            return None
        latest = context[-1]
        # A bare request naming a service does not establish an access or support purpose.
        if normalized(latest).startswith(("i need ", "i want ", "need ")) and request_type(latest, [], "") == "general inquiry":
            category = "general inquiry"
        return self.routing(context, classification.get("application", ""), category, intent=guide_intent(latest))

    def start_background(self):
        Thread(target=self.review_loop, name="knowledge-review", daemon=True).start()
        Thread(target=self.automatic_jira_loop, name="automatic-jira-consultation", daemon=True).start()

    def stop(self):
        self.stopping.set()
        self.wake_review.set()
        self.wake_jira.set()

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

    def automatic_jira_loop(self):
        while not self.stopping.is_set():
            self.wake_jira.clear()
            data = self.store.read()
            job = next((ticket for ticket in reversed(data["tickets"])
                        if (ticket.get("dottie_automation") or {}).get("status") == "queued"), None)
            if not job:
                self.wake_jira.wait(60)
                continue
            generation = data["generation"]
            key, event = job["key"], job["dottie_automation"]["event_id"]
            try:
                if job["status"] == "open":
                    self.consult_jira(key, event, automatic_generation=generation)
                else:
                    self.finish_automatic_job(generation, key, event, "cancelled")
            except DemoError:
                self.finish_automatic_job(generation, key, event, "cancelled")
            except Exception:
                LOG.exception("Automatic Dottie consultation failed for a local ticket")
                self.finish_automatic_job(generation, key, event, "failed")

    def finish_automatic_job(self, generation, key, event, status):
        with self.store.edit() as data:
            if data["generation"] != generation:
                return
            ticket = next((item for item in data["tickets"] if item["key"] == key), None)
            automation = (ticket or {}).get("dottie_automation") or {}
            if automation.get("event_id") == event and automation.get("status") == "queued":
                automation.update(status=status, finished_at=stamp())

    def jira_set_settings(self, body):
        enabled = body.get("auto_dottie")
        if type(enabled) is not bool:
            raise DemoError("Choose whether new Jira requests should consult Dottie automatically.")
        with self.store.edit() as data:
            data.setdefault("jira_settings", {})["auto_dottie"] = enabled
            return public(data)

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
        history = [msg["text"] for msg in support_messages(thread, employee["id"]) if msg["id"] != employee["id"]]
        classification = self.classify(employee["text"], history)
        decision = self.routing_preview(classification, [*history[-3:], employee["text"]])
        lookup = self.sheet_answer(classification, employee["text"], "slack", decision, generation)
        with self.store.edit() as data:
            assert_generation(data, generation)
            thread = entry(data, "slack_threads", thread["id"], "id")
            previous = support_answer(thread, employee)
            if previous and (not retry or previous["answer"]["kind"] != "unavailable"):
                return public(data, thread=thread)
            answer = answer_with_guide(data, classification, employee["text"], "slack", decision)
            self.apply_knowledge_source(answer, lookup)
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
        message_id = field(body, "message_id", required=False, limit=128)
        candidates = []
        for message in support_messages(thread):
            reply = support_answer(thread, message)
            if reply and (reply["answer"]["kind"] in HANDOFF_KINDS or reply["answer"].get("handoff_available")):
                candidates.append((message, reply["answer"]))
        target = next((item for item in reversed(candidates) if not message_id or item[0]["id"] == message_id), None)
        if not target:
            raise DemoError("Choose Get IT help on the support request you want to hand off.")
        current, answer = target
        key = thread["ticket_key"]
        existing = entry(snapshot, "tickets", key) if key else None
        context = list(support_messages(thread, current["id"]))
        if existing and (existing["status"] == "resolved" or
                         existing.get("slack_event_id") not in {msg["id"] for msg in context[:-1]}):
            return public(snapshot, ticket=existing)
        messages = [message["text"] for message in context]
        topic = answer.get("topic") or request_context(current["text"], messages[:-1], snapshot)
        application = answer.get("application") or application_name(topic)
        category = answer.get("request_type") or request_type(current["text"], messages[:-1], answer.get("intent"))
        decision = self.routing(messages, application, category)
        owner = decision["owner"] or ROUTING["owner"]
        with self.store.edit() as data:
            assert_generation(data, snapshot["generation"])
            thread = entry(data, "slack_threads", thread_id, "id")
            selected = next((message for message in thread["messages"] if message["id"] == current["id"]), None)
            if not selected or (support_answer(thread, selected) or {}).get("answer") != answer:
                raise DemoError("The selected request changed. Review the thread and retry its handoff.", 409)
            key = thread["ticket_key"]
            reason = " ".join(dict.fromkeys(part for part in (answer["reason"], decision["detail"]) if part))
            if key:
                ticket = entry(data, "tickets", key)
                if ticket["status"] == "resolved" or ticket.get("slack_event_id") not in {msg["id"] for msg in context[:-1]}:
                    return public(data, ticket=ticket)
                if ticket["owner"] != owner:
                    ticket["history"].append(assignment(ticket["owner"], owner, reason, stamp()))
            else:
                ticket = new_ticket(data, messages[0], "slack", owner, DOTTIE, reason, topic, category)
                thread["ticket_key"] = ticket["key"]
            attempted = answer["attempted_step"] or (current["text"] if answer["kind"] == "unavailable" else "")
            ticket.update(
                attempted_steps=attempted or ticket["attempted_steps"], reason=reason,
                reference_article=next((m["answer"]["article"] for m in reversed(thread["messages"])
                                        if m.get("in_reply_to") in {item["id"] for item in context} and m["answer"]["article"]), None),
                slack_context=messages, slack_event_id=current["id"], latest_question=current["text"],
                slack_event_ids=[*ticket.get("slack_event_ids", []), current["id"]],
                routing=decision, owner=owner, topic=topic, application=application, request_type=category,
                title=ticket_title(ticket["question"], application, category),
            )
            return public(data, ticket=ticket)

    def jira_create(self, body):
        question = field(body, "text", verbatim=True)
        context = field(body, "context", required=False, verbatim=True)
        event = field(body, "event_id", limit=128)
        with self.store.edit() as data:
            ticket = next((ticket for ticket in data["tickets"] if ticket.get("event_id") == event), None)
            if ticket:
                if ticket["question"] != question or ticket.get("request_context_text", "") != context:
                    raise DemoError("This Jira request already has different details.", 409)
            else:
                history = [context] if context else []
                topic = request_context(question, history, data)
                ticket = new_ticket(data, question, "jira", JIRA_INTAKE, None, "Request received by simulated Jira intake.",
                                    topic, request_type(question, history, ""))
                ticket["event_id"] = event
                ticket["request_context_text"] = context
                ticket["jira_response"] = {"text": JIRA_INTAKE_TEXT, "at": ticket["created_at"], "simulated": True}
                if jira_settings(data)["auto_dottie"]:
                    ticket["dottie_automation"] = {"event_id": uuid4().hex, "status": "queued", "queued_at": stamp()}
            result = public(data, ticket=ticket)
        if (ticket.get("dottie_automation") or {}).get("status") == "queued":
            self.wake_jira.set()
        return result

    def jira_ask(self, body):
        key = field(body, "key", limit=32)
        event = field(body, "event_id", required=False, limit=128)
        return self.consult_jira(key, event)

    def consult_jira(self, key, event, *, automatic_generation=None):
        with self.consult_lock:
            data = self.store.read()
            if automatic_generation is not None:
                assert_generation(data, automatic_generation)
            ticket = entry(data, "tickets", key)
            if ticket["origin"] != "jira" or ticket["status"] != "open":
                raise DemoError("Open a Jira-originated request to consult Dottie.", 409)
            automation = ticket.get("dottie_automation") or {}
            if automatic_generation is not None:
                if automation.get("event_id") != event or automation.get("status") != "queued":
                    return public(data, ticket=ticket)
            elif automation.get("status") == "queued":
                return public(data, ticket=ticket, pending=True)
            if event and any(request.get("event_id") == event for request in ticket.get("model_requests", [])):
                return public(data, ticket=ticket)
            consultation = (data["generation"], key)
            if consultation in self.consults:
                return public(data, ticket=ticket, pending=True)
            self.consults.add(consultation)
        try:
            return self.answer_jira(ticket, data["generation"], event, automatic=automatic_generation is not None)
        finally:
            with self.consult_lock:
                self.consults.discard(consultation)

    def answer_jira(self, ticket, generation, event, *, automatic=False):
        started = stamp()
        question, history = jira_request_context(ticket)
        classification = self.classify(question, history)
        decision = self.routing_preview(classification, [*history, question])
        lookup = self.sheet_answer(classification, question, "jira", decision, generation)
        with self.store.edit() as data:
            assert_generation(data, generation)
            ticket = entry(data, "tickets", ticket["key"])
            answer = answer_with_guide(data, classification, question, "jira", decision)
            self.apply_knowledge_source(answer, lookup)
            answer["employee_draft"] = employee_safe_draft(answer)
            answer.update(
                consulted_at=started, consulted_by=JIRA_INTAKE if automatic else data["actors"]["analyst"],
                consultation_mode="automatic" if automatic else "manual",
            )
            if event:
                answer["event_id"] = event
            ticket["suggestion"] = answer
            ticket.setdefault("model_requests", []).append(answer)
            if automatic:
                ticket["dottie_automation"].update(status="completed", finished_at=stamp())
            return public(data, ticket=ticket)

    def jira_assign(self, body):
        snapshot = self.store.read()
        key = field(body, "key", limit=32)
        ticket = entry(snapshot, "tickets", key)
        intake = {JIRA_INTAKE, DOTTIE}
        if ticket["owner"] not in intake or ticket["status"] != "open":
            return public(snapshot, ticket=ticket)
        suggestion = ticket.get("suggestion") or {}
        topic = suggestion.get("topic") or ticket.get("topic") or explicit_topic(ticket["question"])
        application = suggestion.get("application") or ticket.get("application") or application_name(topic)
        question, context = jira_request_context(ticket)
        category = request_type(question, context, suggestion.get("intent") or "")
        decision = self.routing([*context, question], application, category)
        owner = decision["owner"] or ROUTING["owner"]
        expected_owner = field(body, "expected_owner", required=False, limit=180)
        if expected_owner and (decision["status"] != "matched" or decision["owner"] != expected_owner):
            raise DemoError("The matched owner changed. Review the latest routing facts before assigning.", 409)
        with self.store.edit() as data:
            assert_generation(data, snapshot["generation"])
            ticket = entry(data, "tickets", key)
            if ticket["owner"] in intake and ticket["status"] == "open":
                reason = field(body, "reason", required=False) or suggestion.get("reason") or "Analyst requested a guide handoff."
                reason = f"{reason} {decision['detail']}"
                ticket["history"].append(assignment(ticket["owner"], owner, reason, stamp()))
                ticket.update(owner=owner, reason=reason, routing=decision, topic=topic, application=application,
                              request_type=category,
                              attempted_steps=suggestion.get("attempted_step") or ticket["attempted_steps"],
                              reference_article=suggestion.get("article") or ticket.get("reference_article"))
                if decision["status"] == "matched":
                    ticket["employee_route_draft"] = f"I’ve routed your ticket to {owner} for {decision['rule']['service']}."
            return public(data, ticket=ticket)

    def jira_send(self, body):
        if "text" in body:
            return self.jira_send_edited(body)
        source = field(body, "source", required=False, limit=12) or "dottie"
        if source not in {"dottie", "jira"}:
            raise DemoError("Choose which private reply to send.")
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            if ticket["status"] != "open" or ticket["origin"] != "jira":
                raise DemoError("Choose an open Jira request to send a reply.", 409)
            suggestion = ticket.get("jira_response") if source == "jira" else ticket.get("suggestion")
            if not suggestion or (source == "dottie" and suggestion["kind"] not in {"article", "guide"}):
                raise DemoError("This source has no employee reply available to send.", 409)
            article = suggestion.get("article")
            if article:
                approved = article_for(data, suggestion["topic"])
                if not approved or approved[0] != article:
                    raise DemoError("This revision has changed. Consult Dottie again before sending.", 409)
            if not any(reply.get("article") == article and reply["text"] == suggestion["text"] for reply in ticket["replies"]):
                ticket["replies"].append({
                    "text": suggestion["text"], "article": article, "source": source,
                    "at": stamp(), "suggestion_at": suggestion.get("classified_at") or suggestion["at"],
                })
            return public(data, ticket=ticket)

    def jira_send_edited(self, body):
        text = field(body, "text", verbatim=True)
        event = field(body, "event_id", limit=128)
        suggestion_id = field(body, "suggestion_id", required=False, limit=128)
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            if ticket["origin"] != "jira":
                raise DemoError("Reply in the original Slack thread for this request.", 409)
            if existing_event(ticket["replies"], event, text):
                return public(data, ticket=ticket)
            if ticket["status"] != "open":
                raise DemoError("Choose an open Jira request to send a reply.", 409)
            suggestion = ticket.get("suggestion") or {}
            article = None
            if suggestion_id and suggestion.get("request_id") == suggestion_id and text == suggestion.get("text"):
                article = suggestion.get("article")
                if article:
                    approved = article_for(data, suggestion["topic"])
                    if not approved or approved[0] != article:
                        raise DemoError("This revision has changed. Consult Dottie again before sending it.", 409)
            ticket["replies"].append({
                "id": uuid4().hex, "event_id": event, "text": text, "article": article,
                "source": "analyst", "at": stamp(), "by": data["actors"]["analyst"],
            })
            return public(data, ticket=ticket)

    def jira_employee(self, body):
        text = field(body, "text", verbatim=True)
        event = field(body, "event_id", limit=128)
        kind = field(body, "kind", limit=20)
        if kind not in {"follow_up", "confirmation"}:
            raise DemoError("Select employee follow-up or confirmation.")
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            if ticket["origin"] != "jira":
                raise DemoError("Use the original Slack thread for this request.", 409)
            messages = ticket.setdefault("employee_messages", [])
            if not existing_event(messages, event, text, kind=kind):
                messages.append({"id": uuid4().hex, "event_id": event, "text": text, "kind": kind, "at": stamp()})
            return public(data, ticket=ticket)

    def jira_resolve(self, body):
        flag = body.get("flag", False)
        if type(flag) is not bool:
            raise DemoError("Choose resolve or resolve and flag.")
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            if ticket["status"] == "resolved":
                raise DemoError("This ticket already has a recorded resolution.", 409)
            resolution = record_resolution(data, ticket, body, uuid4().hex)
            ticket.update(resolution=resolution, topic=resolution["topic"], application=resolution["application"])
            if resolution["kind"] == "article_miss" and not ticket["reference_article"]:
                active = article_for(data, resolution["topic"])
                if active:
                    ticket["reference_article"] = active[0]
            ticket["status"] = "resolved"
            if flag:
                proposal, _ = find_or_create_proposal(data, ticket, "flag")
                ticket["flagged"] = True
                return public(data, ticket=ticket, proposal=proposal)
            return public(data, ticket=ticket)

    def jira_flag(self, body):
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            if ticket["status"] != "resolved" or not ticket["resolution"]:
                raise DemoError("Record a resolution before flagging this ticket.", 409)
            proposal, _ = find_or_create_proposal(data, ticket, "flag")
            ticket["flagged"] = True
            return public(data, ticket=ticket, proposal=proposal)

    def jira_resubmit(self, body):
        with self.store.edit() as data:
            ticket = entry(data, "tickets", field(body, "key", limit=32))
            proposal = entry(data, "proposals", field(body, "proposal_id", limit=32), "id")
            status = review_status(proposal)
            needs_source_evidence = any(gap["code"] != "draft_steps" for gap in
                                        evidence_gaps(ticket.get("resolution"), proposal.get("draft")))
            can_resubmit = status in WAITING_FOR_ANALYST or (status == "awaiting_review" and needs_source_evidence)
            if (ticket["status"] != "resolved" or source_for(data, proposal) is not ticket
                    or not can_resubmit or not proposal.get("draft")):
                raise DemoError("Open evidence on the resolved ticket linked to a pending proposal.", 409)
            previous = ticket["resolution"]
            resolution = record_resolution(data, ticket, body, previous["id"])
            active = active_revision_for(proposal)
            if active and active.get("topic", proposal["topic"]) not in {"unknown", resolution["topic"]}:
                raise DemoError("A published article keeps its application scope. Submit a separate fix for another application.", 409)
            baseline = {key: proposal[key] for key in ("title", "steps", "applicability")}
            updated = {key: resolution[key] for key in baseline}
            draft = {key: updated[key] if proposal["draft"][key] == baseline[key] else proposal["draft"][key]
                     for key in baseline}
            ticket.setdefault("resolution_history", []).append(previous)
            ticket.update(resolution=resolution, topic=resolution["topic"], application=resolution["application"])
            proposal["review_history"].append({
                "action": "Evidence resubmitted", "by": data["actors"]["analyst"], "at": resolution["at"],
                "detail": "The analyst updated the linked resolution and returned the same proposal to the reviewer.",
                "draft": proposal["draft"], "updated_draft": draft,
            })
            proposal.update(
                updated, draft=draft, review_status="awaiting_review", topic=resolution["topic"],
                application=resolution["application"], search_terms=search_terms(resolution["topic"], resolution["application"]),
                confirmation=resolution["confirmation"], kind=resolution["kind"],
            )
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
            earlier = proposal.get("draft")
            proposal["draft"] = {
                "title": field(body, "title", limit=180, verbatim=True),
                "steps": field(body, "steps", verbatim=True),
                "applicability": field(body, "applicability", limit=1000, verbatim=True),
            }
            if proposal["active_revision"] is None:
                proposal["status"] = "draft"
            if review_status(proposal) not in WAITING_FOR_ANALYST:
                proposal["review_status"] = "awaiting_review"
            if proposal["draft"] != earlier:
                proposal["review_history"].append({
                    "action": "Draft edited", "by": data["actors"]["reviewer"], "at": stamp(),
                    "draft": earlier, "updated_draft": proposal["draft"],
                })
            return public(data, proposal=proposal)

    def review_request_evidence(self, body):
        action = field(body, "action", required=False, limit=40) or "request_evidence"
        actions = {"request_evidence": ("needs_evidence", "Evidence requested"),
                   "return_to_analyst": ("returned_to_analyst", "Returned to analyst")}
        if action not in actions:
            raise DemoError("Choose a reviewer action.")
        with self.store.edit() as data:
            proposal = entry(data, "proposals", field(body, "id", limit=32), "id")
            source = source_for(data, proposal)
            if not proposal.get("draft") or not source or review_status(proposal) != "awaiting_review":
                raise DemoError("Choose a draft awaiting review with a linked source resolution.", 409)
            if not any(source is ticket for ticket in data["tickets"]):
                raise DemoError("This source is archived. The reviewer can still edit the pending draft.", 409)
            status, label = actions[action]
            gaps = evidence_gaps(source["resolution"], proposal["draft"])
            detail = field(body, "detail", required=False, limit=1000)
            if not detail:
                detail = "Please add: " + ", ".join(gap["label"] for gap in gaps) + "." if gaps else "Please review and resubmit the source evidence."
            proposal.update(review_status=status, reviewer=data["actors"]["reviewer"])
            proposal["review_history"].append({
                "action": label, "by": data["actors"]["reviewer"], "at": stamp(), "detail": detail,
                "evidence_gaps": gaps,
            })
            return public(data, proposal=proposal, ticket=source)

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
            proposal["review_status"] = "rejected" if proposal["active_revision"] is None else "approved"
            return public(data, proposal=proposal)

    def review_approve(self, body):
        return self.publish_review(body)

    def review_approve_with_gaps(self, body):
        return self.publish_review(body, override_token=field(body, "override_token", limit=64))

    def publish_review(self, body, *, override_token=None):
        with self.store.edit() as data:
            proposal = entry(data, "proposals", field(body, "id", limit=32), "id")
            source = source_for(data, proposal)
            archived = source is not None and not any(source is ticket for ticket in data["tickets"])
            gaps = proposal_gaps(proposal, source, archived=archived)
            if override_token is not None:
                token = override_review_token(data, proposal, source, gaps)
                if token is None or token != override_token:
                    raise DemoError("The draft or evidence changed. Reopen publication with gaps to review it again.", 409)
            else:
                if not proposal["draft"] or review_status(proposal) != "awaiting_review":
                    raise DemoError("Publishing requires a draft awaiting reviewer approval.", 409)
                if gaps:
                    raise DemoError("Approval needs " + ", ".join(gap["label"].lower() for gap in gaps) + ".", 409)
            existing = article_for(data, proposal["topic"])
            if existing and existing[0]["key"] != proposal["key"]:
                raise DemoError("This topic already has an active article. Edit it to publish a new revision.", 409)
            number = len(proposal["revisions"]) + 1
            approved_at = stamp()
            if proposal["active_revision"] is not None:
                previous = proposal["revisions"][proposal["active_revision"] - 1]
                previous["superseded_at"] = approved_at
            reviewer = data["actors"]["reviewer"]
            revision = proposal["draft"] | {
                "number": number, "approved_by": reviewer, "approved_at": approved_at,
                "retired_at": None, "topic": proposal["topic"],
                "search_terms": proposal.get("search_terms", []), "kind": proposal["kind"],
            }
            if proposal["kind"] == "support_policy":
                revision["policy_basis"] = source["resolution"].get("policy_basis", "")
            decision = {
                "action": "Approved and published", "by": reviewer, "at": approved_at,
                "detail": f"Published revision {number}.",
            }
            if override_token is not None:
                revision["approval_override"] = {"evidence_gaps": gaps}
                decision.update(action="Approved and published with gaps", evidence_gaps=gaps,
                                detail=f"Published revision {number} with recorded evidence gaps.")
            proposal["revisions"].append(revision)
            proposal["review_history"].append(decision)
            proposal.update(active_revision=number, draft=None, status="published", review_status="approved")
            result = public(data, proposal=proposal)
            row = approved_row(data, {"key": proposal["key"], "revision": number}) if self.knowledge else None
        if row:
            sheet = self.knowledge.lookup(row)
            result["knowledge_sync"] = {key: value for key, value in sheet.items() if key != "text"}
        return result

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
            proposal.update(active_revision=None, draft=None, status="retired", review_status="retired")
            return public(data, proposal=proposal)

    def reset(self, body):
        self.store.backup()
        with self.store.edit() as data:
            settings = jira_settings(data)
            data.clear()
            data.update(seed(self.store.start_paused))
            data["jira_settings"] = settings
            result = public(data)
        self.wake_review.set()
        return result
