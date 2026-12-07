"""Run the Groundswell support demo on this machine."""

import argparse
import json
import mimetypes
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.parse import parse_qs, unquote, urlsplit
from uuid import uuid4

from domain import Demo, DemoError, Store
from dottie import DEFAULT_ENDPOINT, Dottie
from knowledge_sheet import KnowledgeSheet


ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
PORTABLE_PORT = 11435
PORTABLE_ENDPOINT = f"http://127.0.0.1:{PORTABLE_PORT}"
ROUTES = {
    "/api/slack/thread": "slack_thread",
    "/api/slack/send": "slack_send",
    "/api/slack/retry": "slack_retry",
    "/api/slack/handoff": "slack_handoff",
    "/api/jira/create": "jira_create",
    "/api/jira/settings": "jira_set_settings",
    "/api/jira/ask": "jira_ask",
    "/api/jira/assign": "jira_assign",
    "/api/jira/send": "jira_send",
    "/api/jira/employee": "jira_employee",
    "/api/jira/resolve": "jira_resolve",
    "/api/jira/flag": "jira_flag",
    "/api/jira/resubmit": "jira_resubmit",
    "/api/review/run": "review_run",
    "/api/review/schedule": "review_schedule",
    "/api/review/edit": "review_edit",
    "/api/review/request-evidence": "review_request_evidence",
    "/api/review/reject": "review_reject",
    "/api/review/approve": "review_approve",
    "/api/review/approve-with-gaps": "review_approve_with_gaps",
    "/api/review/retire": "review_retire",
    "/api/reset": "reset",
}


class Walkthroughs:
    def __init__(self, rehearsal):
        self.rehearsal = rehearsal
        self.directory = rehearsal.store.path.parent / "walkthroughs"
        self.active = {}
        self.lock = Lock()

    def start(self):
        workspace_id = uuid4().hex
        with self.lock:
            directory = self.directory / workspace_id
            directory.mkdir(parents=True, exist_ok=False)
            walkthrough = self.open(workspace_id, directory)
        return {"workspace_id": workspace_id, "state": walkthrough.state()}

    def select(self, workspace_id):
        if workspace_id is None:
            return self.rehearsal
        if not re.fullmatch(r"[a-f0-9]{32}", workspace_id):
            raise DemoError("The walkthrough could not be found. Return to rehearsal to continue.", 404)
        with self.lock:
            if workspace_id in self.active:
                return self.active[workspace_id]
            directory = self.directory / workspace_id
            if directory.resolve().parent != self.directory.resolve() or not (directory / "demo.sqlite3").is_file():
                raise DemoError("The walkthrough could not be found. Return to rehearsal to continue.", 404)
            return self.open(workspace_id, directory)

    def open(self, workspace_id, directory):
        from routing import SheetRouter
        source = self.rehearsal.router
        route = SheetRouter(
            directory / "routing", enable_live=False, snapshot_dir=source.snapshot_dir,
            sheet_reference_dir=source.sheet_reference_dir,
        ) if source else None
        demo = Demo(Store(directory / "demo.sqlite3", start_paused=True), self.rehearsal.dottie, route,
                    knowledge=self.rehearsal.knowledge)
        self.active[workspace_id] = demo
        demo.start_background()
        return demo

    def stop(self):
        with self.lock:
            demos = list(self.active.values())
        for demo in demos:
            demo.stop()


