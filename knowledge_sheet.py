"""Verify approved answer snapshots against the authorized demo spreadsheet."""

import re
from http.client import HTTPException
from urllib.parse import quote

from routing import GOOGLE_SHEETS, RoutingError, call_google, timestamp
from support import active_revision_for, resolution_topic


TAB = "Approved Knowledge"
HEADERS = (
    "Workspace", "Article", "Revision", "App or service", "Title",
    "Request applicability", "Approved answer", "Approved by", "Approved at",
)
ANSWER_COLUMN = HEADERS.index("Approved answer")


def approved_row(data, citation):
    """Project a selected local revision without including source evidence."""
    if not citation:
        return None
    for proposal in data["proposals"]:
        if proposal["key"] != citation["key"]:
            continue
        revision = active_revision_for(proposal)
        if not revision or revision["number"] != citation["revision"]:
            return None
        if "title" in citation and citation["title"] != revision["title"]:
            return None
        topic = resolution_topic(revision.get("topic", proposal["topic"]))
        if topic == "unknown":
            return None
        return (
            str(data["generation"]), str(proposal["key"]), str(revision["number"]), topic,
            revision["title"], revision.get("applicability") or "", revision["steps"],
            revision["approved_by"], revision["approved_at"],
        )
    return None


class KnowledgeSheetError(ValueError):
    """A verifiable knowledge row could not be obtained."""


def read_rows(url, token):
    # Request literal cell content so an evaluated formula cannot pass as the
    # reviewer-approved wording. Write the snapshot with RAW for the same reason.
    payload = call_google(url + "?valueRenderOption=FORMULA", bearer=token)
    rows = payload.get("values") if isinstance(payload, dict) else None
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], list) or tuple(rows[0]) != HEADERS:
        raise KnowledgeSheetError(f"The {TAB} tab header is missing or has changed.")
    if any(not isinstance(row, list) for row in rows[1:]):
        raise KnowledgeSheetError(f"The {TAB} tab returned unreadable rows.")
    return rows


def matching_row(rows, expected):
    key = expected[:3]
    # A Sheet editor can turn the revision into a numeric cell. Recognize it
    # as the same key, then require exact types and text before serving it.
    matches = [(number, row) for number, row in enumerate(rows[1:], start=2)
               if tuple(str(cell) for cell in row[:3]) == key]
    if len(matches) > 1:
        raise KnowledgeSheetError(f"The {TAB} tab contains duplicate rows for this revision.")
    if not matches:
        return None
    number, row = matches[0]
    if tuple(row) != expected:
        raise KnowledgeSheetError(f"The {TAB} row differs from the approved local revision.")
    return number, row[ANSWER_COLUMN]


def google_error_detail(error):
    message = str(error)
    if "unable to parse range" in message.casefold():
        return f"The configured Google Sheet has no readable {TAB} tab."
    code = re.search(r"\bHTTP (\d{3})\b", message)
    if code:
        return f"Google returned HTTP {code[1]} while verifying {TAB}."
    return f"The connection to Google Sheets could not verify {TAB}."


class KnowledgeSheet:
    def __init__(self, router):
        self.router = router
        self.last_lookups = {}

    def status(self, generation):
        connection = self.router.status() if self.router else {}
        return {
            "configured": bool(connection.get("configured")),
            "connected": bool(connection.get("connected")),
            "can_sign_in": bool(connection.get("can_sign_in")),
            "sign_in_help": connection.get("sign_in_help"),
            "sheet_url": connection.get("sheet_url"),
            "tab": TAB,
            "last_lookup": self.last_lookups.get(str(generation)),
        }

    def lookup(self, expected_row):
        if expected_row is None:
            return self.remember(None, "sqlite", "No applicable active approved revision was selected.")
        workspace = expected_row[0]
        if not self.router:
            return self.remember(workspace, "sqlite", "Google Sheets is disabled for this workspace.")
        with self.router.lock:
            config = self.router.config()
            if not config:
                detail = "Google Sheets is disabled for this workspace." if not self.router.enable_live else (
                    "No Google Sheet is configured for approved knowledge.")
                return self.remember(workspace, "sqlite", detail)
            if not self.router.status().get("connected"):
                return self.remember(workspace, "sqlite", "Connect Google Sheets in Data sources to verify approved knowledge.")

            cells = quote(f"'{TAB}'!A:I", safe="")
            url = f"{GOOGLE_SHEETS}/{config['id']}/values/{cells}"
            try:
                token = self.router.access()
                match = matching_row(read_rows(url, token), expected_row)
                if match is None:
                    append = url + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS"
                    call_google(append, payload={"values": [list(expected_row)]}, bearer=token)
                    match = matching_row(read_rows(url, token), expected_row)
                    if match is None:
                        raise KnowledgeSheetError(f"The {TAB} row could not be read back after export.")
            except KnowledgeSheetError as error:
                return self.remember(workspace, "sqlite", f"{error} Using the approved local revision.")
            except (RoutingError, OSError, HTTPException) as error:
                return self.remember(workspace, "sqlite", f"{google_error_detail(error)} Using the approved local revision.")

            number, text = match
            return self.remember(workspace, "google_sheet", f"Verified the approved revision in {TAB}.",
                                 row=number, text=text)

    def remember(self, workspace, source, detail, *, row=None, text=None):
        result = {"source": source, "detail": detail, "at": timestamp()}
        if row is not None:
            result["row"] = row
        if workspace is not None:
            self.last_lookups[workspace] = result.copy()
        if text is not None:
            result["text"] = text
        return result
