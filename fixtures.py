"""Empty demo state and the reference record for the retired replay fixture."""

from copy import deepcopy
from uuid import uuid4


ACTORS = {
    "employee": "Maya Chen",
    "analyst": "Sam Rivera",
    "reviewer": "Jordan Lee",
}
ROUTING = {
    "owner": "Demo Service Desk",
    "detail": "Simulated routing decision. The Ticket Assignment Guide could not be verified through the authorized connection.",
}


# This exact reference lets migration distinguish the retired generated ticket
# from an employee ticket that happens to have the same display key.
SHIPPED_REPLAY_TICKET = {
    "key": "GW-101",
    "origin": "jira",
    "title": "Where do I access Groundswell?",
    "question": "Where do I access Groundswell?",
    "requester": "Riley Brooks",
    "attempted_steps": "",
    "reason": "Dottie had no approved instructions for this request.",
    "owner": ROUTING["owner"],
    "status": "resolved",
    "created_at": "2026-11-21T14:05:00Z",
    "history": [
        {"from": None, "to": "Dottie", "reason": "New support request", "at": "2026-11-21T14:05:00Z"},
        {"from": "Dottie", "to": ROUTING["owner"], "reason": "No approved instructions were available", "at": "2026-11-21T14:06:00Z"},
    ],
    "suggestion": None,
    "replies": [{
        "text": "Open Okta, select People Incorporated Apps, and then open Groundswell.",
        "article": None,
        "at": "2026-11-24T15:32:00Z",
    }],
    "private_notes": [{
        "text": "Riley had their usual app access. No permissions were changed. Waited for Riley to confirm the path before closing.",
        "at": "2026-11-25T16:15:00Z",
    }],
    "resolution": {
        "id": "fictional-resolution-101",
        "steps": "Open Okta.\nSelect People Incorporated Apps.\nOpen Groundswell.",
        "confirmation": "I found it there and was able to open Groundswell. Thanks!",
        "kind": "reusable",
        "topic": "groundswell_access",
        "applicability": "Employees looking for the Groundswell donation-matching app in the company app catalog.",
        "by": ACTORS["analyst"],
        "at": "2026-11-25T16:18:00Z",
    },
    "flagged": False,
    "reference_article": None,
}


def verification_replay_ticket():
    """Return an opt-in record for an isolated verification database."""
    ticket = deepcopy(SHIPPED_REPLAY_TICKET)
    ticket["resolution"]["id"] = "verification-replay-resolution-101"
    return ticket


def initial_state(now, next_run):
    return {
        "generation": uuid4().hex,
        "slack_threads": [{"id": "thread-1", "title": "New conversation", "messages": [], "ticket_key": None}],
        "tickets": [],
        "proposals": [],
        "archive": {"tickets": [], "proposals": []},
        "schedule": {"enabled": True, "interval_seconds": 900, "next_at": next_run, "last_run": None},
        "routing": ROUTING.copy(),
        "actors": ACTORS.copy(),
        "counters": {"tickets": 100, "threads": 1, "proposals": 0},
        "created_at": now,
    }