def handler_for(demo, port, walkthroughs=None):
    walkthroughs = walkthroughs or Walkthroughs(demo)
    allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
    if port == 80:
        allowed_hosts |= {"127.0.0.1", "localhost"}
    allowed_origins = {"http://" + host for host in allowed_hosts}

    class Handler(BaseHTTPRequestHandler):
        def select_workspace(self):
            workspace_id = self.headers.get("X-Groundswell-Workspace")
            try:
                self.demo = walkthroughs.select(workspace_id)
            except DemoError as error:
                self.json({"error": str(error)}, error.status)
                return False
            self.workspace_kind = "walkthrough" if workspace_id else "rehearsal"
            return True

        def sources(self):
            guide = self.demo.router.status() if self.demo.router else {
                "configured": False, "connected": False,
                "guide_error": "Google Sheets is disabled for this isolated device test.",
            }
            knowledge = self.demo.knowledge
            return {
                "storage_path": str(self.demo.store.path), "guide": guide, "workspace": self.workspace_kind,
                "knowledge": knowledge.status(self.demo.store.read()["generation"]) if knowledge else None,
            }

        def redirect(self, location):
            self.send_response(303)
            self.send_header("Location", location)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def send_response_data(self, status, content, mime):
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(content)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            )
            self.end_headers()
            try:
                self.wfile.write(content)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def json(self, response, status=200):
            self.send_response_data(status, json.dumps(response, ensure_ascii=False).encode("utf-8"),
                                    "application/json; charset=utf-8")

        def authorized(self):
            origin = self.headers.get("Origin")
            if self.headers.get("Host", "").lower() in allowed_hosts and (not origin or origin in allowed_origins):
                return True
            self.json({"error": "This demo is available only from its local address."}, 403)
            return False

        def do_GET(self):
            if not self.authorized():
                return
            address = urlsplit(self.path)
            path = address.path
            if path.startswith("/api/") and not self.select_workspace():
                return
            if path == "/api/state":
                self.json(self.demo.state())
                return
            if path == "/api/model":
                self.json(self.demo.dottie.health())
                return
            if path == "/api/sources":
                self.json(self.sources())
                return
            if path in {"/api/sources/oauth/start", "/api/sources/oauth/callback", "/api/routing/oauth/callback"}:
                router = self.demo.knowledge.router if self.demo.knowledge else self.demo.router
                if not router:
                    self.json({"error": "Google Sheets is disabled for this instance."}, 409)
                    return
                base_url = f"http://{self.headers['Host']}"
                try:
                    if path.endswith("/start"):
                        self.redirect(router.start_sign_in(base_url))
                    else:
                        router.finish_sign_in(base_url, parse_qs(address.query))
                        self.redirect("/#sources")
                except (ValueError, RuntimeError, OSError) as error:
                    self.json({"error": str(error)}, 409)
                return
            filename = unquote(path).removeprefix("/static/").lstrip("/") or "index.html"
            candidate = (STATIC / filename).resolve()
            if not candidate.is_relative_to(STATIC) or not candidate.is_file():
                self.json({"error": "This local page could not be found."}, 404)
                return
            mime = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
            if candidate.suffix == ".js":
                mime = "text/javascript"
            if mime.startswith("text/"):
                mime += "; charset=utf-8"
            self.send_response_data(200, candidate.read_bytes(), mime)

        def do_POST(self):
            if not self.authorized():
                return
            path = urlsplit(self.path).path
            route = ROUTES.get(path)
            routes_for_sources = {"/api/sources/check", "/api/sources/import", "/api/sources/verify"}
            if route is None and path not in routes_for_sources and path != "/api/walkthrough/start":
                self.json({"error": "This local action could not be found."}, 404)
                return
            if self.headers.get_content_type() != "application/json":
                self.json({"error": "Send the local action as JSON."}, 415)
                return
            if path != "/api/walkthrough/start" and not self.select_workspace():
                return
            try:
                size = int(self.headers.get("Content-Length", 0))
                limit = 1_500_000 if path == "/api/sources/import" else 64_000
                if not 0 < size <= limit:
                    raise ValueError
                body = json.loads(self.rfile.read(size))
                if not isinstance(body, dict):
                    raise ValueError
            except (ValueError, RecursionError):
                self.json({"error": "The local action needs a valid JSON object."}, 400)
                return
            try:
                if path == "/api/walkthrough/start":
                    result = walkthroughs.start()
                elif route:
                    result = getattr(self.demo, route)(body)
                elif path == "/api/sources/check":
                    if self.demo.router:
                        self.demo.router.verify_connection()
                    result = {"sources": self.sources()}
                elif path == "/api/sources/verify":
                    if not self.demo.router:
                        raise DemoError("Google Sheets is disabled for this isolated app.", 409)
                    result = {"result": verify_sheet_handoffs(self.demo), "sources": self.sources()}
                else:
                    if not self.demo.router:
                        raise DemoError("Google Sheets is disabled for this isolated app.", 409)
                    text = body.get("text")
                    if not isinstance(text, str) or not text.strip():
                        raise DemoError("Paste or upload the guide text before importing.")
                    result = {"result": self.demo.router.import_text(text), "sources": self.sources()}
                self.json(result)
            except DemoError as error:
                self.json({"error": str(error)}, error.status)
            except (ValueError, RuntimeError, OSError) as error:
                if path in routes_for_sources:
                    self.json({"error": str(error), "sources": self.sources()}, 409)
                else:
                    self.log_error("Unexpected local workflow error: %r", error)
                    self.json({"error": "The local action failed. Refresh and try again."}, 500)
            except Exception as error:
                self.log_error("Unexpected local workflow error: %r", error)
                self.json({"error": "The local action failed. Refresh and try again."}, 500)

        def log_message(self, format, *args):
            if args and str(args[0]).startswith(("GET /api/state ", "GET /api/model ")):
                return
            if args and "oauth/callback?" in str(args[0]):
                args = ("GET /api/sources/oauth/callback HTTP", *args[1:])
            super().log_message(format, *args)

    return Handler


