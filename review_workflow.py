"""Determine which source evidence a local reviewer still needs."""

import re

from support import APPROVAL, normalized


PROCEDURE_ACTION = re.compile(
    r"\b(?:open|select|sign\s+in|log\s+in|navigate|choose|submit|complete|enter|click|"
    r"download|install|verify|search|reset|enable|disable|upload|approve|request|launch|restart)\b",
    re.I,
)
ADDRESS_ONLY = re.compile(
    r"(?:go to\s+|visit\s+|open\s+|at\s+)?(?:https?://)?[\w.-]+\.[A-Za-z]{2,}"
    r"(?:/[^\s]*)?[.!]?",
    re.I,
)
MISSING_CONFIRMATION = {
    "", "pending", "unknown", "no", "none", "na", "n a", "not confirmed", "not provided", "not recorded",
}
WAITING_FOR_ANALYST = {"needs_evidence", "returned_to_analyst"}
CONTACT_NOTE = re.compile(r"@|\b(?:managed by|contact|mailbox|reach (?:him|her|them|out)|e-?mail|via slack)\b", re.I)


def has_procedure(steps):
    steps = steps.strip()
    return bool(
        steps and not ADDRESS_ONLY.fullmatch(steps)
        and (PROCEDURE_ACTION.search(steps) or APPROVAL.search(steps))
    )


def missing_procedure_detail(steps):
    if ADDRESS_ONLY.fullmatch(steps.strip()):
        return "The recorded resolution gives an address only. Record the actions the employee took and what changed."
    if CONTACT_NOTE.search(steps):
        return "The recorded resolution identifies a contact. Record the actions that fixed the employee's issue."
    return "Record the actions that fixed the employee's issue and what changed."


def evidence_gaps(resolution, draft=None):
    if not resolution:
        return [{"code": "source", "label": "Linked resolution", "detail": "The original ticket resolution is missing."}]
    gaps = []
    missing_application = not resolution.get("topic") or resolution["topic"] == "unknown"
    missing_applicability = "applicability" in resolution and not resolution["applicability"].strip()
    if missing_application or missing_applicability:
        gaps.append({
            "code": "scope", "label": "Application and scope",
            "detail": (
                "Record the application and which support requests the fix applies to." if missing_application
                else "Record which support requests the fix applies to."
            ),
        })
    if not has_procedure(resolution.get("steps", "")):
        gaps.append({
            "code": "procedure", "label": "Reusable steps",
            "detail": missing_procedure_detail(resolution.get("steps", "")),
        })
    if normalized(resolution.get("confirmation", "")) in MISSING_CONFIRMATION:
        gaps.append({
            "code": "confirmation", "label": "Employee confirmation",
            "detail": "Record what the employee confirmed worked after following the steps.",
        })
    if resolution.get("kind") != "reusable":
        gaps.append({
            "code": "kind", "label": "Reusable resolution type",
            "detail": "Review whether the outcome is reusable before changing the recorded resolution type.",
        })
    if draft and has_procedure(resolution.get("steps", "")) and not has_procedure(draft.get("steps", "")):
        gaps.append({
            "code": "draft_steps", "label": "Reviewer draft instructions",
            "detail": "Update the reviewer draft with the verified steps. Its saved wording does not describe the fix.",
        })
    return gaps


def review_status(proposal):
    if proposal["status"] in {"rejected", "retired"}:
        return proposal["status"]
    if proposal["status"] == "published" and not proposal.get("draft"):
        return "approved"
    return proposal.get("review_status", "awaiting_review")
