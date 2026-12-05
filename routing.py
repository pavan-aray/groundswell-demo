"""Read and maintain this demo's designated Ticket Assignment Guide Sheet."""

import base64
import hashlib
import json
import re
import secrets
import time
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from routing_guide import HEADERS, TAB, make_row, parse_import


FALLBACK = "Demo Service Desk"
GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
GOOGLE_SHEETS = "https://sheets.googleapis.com/v4/spreadsheets"
GOOGLE_SCOPE = "https://www.googleapis.com/auth/spreadsheets"
SIGN_IN_HELP = (
    "In a Google Cloud project you can use with your work account, enable the Google Sheets API "
    "and create an OAuth client with application type Desktop app. Download the client JSON and "
    "save it as routing-data/google-oauth-client.json in this demo directory. In Data sources, "
    "click Connect Google Sheets and consent using the work account that owns the linked Sheet."
)


class RoutingError(ValueError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


GOOGLE_HTTP = build_opener(NoRedirect())


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def json_at(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
        return value if isinstance(value, dict) else {}
    except (FileNotFoundError, OSError, ValueError):
        return {}


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp-" + secrets.token_hex(6))
    try:
        temporary.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def call_google(url, *, form=None, payload=None, bearer=None, method=None):
    headers = {"Accept": "application/json"}
    body = None
    if form is not None:
        body = urlencode(form).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        headers["Content-Type"] = "application/json; charset=utf-8"
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    try:
        with GOOGLE_HTTP.open(Request(url, data=body, headers=headers, method=method), timeout=8) as response:
            limit = 8 * 1024 * 1024
            raw = response.read(limit + 1)
            if len(raw) > limit:
                raise RoutingError("Google returned more routing data than the app can read.")
            return json.loads(raw)
    except HTTPError as error:
        try:
            result = json.loads(error.read(4096))
            google = result.get("error")
            detail = google.get("message") if isinstance(google, dict) else result.get("error_description") or google
        except (ValueError, AttributeError):
            detail = ""
        operation = "Google sign-in" if url == GOOGLE_TOKEN else "Google Sheets"
        raise RoutingError(f"{operation} HTTP {error.code}{': ' + str(detail)[:260] if detail else ''}") from None
    except (URLError, TimeoutError) as error:
        raise RoutingError(f"Google request failed. {getattr(error, 'reason', error)}") from None
    except (UnicodeError, json.JSONDecodeError):
        raise RoutingError("Google returned an unreadable response.") from None


def normalized(text):
    return " ".join(re.findall(r"[^\W_]+", str(text).casefold()))


def has_phrase(text, phrase):
    return bool(phrase and f" {phrase} " in f" {text} ")


def split_phrases(field):
    return [normalized(part) for part in re.split(r"[;\n]", field) if normalized(part)]


def name_phrases(service, editable):
    parts = [normalized(part) for part in re.split(r"[()]", service)]
    phrases = set(split_phrases(editable) + parts)
    for part in parts:
        if part.endswith((" ai", " app")):
            phrases.add(part.rsplit(" ", 1)[0])
    return {phrase for phrase in phrases if len(phrase) >= 2 and phrase not in {"ai", "it", "app"}}


def request_category(context, requested=""):
    requested = normalized(requested)
    if requested in {"access", "access request", "provisioning", "request access"}:
        return "access"
    if requested in {"technical", "technical problem", "support", "blocked", "incident"}:
        return "technical"
    if re.search(r"\b(?:isn t working|doesn t work|can t (?:see|access|open)|don t see|cannot (?:see|open|access)|"
                 r"not working|technical problem|error|failed|blocked|missing)\b", context):
        return "technical"
    if re.search(r"\b(?:access|provision|permission|request an account|new account)\b", context):
        return "access"
    return ""


def result(status, detail, rule=None):
    return {"status": status, "owner": rule["owner"] if status == "matched" else FALLBACK,
            "detail": detail, "rule": rule, "at": timestamp()}


def decide_rows(rows, context, application="", request_type=""):
    if isinstance(context, str):
        context = [context]
    conversation = normalized(" ".join(str(turn) for turn in context))
    application = normalized(application)
    request = request_category(conversation, request_type)
    matches = []
    for number, raw in enumerate(rows, start=2):
        row = [str(value).strip() if value is not None else "" for value in raw]
        row += [""] * (len(HEADERS) - len(row))
        service, provisioning, support, method, contact, notes, links, source, version, kind, editable, specific, required, extra = row[:len(HEADERS)]
        if not service or kind.casefold() not in {"", "service", "rule"}:
            continue
        phrases = name_phrases(service, editable)
        if not any(has_phrase(conversation, phrase) or has_phrase(application, phrase) for phrase in phrases):
            continue
        specific = normalized(specific)
        specific_type = request_category("", specific)
        if specific not in {"", "any", "all"} and specific_type != request:
            continue
        requirements = split_phrases(required)
        if not all(has_phrase(conversation, phrase) for phrase in requirements):
            continue
        if request == "access":
            owner = provisioning or (contact if not support else "")
        elif request == "technical":
            owner = support or (contact if not provisioning else "")
        elif provisioning and support and normalized(provisioning) == normalized(support):
            owner = support
        else:
            owner = contact if not provisioning and not support else ""
        rule = {
            "service": service, "heading": service, "request_type": request or "unspecified",
            "owner": owner, "conditions": notes, "support_method": method,
            "links": links.splitlines(), "row": number, "source_url": source, "source_version": version,
        }
        matches.append((service.casefold(), bool(specific_type), len(requirements), rule, provisioning, support))
    if not matches:
        return result("missing", "No applicable assignment rule in the Sheet matched this conversation and request type.")
    if len({entry[0] for entry in matches}) == 1:
        best = max((entry[1], entry[2]) for entry in matches)
        matches = [entry for entry in matches if entry[1:3] == best]
    if len(matches) != 1:
        return result("ambiguous", "More than one Sheet rule could apply. Review the request and choose an owner.")
    _, _, _, rule, provisioning, support = matches[0]
    if not rule["owner"]:
        if not request and (provisioning or support):
            return result("ambiguous", "The Sheet separates access from technical support. The request type is unclear.", rule)
        return result("missing", "The matching Sheet row has no owner for this request type.", rule)
    return result("matched", f"Assigned using Sheet row {rule['row']} for {rule['service']}.", rule)


class SheetRouter:
    def __init__(self, directory):
        self.directory = Path(directory).resolve()
        self.lock = RLock()
        self.pending_sign_in = {}
        self.access_token = None
        self.expires = 0
        self.last_access = json_at(self.directory / "last-access.json") or None

    def config(self):
        config = json_at(self.directory / "sheet.json")
        sheet_id = config.get("spreadsheet_id", "")
        if isinstance(sheet_id, str) and len(sheet_id) <= 100 and re.fullmatch(r"[\w-]+", sheet_id, re.ASCII):
            return {"id": sheet_id, "url": f"https://docs.google.com/spreadsheets/d/{sheet_id}/edit"}
        return {}

    def client(self):
        installed = json_at(self.directory / "google-oauth-client.json").get("installed")
        if not isinstance(installed, dict) or not all(isinstance(installed.get(key), str) and installed[key]
                                                     for key in ("client_id", "client_secret")):
            raise RoutingError("A Google Desktop OAuth client is needed. See Data sources for the setup step.")
        return {key: installed[key] for key in ("client_id", "client_secret")}

    def status(self):
        config = self.config()
        guide = json_at(self.directory / "guide-source.json")
        snapshot = guide.get("snapshot")
        path = self.directory / snapshot if isinstance(snapshot, str) and Path(snapshot).name == snapshot else None
        try:
            self.client()
            client_ready = True
        except RoutingError:
            client_ready = False
        token = json_at(self.directory / "google-oauth-token.json")
        connected = client_ready and bool(token.get("refresh_token") or self.access_token)
        return {
            "configured": bool(config), "connected": connected, "can_sign_in": bool(config) and client_ready,
            "sheet_url": config.get("url"), "tab": TAB, "snapshot_path": str(path) if path and path.is_file() else None,
            "guide_source_url": guide.get("source_url"), "source_version": guide.get("version"),
            "downloaded_at": guide.get("downloaded_at"), "guide_error": guide.get("error"),
            "last_access": self.last_access, "sign_in_help": SIGN_IN_HELP,
        }

    def record(self, status, operation, detail):
        self.last_access = {"status": status, "operation": operation, "detail": detail, "at": timestamp()}
        write_json(self.directory / "last-access.json", self.last_access)

    def access(self):
        if self.access_token and time.monotonic() < self.expires:
            return self.access_token
        client = self.client()
        token = json_at(self.directory / "google-oauth-token.json")
        if not isinstance(token.get("refresh_token"), str) or not token["refresh_token"]:
            raise RoutingError("The Windows app needs Google sign-in. Open Data sources to connect.")
        fresh = call_google(GOOGLE_TOKEN, form=client | {
            "grant_type": "refresh_token", "refresh_token": token["refresh_token"],
        })
        return self.take_token(fresh)

    def take_token(self, response):
        received = response.get("access_token")
        if not isinstance(received, str) or not received:
            raise RoutingError("Google sign-in did not return an access token.")
        self.access_token = received
        self.expires = time.monotonic() + max(0, int(response.get("expires_in", 3600)) - 45)
        return received

    def rows(self, *, payload=None):
        url = self.values_url("A:N")
        if payload is None:
            response = call_google(url + "?valueRenderOption=FORMATTED_VALUE", bearer=self.access())
            values = response.get("values", [])
            if not values or tuple(values[0]) != HEADERS:
                raise RoutingError("The Ticket Assignment Guide tab header was changed or is missing.")
            return values[1:]
        append = url + ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS"
        return call_google(append, payload={"values": payload}, bearer=self.access())

    def values_url(self, cells):
        config = self.config()
        if not config:
            raise RoutingError("The designated Google Sheet has not been configured.")
        sheet_range = quote(f"'{TAB}'!{cells}", safe="")
        return f"{GOOGLE_SHEETS}/{config['id']}/values/{sheet_range}"

    def verify_connection(self):
        with self.lock:
            try:
                count = len(self.rows())
                self.record("ok", "read", f"Read {count} rows from the designated Sheet.")
            except RoutingError as error:
                self.record("error", "read", str(error))
            return self.status()

    def decide(self, context, application="", request_type=""):
        with self.lock:
            try:
                rows = self.rows()
                self.record("ok", "routing read", f"Read {len(rows)} rows from the designated Sheet.")
            except RoutingError as error:
                self.record("error", "routing read", str(error))
                return result("unavailable", str(error))
        return decide_rows(rows, context, application, request_type)

    def import_text(self, text):
        source = json_at(self.directory / "guide-source.json").get("source_url", "")
        candidates = parse_import(text, source=source)
        with self.lock:
            try:
                existing = self.rows()
                keys = {identity(row) for row in existing}
                fresh = []
                for row in candidates:
                    if identity(row) not in keys:
                        keys.add(identity(row))
                        fresh.append(row)
                if fresh:
                    self.rows(payload=fresh)
                self.record("ok", "import", f"Appended {len(fresh)} new rows and kept the existing rows.")
            except RoutingError as error:
                self.record("error", "import", str(error))
                raise
            return {"added": len(fresh), "skipped": len(candidates) - len(fresh), **self.status()}

    def verify_routing(self, handoff=None):
        """Show that the same API-backed routing decision uses a fresh owner edit."""
        label = f"ZZGSROUTINGPROBE{secrets.token_hex(8)}"
        first_owner, edited_owner = "Fictional Verification Queue A", "Fictional Verification Queue B"
        row = make_row(service=label, provisioning=first_owner, notes="Temporary fictional routing verification.")
        question = [label]
        if handoff is None:
            handoff = lambda service: self.decide(question, service, "access request")
        before = after = None
        appended = False
        error = None
        with self.lock:
            try:
                self.rows()  # Verify the tab schema before any write.
                self.rows(payload=[row])
                appended = True
                before = handoff(label)
                if before["status"] != "matched" or before["owner"] != first_owner:
                    raise RoutingError("The first fresh lookup did not match the temporary Sheet row.")
                number = self.verification_row(label)
                edit_url = self.values_url(f"B{number}")
                call_google(edit_url + "?valueInputOption=RAW", payload={"values": [[edited_owner]]},
                            method="PUT", bearer=self.access())
                after = handoff(label)
                if after["status"] != "matched" or after["owner"] != edited_owner:
                    raise RoutingError("A fresh lookup did not use the edited owner.")
            except RoutingError as failure:
                error = str(failure)
            finally:
                if appended:
                    try:
                        number = self.verification_row(label)
                        clear_url = self.values_url(f"A{number}:N{number}")
                        call_google(clear_url + ":clear", payload={}, bearer=self.access())
                        if any(values and values[0] == label for values in self.rows()):
                            raise RoutingError("The temporary row is still visible after cleanup.")
                    except RoutingError as failure:
                        error = f"{error + ' ' if error else ''}Cleanup needs attention for \"{label}\". {failure}"
            if error is not None:
                self.record("error", "verification", error)
                raise RoutingError(error)
            self.record("ok", "verification",
                        "Read, wrote and edited a fictional row. Fresh routing used the updated owner. Cleared the row.")
            return {"passed": True, "before": before, "after": after, **self.status()}

    def verification_row(self, label):
        matches = [index for index, row in enumerate(self.rows(), start=2) if row and row[0] == label]
        if len(matches) != 1:
            raise RoutingError("The uniquely named temporary Sheet row could not be located.")
        return matches[0]

    def start_sign_in(self, base_url):
        if not self.config():
            raise RoutingError("Configure the designated Google Sheet before connecting.")
        client = self.client()
        redirect = callback_url(base_url)
        verifier = secrets.token_urlsafe(65)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
        state = secrets.token_urlsafe(32)
        with self.lock:
            self.pending_sign_in = {key: item for key, item in self.pending_sign_in.items() if item[2] > time.monotonic()}
            self.pending_sign_in[state] = (verifier, redirect, time.monotonic() + 600)
        params = {
            "client_id": client["client_id"], "code_challenge": challenge, "code_challenge_method": "S256",
            "redirect_uri": redirect, "response_type": "code", "scope": GOOGLE_SCOPE, "state": state,
            "access_type": "offline", "prompt": "consent select_account",
        }
        return GOOGLE_AUTHORIZE + "?" + urlencode(params)

    def finish_sign_in(self, base_url, query):
        def first(key):
            value = query.get(key)
            return value[0] if isinstance(value, list) and value else value
        with self.lock:
            try:
                pending = self.pending_sign_in.pop(first("state"), None)
                if not pending or pending[2] <= time.monotonic() or pending[1] != callback_url(base_url):
                    raise RoutingError("Google sign-in expired or did not match this browser. Start Connect again.")
                if first("error"):
                    raise RoutingError(f"Google sign-in returned {str(first('error'))[:80]}.")
                code = first("code")
                if not isinstance(code, str) or not code:
                    raise RoutingError("Google sign-in returned no authorization code.")
                tokens = call_google(GOOGLE_TOKEN, form=self.client() | {
                    "grant_type": "authorization_code", "code": code, "code_verifier": pending[0],
                    "redirect_uri": pending[1],
                })
                if not isinstance(tokens.get("refresh_token"), str) or not tokens["refresh_token"]:
                    raise RoutingError("Google did not return offline access. Connect again and allow access.")
                self.take_token(tokens)
                count = len(self.rows())
                write_json(self.directory / "google-oauth-token.json", {"refresh_token": tokens["refresh_token"]})
                self.record("ok", "sign-in", f"Connected and read {count} rows from the designated Sheet.")
            except RoutingError as error:
                self.access_token = None
                self.expires = 0
                self.record("error", "sign-in", str(error))
                raise
            return self.status()


def identity(row):
    fields = [str(value).strip().casefold() if value is not None else "" for value in row]
    fields += [""] * (len(HEADERS) - len(fields))
    if fields[9] in {"", "service", "rule"}:
        return ("service", fields[0], fields[11], fields[12])
    return tuple(fields)


def callback_url(base):
    parts = urlsplit(base)
    if (parts.scheme != "http" or parts.hostname != "127.0.0.1" or not parts.port
            or parts.path not in {"", "/"} or parts.query or parts.fragment or parts.username is not None):
        raise RoutingError("Use the demo's 127.0.0.1 address to connect Google Sheets.")
    return f"http://127.0.0.1:{parts.port}/api/routing/oauth/callback"
