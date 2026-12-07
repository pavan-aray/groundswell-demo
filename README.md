# Groundswell support demo

A local demo of how confirmed fixes become shared guidance for Slack Dottie and the Jira analyst. Fresh state and resets start with zero Jira tickets, proposals, and published articles. The historical reconstruction at the top of the page is context. The issued replay ticket is no longer seeded.

## Setup and launch

Use Windows x64 with Python 3.12 and Chrome or another current browser. The app uses Python's standard library. An existing loopback Ollama with `qwen3:1.7b` works. This workspace also has a demo-owned portable runtime. On another machine, if neither runtime is ready, run this once from the demo directory. The download is about 1.4 GB and stays in `runtime/`.

```powershell
py -3.12 -B setup_ollama.py
```

From the directory containing this README, launch the demo with one command.

```powershell
py -3.12 -B app.py
```

Open [the local demo](http://127.0.0.1:8765). The default launch checks local Ollama on port 11434 for the model. It can also use or start the portable CPU runtime on port 11435. Model diagnostics in the top bar shows whether the model is ready. On the first request, Ollama may need to load it into memory. Close the demo with Ctrl+C in its launch terminal.

## Jira analyst walkthrough

Use **Start clean walkthrough** in the sidebar for a separate empty SQLite database with a paused review schedule. Use **Return to rehearsal** to switch back. You can also work directly in rehearsal with your own tickets.

1. Open **Jira → Create your first Jira request** or **New Jira request**, enter “i need access to Claude Ai”, and create it. Jira Intake displays its ordinary simulated response.
2. With **Consult Dottie automatically for new Jira requests** checked, Dottie runs on intake. The private Dottie panel shows the matched provisioning team, guide source and row, and the separate published-instructions status. **Route to** changes the ticket's owner only when clicked. You can continue the workflow from Jira Intake.
3. Open **Reply to employee**. Edit the employee-safe wording or enter your own. **Send reply to employee** adds the exact text to the simulated conversation. Select **Simulate employee confirmation** or **Simulate employee follow-up** to record the employee's words.
4. Open **Document resolution** and enter the verified steps and actual confirmation. You can select the recorded confirmation from this ticket. **Resolve and flag for Dottie review** saves the resolution and opens a linked proposal for review, including any missing proof.
5. In **Knowledge review**, follow **Add missing evidence** if needed. Fill the prefilled source form and choose **Save and resubmit to reviewer** to return directly to that proposal. Select **Approve and publish** to make the reviewed revision available to fresh Slack requests and new Jira consultations.

Expand **Review schedule** in Knowledge review to enable, pause, or change the interval. **Run review now** invokes the same job. Both scans queue tickets resolved as **Reusable directions** or **Support policy**, including unflagged resolutions with missing evidence, and link each resolution to one proposal. They report which resolution types they skipped. The reviewer still decides whether to publish. A fresh or reset instance has no resolution to discover. **Reset demo data** saves a SQLite backup in the workspace's `backups/` directory before clearing active records.

## Evidence and reviewer decisions

Flagging a resolved Jira ticket creates a linked proposal in the assigned local reviewer's queue. **Approve and publish** stays visible on pending proposals, with a separate explanation for each blocker. If the service is known and only applicability is missing, the reviewer sees “Which requests does this fix apply to?” A contact, bare hostname, or routing note is insufficient evidence of a reusable fix.

For a pending draft with incomplete evidence, **Approve and publish** opens a confirmation that lists the gaps. Choose **Publish with gaps** to publish the current wording as a revision marked **Published with gaps**. The approval records the reviewer, time, and missing evidence. A revision with no app or service scope is kept in history and needs a scoped revision before Dottie can retrieve it.

From a proposal, click **Add missing evidence** to open its editable source form, or open the linked ticket from Jira's **Evidence requests** queue. The Jira ticket also has an evidence-edit action when its source still has missing proof. Record the app, which requests the fix applies to, the verified steps, and the employee's actual confirmation. **Save and resubmit** returns directly to the same proposal. Choose **Approve and publish** once it is enabled. The app preserves the previous evidence and reviewer edits and records each request, resubmission, approval, and rejection. All queue activity is simulated.

Use **Support policy** to document which services IT covers. Enter the employee-facing wording, its applicability, and the policy source or who verified it. The reviewer can publish that wording without requiring an employee troubleshooting confirmation.

## Present the shared integration from Jira

1. For a manual comparison, uncheck **Consult Dottie automatically for new Jira requests**. Create a request and show the ordinary simulated Jira response. Then click **Use Dottie** to fill the separate private suggestion panel.
2. Check the setting again and create another Jira request. The private result appears automatically. The checkbox is on by default, applies to new Jira requests, and is saved in the current workspace across restarts and resets. The original Jira response remains visible for comparison.
3. Open **Request diagnostics** to show the local model outcome. Consultation keeps the ticket open, leaves ownership unchanged, and sends no employee reply. Sending a reply and guide-based handoff are separate analyst actions.
4. Ask about the same topic in Slack to show both channels use the same local service, Qwen model, and approved knowledge. A Jira ticket created from a Slack handoff carries the request and routing evidence without a second automatic model consultation.

## Data sources

Slack, Jira, and the knowledge review table are simulated. SQLite stores the rehearsal threads, assignments, and review history at `state/demo.sqlite3`. The model interprets the employee's wording and recent messages through Ollama on loopback. The app uses that intent and the evidence in the request to select the application's active approved revision. Reviewer titles and instructions remain editable, and titles do not control retrieval scope.

Publication records the active approved revision in the current workspace’s SQLite database and syncs the approved wording to **Approved Knowledge** in the designated private Sheet when Windows has Google access. For each matching Slack or Jira request the app reads the current revision from that tab, checking that the row matches the local approval. Missing rows are backfilled on a later lookup. The app uses its local approved copy if the Sheet is unavailable or its row differs from the approved revision. Drafts, tickets, and review evidence stay in SQLite.

**Data sources** shows the approved-knowledge Sheet link, the local database used for drafts and approved fallback, and the latest knowledge sync or lookup. Request diagnostics show whether the approved answer came from the Sheet or SQLite. **Routing guide — Google Sheet or local snapshot** shows the separate guide source and latest routing access result. The source, version, matched row, and guide-listed owner or contact appear on the ticket. The **Demo Service Desk** queue can hold contact-only cases and cases with no matching service or an unavailable guide.

The shipped replay is recognized through its resolution identity and historical provenance. Startup removes untouched generated records, preserves authored records and published revisions, and makes retained source history available through archived source links. Ticket and proposal display numbers are preserved independently of cleanup.

The guide can answer contact, scope, and routing questions. For a notes-only row, the employee sees the original notes with source metadata in a separate view. Access and technical handoffs use their respective owner columns. A guide lookup supplies routing facts and leaves reusable procedures under the article approval workflow.

The guide and its source metadata are local artifacts. To supply an authorized snapshot on another checkout, place the downloaded HTML in `routing-data/` and point `routing-data/guide-source.json` at the filename using the `snapshot` field. Add `source_url`, `version`, and `downloaded_at` for provenance. Sheet configuration lives separately in `routing-data/sheet.json` with a `spreadsheet_id`. The **Ticket Assignment Guide** tab uses the headers in `routing_guide.py`.

For Windows runtime access, enable the Google Sheets API in a Google Cloud project for your work account. In **Google Auth Platform → Clients**, create a **Desktop app** OAuth client and save the downloaded JSON as `routing-data/google-oauth-client.json`. If the Google Auth audience is External and the app is in Testing, add your work email as a test user. In the demo, open **Data sources → Connect Google Sheets** and sign in with the owner account. **Verify Sheet routing** creates two fictional Jira handoffs in an isolated SQLite directory, checks that the second uses an edit to one temporary Sheet row, and clears that row. Use **Paste or import guide** to append eligible new rows while preserving edits to existing rows.

For a separate rehearsal, change the port and state directory. Choose a new subdirectory inside the demo. For an outage check, point `--ollama-url` at an unused loopback port. The app will show the connection failure and still offer a human handoff.

```powershell
py -3.12 -B app.py --port 8766 --state-dir verification/my-rehearsal/state --no-sheet
```

**Get IT help** belongs to the message it appears under. A clock question uses the Windows device time and timezone and offers request diagnostics for direct or Qwen recognition. The previous support request keeps its own handoff action and routing context.

## Repeat the browser checks

With Chrome installed and the local model ready, run the browser harness with Node.js 22 or newer. Use the loopback port where your Ollama model is available. Each case launches its own app state and Chrome profile under `verification/runs/` and writes a JSON report there.

```powershell
node verification/run.mjs http://127.0.0.1:11435
```

To run the latest flows together, use `routing-clock reviewer walkthrough` after the endpoint. They use isolated state and the local guide with live Sheets disabled. The routing test reads its expected contact from the ignored local guide export, or from `GROUNDSWELL_TEST_IAC_CONTACT` when an export is unavailable. The reviewer test accepts a local bare-address example through `GROUNDSWELL_TEST_BARE_ADDRESS` and otherwise uses a fictional address.

For the Jira comparison and evidence presenter flow, use `v4-routing v4-evidence jira-opt-in` after the endpoint. The tests read their expected routing facts from the ignored local guide export. They check pending and approved guidance, named provisioning and support owners, guide notes and contact replies, and actual Ollama call counts on isolated fictional state. The latest three-case run passed ten browser checks.

Use `v5-fresh` to verify empty Jira on restart and review, a Jira-created request, routing parity with Slack, a reply and real recorded simulation evidence, resolution, approval, and retrieval of one revision. Earlier regression cases that need a fictional source inject it explicitly into their isolated databases.

Use `v6-evidence v6-automation` to verify actual keyboard and pointer entry on the evidence form, automatic consultation, and manual comparison mode. These cases exercise separate local databases.

The prior three-case run passed nine Chrome assertions with OAuth absent. It covered contact-only snapshot routing, direct and Qwen clock diagnostics, both clock-side-question handoffs, reviewer evidence requests and decisions, and walkthrough isolation.

## Earlier verification baseline

Headless Chrome 158 passed 19 checks in isolated state. Tests covered Claude and Groundswell from both flagging and scheduled review, title and revision separation, draft gating, privacy, the provided Slack conversation examples, and Jira's `wheres groundswell` before publication, after publication, and during an outage. Chrome used a per-run sandbox override in the managed test environment. The delivered workspace holds the report under `verification/runs/workflow-1796501077197/report.json`.

Twenty-one of the browser requests completed real Qwen calls. The 20 warm calls took 2.318–4.251 seconds, with a 3.329-second median. The first cold call took 21.578 seconds on the test host's Intel i7-1265U with about 31 GiB usable RAM. The deployed app can check and explain missing Google sign-in, and the Sheet protocol was tested against a local test double. Live Google routing verification requires the work-account Desktop OAuth setup above.
