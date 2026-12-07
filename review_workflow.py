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
    "no response", "not fixed", "did not work", "still blocked", "still not working",
}
WAITING_FOR_ANALYST = {"needs_evidence", "returned_to_analyst"}
REVIEWABLE_KINDS = {"reusable", "support_policy"}
CONTACT_NOTE = re.compile(r"@|\b(?:managed by|contact|mailbox|reach (?:him|her|them|out)|e-?mail|via slack)\b", re.I)
ROUTING_NOTE = re.compile(
    r"\b(?:the (?:routing guide|ticket assignment guide|guide) lists|handles access|"
    r"(?:routed|assigned|transferred|forwarded) (?:your |the )?(?:ticket |request )?to)\b",
    re.I,
)
EMPLOYEE_ACTION = re.compile(r"(?:^|[.!?;\n]\s*)(?:\d+[.)]\s*)?(?:please\s+)?"
                             r"(?:open|select|sign\s+in|log\s+in|navigate|choose|submit|complete|enter|"
                             r"click|download|install|verify|search|reset|enable|disable|upload|launch|restart)\b", re.I)


def has_procedure(steps):
    steps = steps.strip()
    return bool(
        steps and not ADDRESS_ONLY.fullmatch(steps)
        and (not ROUTING_NOTE.search(steps) or EMPLOYEE_ACTION.search(steps))
        and (PROCEDURE_ACTION.search(steps) or APPROVAL.search(steps))
    )


def missing_procedure_detail(steps):
    if ADDRESS_ONLY.fullmatch(steps.strip()):
        return "The recorded resolution gives an address only. Record the actions the employee took and what changed."
    if CONTACT_NOTE.search(steps):
        return "The recorded resolution identifies a contact. Record the actions that fixed the employee's issue."
    if ROUTING_NOTE.search(steps):
        return "The recorded outcome describes routing. Record the verified steps that fixed the employee's issue."
    return "Record the actions that fixed the employee's issue and what changed."


def evidence_gaps(resolution, draft=None):
    if not resolution:
        return [{"code": "source", "label": "Linked resolution", "detail": "The original ticket resolution is missing."}]
    gaps = []
    if not resolution.get("topic") or resolution["topic"] == "unknown":
        gaps.append({
            "code": "scope", "label": "App or service",
            "detail": "Record the app or service the employee was using.",
        })
    if not (resolution.get("applicability") or "").strip():
        gaps.append({
            "code": "applicability", "label": "Request applicability",
            "detail": "Which requests does this fix apply to?",
        })
    support_policy = resolution.get("kind") == "support_policy"
    if support_policy:
        basis = normalized(resolution.get("policy_basis") or "")
        if basis in MISSING_CONFIRMATION or basis in {"yes", "confirmed", "verified"}:
            gaps.append({
                "code": "policy_basis", "label": "Policy source or verification",
                "detail": "Identify the policy source or record who verified this support boundary.",
            })
        return gaps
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
