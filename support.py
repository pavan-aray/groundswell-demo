"""Application scope, conversation context, and support record titles."""

import re
import unicodedata


GROUNDSWELL = "groundswell_access"
APPLICATIONS = {
    GROUNDSWELL: ("Groundswell", "employee donation matching", "matching gifts"),
    "claude": ("Claude", "Claude AI", "Anthropic Claude"),
    "aam": ("AAM", "Media Intelligence Center"),
}
GIVING = re.compile(r"\b(?:donat\w*|charit\w*|giving|gift\w*|non[ -]?profit\w*)\b", re.I)
MATCH = re.compile(r"\b(?:match\w*|contribut\w*|employer|portal|app)\b", re.I)
APPROVAL = re.compile(r"\b(?:manager|supervisor)\b.{0,90}\bapprov\w*|\bapprov\w*.{0,90}\b(?:manager|supervisor)\b", re.I | re.S)
ACCESS_REQUEST = re.compile(r"\b(?:need|request|grant|get|obtain|enable|provide|require)\b.{0,60}\baccess\b|\baccess\s+request\b", re.I)
FAILED_STEP = re.compile(r"\b(?:don['’]?t see|can['’]?t see|not showing|access denied|error|fails? to|won['’]?t open)\b", re.I)
SUPPORT_REQUEST = re.compile(r"\b(?:support|troubleshoot\w*|technical help|help (?:using|with))\b", re.I)
CONTACT_QUERY = re.compile(
    r"\b(?:who|whom|how|what|which)\b.{0,100}\b(?:contact|reach out to|ask)\b"
    r"|\b(?:contact (?:details|information)|need a contact)\b",
    re.I,
)
INFORMATION_QUERY = re.compile(
    r"\b(?:tell me .*about|what (?:do you know|can you tell me) about|"
    r"(?:all|more|general) information (?:on|about|for))\b",
    re.I,
)


def normalized(text):
    return " ".join(re.findall(r"[\w]+", unicodedata.normalize("NFKC", text).casefold()))


def terms_in(text, term):
    term = normalized(term)
    return bool(term) and f" {term} " in f" {normalized(text)} "


def exact_topics(text, scopes):
    return {topic for topic, aliases in scopes.items() if any(terms_in(text, alias) for alias in aliases)}


def implicit_topic(text):
    if GIVING.search(text) and MATCH.search(text):
        return GROUNDSWELL
    if terms_in(text, "Okta"):
        return "okta"
    return "unknown"


def explicit_topic(text):
    found = exact_topics(text, APPLICATIONS)
    if found:
        return next(iter(found)) if len(found) == 1 else "unknown"
    return implicit_topic(text)


def application_name(topic, fallback=""):
    if topic in APPLICATIONS:
        return APPLICATIONS[topic][0]
    return fallback or (topic.replace("_", " ").title() if topic and topic != "unknown" else "")


def resolution_topic(scope):
    key = normalized(scope).replace(" ", "_")
    if key in APPLICATIONS or key in {"", "unknown", "auto"}:
        return key if key in APPLICATIONS else "unknown"
    alias = next((topic for topic, aliases in APPLICATIONS.items()
                  if any(normalized(scope) == normalized(name) for name in aliases)), None)
    return alias or key


def search_terms(topic, label):
    return list(APPLICATIONS.get(topic, (label,))) if label else []


def active_revision_for(proposal):
    number = proposal["active_revision"]
    return next((revision for revision in proposal["revisions"]
                 if revision["number"] == number and revision["retired_at"] is None), None)


def request_context(question, history, data=None):
    data = data or {}
    approved = {}
    for proposal in data.get("proposals", ()):
        revision = active_revision_for(proposal)
        if revision:
            topic = revision.get("topic", proposal["topic"])
            if topic and topic != "unknown":
                approved.setdefault(topic, set()).update(revision.get("search_terms", ()))

    # A ticket can identify its service during handoff. Only a published
    # revision contributes approved aliases, and draft text is never searched.
    provisional = {}
    for ticket in data.get("tickets", ()):
        topic, label = ticket.get("topic"), ticket.get("application")
        if topic and topic != "unknown" and label:
            provisional.setdefault(topic, set()).add(label)

    for text in (question, *reversed(history[-3:])):
        matches = exact_topics(text, APPLICATIONS) | exact_topics(text, approved)
        if not matches:
            matches = exact_topics(text, provisional)
        if matches:
            return next(iter(matches)) if len(matches) == 1 else "unknown"
        topic = implicit_topic(text)
        if topic != "unknown":
            return topic
    return "unknown"


def small_talk(text):
    phrase = normalized(text.replace("’", "'"))
    if re.fullmatch(r"(?:hi|hello|hey)(?: there| dottie)?", phrase):
        return "greeting"
    if re.fullmatch(r"(?:what(?:s| s| is) (?:the )?time(?: now)?|what time is it(?: now)?|current time|time now)", phrase):
        return "current_time"
    return ""


def request_type(question, history, intent):
    if intent == "blocked" or FAILED_STEP.search(question):
        return "technical problem"
    if ACCESS_REQUEST.search(question):
        return "access request"
    if SUPPORT_REQUEST.search(question):
        return "technical problem"
    if intent == "access":
        return "access request"
    if intent == "directions":
        return "directions"
    for earlier in reversed(history[-3:]):
        previous = request_type(earlier, [], "")
        if previous != "general inquiry":
            return previous
    return "general inquiry"


def guide_intent(question):
    phrase = normalized(question)
    if CONTACT_QUERY.search(phrase):
        if "support" in phrase.split():
            return "support_contact"
        if "access" in phrase.split():
            return "access_contact"
        return "contact"
    if INFORMATION_QUERY.search(phrase):
        return "information"
    return "unspecified"


def ticket_title(question, application="", category=""):
    if application:
        return {
            "access request": f"Request {application} access",
            "technical problem": f"Troubleshoot {application}",
            "directions": f"Find {application}",
        }.get(category, f"{application} support request")
    title = " ".join(question.split())
    return (title[:1].upper() + title[1:])[:110] or "Support request"


def proposal_title(topic, label, steps, source_title):
    if label and APPROVAL.search(steps):
        return f"Request manager approval for {label} access"
    if topic == GROUNDSWELL:
        return "Access Groundswell for donation matching"
    if label:
        return f"Access {label}"
    line = next((line.strip() for line in steps.splitlines() if line.strip()), source_title)
    return ticket_title(line)
