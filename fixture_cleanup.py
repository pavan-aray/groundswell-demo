"""Retire the shipped demo fixture while keeping authored evidence and revisions."""

from copy import deepcopy

from fixtures import ACTORS, SHIPPED_REPLAY_TICKET


REPLAY_RESOLUTION = SHIPPED_REPLAY_TICKET["resolution"]
REPLAY_ID = REPLAY_RESOLUTION["id"]
REPLAY_TITLE = "Access Groundswell for donation matching"
REPLAY_SCOPES = {
    REPLAY_RESOLUTION["applicability"],
    "Employees seeking help with Groundswell.",
    "Employees looking for Groundswell or donation matching in Okta.",
}
GENERATED_REASONS = {
    prefix + evidence
    for prefix in (
        "The review found a resolution after transfer from Dottie. ",
        "The review found a resolution after Dottie handed this ticket to an analyst. ",
        "The review found a verified resolution on this ticket. ",
        "An analyst flagged this resolution. ",
    )
    for evidence in (
        "The employee confirmed a reusable resolution.",
        "The employee confirmed a reusable access path.",
    )
}
GENERATED_PROPOSAL_FIELDS = {
    "id", "key", "source_key", "resolution_id", "title", "topic", "steps", "application",
    "search_terms", "confirmation", "applicability", "reason", "kind", "trigger", "status",
    "publishable", "reference_article", "draft", "active_revision", "revisions", "reviewer",
    "review_status", "review_history",
}


def resolution_id(ticket):
    resolution = ticket.get("resolution")
    return resolution.get("id") if isinstance(resolution, dict) else None


def is_shipped_fixture(ticket):
    """Recognize the retired source by resolution identity and original metadata."""
    original = SHIPPED_REPLAY_TICKET
    identities = {resolution_id(ticket)}
    identities.update(item.get("id") for item in (ticket.get("resolution_history") or []) if isinstance(item, dict))
    if (REPLAY_ID not in identities or not isinstance(ticket.get("key"), str) or not ticket["key"]
            or any(ticket.get(field) != original[field] for field in ("origin", "requester", "created_at"))):
        return False
    history = original["history"]
    return ((ticket.get("history") or [])[:len(history)] == history
            or (ticket.get("question"), ticket.get("title")) == (original["question"], original["title"]))


def pristine_source(ticket):
    expected = deepcopy(SHIPPED_REPLAY_TICKET)
    expected["key"] = ticket["key"]
    if "applicability" not in (ticket.get("resolution") or {}):
        expected["resolution"].pop("applicability")
    return (ticket | {"flagged": False}) == expected


def generated_review_history(proposal):
    history = proposal.get("review_history", [])
    if history == []:
        return True
    if not isinstance(history, list) or len(history) != 1 or not isinstance(history[0], dict):
        return False
    assignment = history[0]
    reviewer = ACTORS["reviewer"]
    creator = {"flag": ACTORS["analyst"], "manual": reviewer, "timer": "Scheduled review"}
    return assignment == {
        "action": "Assigned to reviewer", "by": creator[proposal["trigger"]],
        "at": assignment.get("at"), "detail": f"{reviewer} received this proposal in the local review queue.",
    } and bool(assignment.get("at"))


def untouched_generated_proposal(proposal):
    """Only discard drafts that still match the retired generated baseline."""
    scope = proposal.get("applicability")
    return (
        set(proposal) <= GENERATED_PROPOSAL_FIELDS
        and proposal.get("trigger") in {"flag", "manual", "timer"}
        and proposal.get("reason") in GENERATED_REASONS
        and proposal.get("status") == "draft"
        and proposal.get("active_revision") is None
        and proposal.get("revisions", []) == []
        and proposal.get("review_status", "awaiting_review") == "awaiting_review"
        and proposal.get("reviewer", ACTORS["reviewer"]) == ACTORS["reviewer"]
        and generated_review_history(proposal)
        and proposal.get("reference_article") is None
        and proposal.get("title") == REPLAY_TITLE
        and proposal.get("topic") == REPLAY_RESOLUTION["topic"]
        and proposal.get("application", "Groundswell") == "Groundswell"
        and proposal.get("search_terms", []) in ([], ["Groundswell", "employee donation matching", "matching gifts"])
        and proposal.get("kind") == REPLAY_RESOLUTION["kind"]
        and proposal.get("steps") == REPLAY_RESOLUTION["steps"]
        and proposal.get("confirmation") == REPLAY_RESOLUTION["confirmation"]
        and scope in REPLAY_SCOPES
        and proposal.get("draft") == {"title": REPLAY_TITLE, "steps": REPLAY_RESOLUTION["steps"], "applicability": scope}
    )


def add_archive_record(bucket, record, identity):
    key = identity(record)
    if any(identity(existing) == key for existing in bucket):
        return False
    bucket.append(deepcopy(record))
    return True


def remove_shipped_fixture(data):
    """Remove a proven untouched replay and preserve linked authored records."""
    marked = [ticket for ticket in data["tickets"] if is_shipped_fixture(ticket)]
    if len(marked) != 1:
        return False
    source = marked[0]
    linked = [proposal for proposal in data["proposals"]
              if proposal.get("source_key") == source["key"] and proposal.get("resolution_id") == REPLAY_ID]
    pristine = pristine_source(source)
    discarded = {id(item) for item in linked if pristine and untouched_generated_proposal(item)}
    retained = [item for item in linked if id(item) not in discarded]
    changed = False
    if not pristine or retained or source.get("flagged"):
        archive = data.setdefault("archive", {"tickets": [], "proposals": []})
        changed = add_archive_record(archive.setdefault("tickets", []), source,
                                     lambda ticket: (ticket["key"], resolution_id(ticket)))
        for proposal in linked:
            changed |= add_archive_record(
                archive.setdefault("proposals", []), proposal,
                lambda item: (item.get("id"), item.get("source_key"), item.get("resolution_id")),
            )
    if pristine:
        data["tickets"] = [ticket for ticket in data["tickets"] if ticket is not source]
        if discarded:
            data["proposals"] = [item for item in data["proposals"] if id(item) not in discarded]
        changed = True
    return changed
