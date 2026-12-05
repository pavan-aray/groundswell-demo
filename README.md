# Groundswell support demo

A local replay of how confirmed fixes become shared guidance for Slack Dottie and the Jira analyst. A new state starts with zero published articles and one fictional, unflagged resolution on `GW-101`. Launching against an existing state preserves its records.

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

## Three-minute walkthrough

Click **Start clean walkthrough** in the sidebar. It creates a separate fictional database with no proposals and a paused review schedule. Click **Return to rehearsal** whenever you want to switch back to the existing records in this browser tab.

1. Read **Reconstructed from support cases**. In **Slack**, send “Where’s Groundswell?” Dottie offers **Get IT help**. In **Jira**, select **New Jira request** and submit the same question. The ticket starts in **Jira Intake** and shows **Jira agent response · simulated**. Click **Use Dottie** to see the missing-guidance result under **Dottie suggestion · private**.
2. Open **Knowledge review** and click **Run review now**. Open the proposal from **GW-101** and check the employee confirmation beside the instructions. The source link opens the fictional ticket and its assignment history. Run review again and check for zero new proposals and zero duplicates.
3. Click **Edit** and change one sentence. For example, append “Use your usual work sign-in.” to the first line. Save with **Save draft**. Send fresh requests in Slack and Jira to confirm they still offer handoff. Return to the proposal and click **Approve and publish**.
4. Start **New thread** in Slack and send “Where do I find the donation matching app?” Create another Jira request for “How do I find Groundswell in Okta?” and click **Use Dottie**. Compare the exact edited instructions and **KB-001 · Revision 1** in both channels. Slack shows an employee-visible reply. Jira keeps both responses private until the analyst explicitly sends one.
5. In that successful Slack thread, send “I don’t see People Incorporated Apps.” Click **Get IT help** and open the resulting ticket link. Look for the original question, the failed step in the employee’s wording, and its assignment to **Demo Service Desk**. A repeated handoff reuses the ticket.
6. Optionally use **Edit as draft** on the published article and confirm the previous revision still answers fresh requests while the edit is pending. **Retire article** removes it from fresh answers and retains its revision history. **Reset demo data** backs up this instance's SQLite state in its `backups/` subdirectory and restores the fictional starting state.

Expand **Review schedule** in Knowledge review to enable, pause, or change the interval. **Run review now** invokes the same job. In a clean walkthrough, the historical source stays available and its proposal first appears when you run the scan or enable and wait for the timer.

## Evidence and reviewer decisions

Flagging a resolved Jira ticket creates a linked proposal in the assigned local reviewer's queue. **Approve and publish** stays visible on pending proposals, with an explanation when it is disabled. The proposal lists any missing application scope, reusable steps, employee confirmation, or reusable resolution type. A contact, bare hostname, or routing note is insufficient evidence of a reusable fix.

From a proposal, click **Add missing evidence** to open its source ticket, or choose **Request evidence** or **Return to analyst** to put the request in Jira's **Evidence requests** queue. Open **Add missing evidence** on that ticket. Record the app, which requests the fix applies to, the verified steps, and the employee's actual confirmation. Click **Save and resubmit to reviewer**. Follow the proposal link back to Knowledge review and choose **Approve and publish** once it is enabled. The app rechecks the same linked proposal, preserves the original evidence and reviewer edits, and records each request, resubmission, approval, and rejection. All queue activity is simulated.

## Present the shared integration from Jira

1. In **Jira**, click **New Jira request**, enter a question covered by a published article, and select **Create ticket**. Point out the ordinary simulated response and the intake owner.
2. Click **Use Dottie**. Compare the original response and the separate private Dottie suggestion on the same ticket. The suggestion shows the approved wording and revision. Open **Request diagnostics** to show the local model outcome. A request with no published match or a model connection failure has a distinct result.
3. Leave the replies untouched to show that consultation keeps the ticket open, leaves ownership unchanged, and sends no employee reply. Sending a reply and guide-based handoff are separate analyst actions.
4. Ask about the same topic in Slack to show both channels use the same local service, Qwen model, and approved knowledge. A Jira ticket created from a Slack handoff carries the request and routing evidence without a second automatic model consultation.

## Data sources

Slack, Jira, and the knowledge review table are simulated. SQLite stores the rehearsal threads, assignments, and review history at `state/demo.sqlite3`. The model interprets the employee's wording and recent messages through Ollama on loopback. The app uses that intent and the evidence in the request to select the application's active approved revision. Reviewer titles and instructions remain editable, and titles do not control retrieval scope.

**Data sources** shows the current SQLite path, local guide snapshot, optional private Sheet, and latest access result. The app uses a successful live Sheet read when available and otherwise routes from the downloaded local snapshot. The source, version, matched row, and guide-listed owner or contact appear on the ticket. A contact-only result leaves the guide owner blank and keeps the contact distinct from an access approver. The **Demo Service Desk** queue can hold these cases and cases with no matching service or an unavailable guide.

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

The prior three-case run passed nine Chrome assertions with OAuth absent. It covered contact-only snapshot routing, direct and Qwen clock diagnostics, both clock-side-question handoffs, reviewer evidence requests and decisions, and walkthrough isolation.

## Earlier verification baseline

Headless Chrome 158 passed 19 checks in isolated state. Tests covered Claude and Groundswell from both flagging and scheduled review, title and revision separation, draft gating, privacy, the provided Slack conversation examples, and Jira's `wheres groundswell` before publication, after publication, and during an outage. Chrome used a per-run sandbox override in the managed test environment. The delivered workspace holds the report under `verification/runs/workflow-1796501077197/report.json`.

Twenty-one of the browser requests completed real Qwen calls. The 20 warm calls took 2.318–4.251 seconds, with a 3.329-second median. The first cold call took 21.578 seconds on the test host's Intel i7-1265U with about 31 GiB usable RAM. The deployed app can check and explain missing Google sign-in, and the Sheet protocol was tested against a local test double. Live Google routing verification requires the work-account Desktop OAuth setup above.