def verify_sheet_handoffs(demo):
    key = f"sheet-routing-{datetime.now(timezone.utc):%Y%m%dT%H%M%S}-{uuid4().hex[:8]}"
    directory = ROOT / "verification" / "runs" / key / "state"
    directory.mkdir(parents=True, exist_ok=False)
    probe = Demo(Store(directory / "demo.sqlite3"), demo.dottie, demo.router)
    probe.jira_set_settings({"auto_dottie": False})

    def fresh_handoff(application):
        result = probe.jira_create({"text": f"I need access to {application}", "event_id": uuid4().hex})
        result = probe.jira_assign({"key": result["ticket"]["key"]})
        return result["ticket"]["routing"]

    result = demo.router.verify_routing(fresh_handoff)
    return result | {"test_storage_path": str(probe.store.path)}


def local_dottie(endpoint, timeout):
    if endpoint:
        return Dottie(endpoint, timeout), None
    existing = Dottie(DEFAULT_ENDPOINT, timeout)
    if existing.health()["available"]:
        return existing, None
    portable = Dottie(PORTABLE_ENDPOINT, timeout)
    if portable.health()["available"]:
        return portable, None
    try:
        from setup_ollama import OLLAMA_EXE, runtime_env
    except ImportError:
        return existing, None
    if not OLLAMA_EXE.is_file():
        return existing, None
    log = ROOT / "runtime" / "ollama-app.log"
    try:
        with log.open("ab") as output:
            process = subprocess.Popen(
                [str(OLLAMA_EXE), "serve"], cwd=ROOT, env=runtime_env(PORTABLE_PORT),
                stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
    except OSError as error:
        print(f"Could not start the bundled local Ollama process: {error}", file=sys.stderr)
        return portable, None
    return portable, process


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--state-dir", type=Path, default=Path("state"))
    parser.add_argument("--ollama-url", help="Use this loopback Ollama endpoint without starting a helper.")
    parser.add_argument("--model-timeout", type=float, default=30, help="Seconds to wait for a local inference.")
    parser.add_argument("--routing-dir", type=Path, help="Use a designated routing configuration inside this demo.")
    parser.add_argument("--no-sheet", action="store_true", help="Use the local routing snapshot and SQLite knowledge.")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535 or not 0.1 <= args.model_timeout <= 300:
        parser.error("Provide a valid TCP port and model timeout of 0.1 to 300 seconds.")
    state_dir = (ROOT / args.state_dir).resolve()
    if state_dir == ROOT or not state_dir.is_relative_to(ROOT) or state_dir.is_relative_to(STATIC):
        parser.error("The state directory must be a separate subdirectory of this demo.")
    if args.ollama_url:
        try:
            Dottie(args.ollama_url, args.model_timeout)
        except ValueError as error:
            parser.error(str(error))
    state_dir.mkdir(parents=True, exist_ok=True)
    store = Store(state_dir / "demo.sqlite3")
    dottie, process = local_dottie(args.ollama_url, args.model_timeout)
    from routing import SheetRouter
    default_routing = ROOT / "routing-data"
    live = not args.no_sheet and (state_dir == ROOT / "state" or args.routing_dir is not None)
    routing_dir = (ROOT / args.routing_dir).resolve() if args.routing_dir else default_routing
    if routing_dir == ROOT or not routing_dir.is_relative_to(ROOT) or routing_dir.is_relative_to(STATIC):
        parser.error("The routing directory must be a separate subdirectory of this demo.")
    snapshot_dir = routing_dir if (routing_dir / "guide-source.json").is_file() else default_routing
    router = SheetRouter(routing_dir, enable_live=live, snapshot_dir=snapshot_dir)
    demo = Demo(store, dottie, router, knowledge=KnowledgeSheet(router) if live else None)
    walkthroughs = Walkthroughs(demo)
    try:
        with ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(demo, args.port, walkthroughs)) as server:
            demo.start_background()
            print(f"Groundswell support demo · http://127.0.0.1:{args.port}", flush=True)
            print(f"Fictional state · {state_dir}", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        print("Local demo stopped.")
    finally:
        demo.stop()
        walkthroughs.stop()
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__ == "__main__":
    main()
