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

If a scheduled review ran while the app was idle, use **Reset demo data** to replay discovery from the beginning.

1. Read **Reconstructed from support cases**. In **Slack**, send “Where’s Groundswell?” Dottie offers **Get IT help**. In **Jira**, select **New Jira request** and submit the same question. The ticket starts **Assigned to Dottie** and the missing guidance appears under **Private analyst suggestion**. Assign it to **Demo Service Desk** to see the same ticket move to the human queue.
2. Open **Knowledge review** and click **Run review now**. Open the proposal from **GW-101** and check the employee confirmation beside the instructions. The source link opens the fictional ticket and its assignment history. Run review again and check for zero new proposals and zero duplicates.
3. Click **Edit** and change one sentence. For example, append “Use your usual work sign-in.” to the first line. Save with **Save draft**. Send fresh requests in Slack and Jira to confirm they still offer handoff. Return to the proposal and click **Approve and publish**.
4. Start **New thread** in Slack and send “Where do I find the donation matching app?” Create another Jira request for “How do I find Groundswell in Okta?” Compare the exact edited instructions and **KB-001 · Revision 1** in both channels. Slack shows an employee-visible reply. Jira shows a private suggestion until the analyst acts on **Send reply to employee**.
5. In that successful Slack thread, send “I don’t see People Incorporated Apps.” Click **Get IT help** and open the resulting ticket link. Look for the original question, the failed step in the employee’s wording, and its assignment to **Demo Service Desk**. A repeated handoff reuses the ticket.
6. Optionally use **Edit as draft** on the published article and confirm the previous revision still answers fresh requests while the edit is pending. **Retire article** removes it from fresh answers and retains its revision history. **Reset demo data** backs up this instance's SQLite state in its `backups/` subdirectory and restores the fictional starting state.

The scheduled review runs every 15 minutes by default. Expand **Review schedule** in Knowledge review to change the interval or pause it. **Run review now** invokes the same job. To exercise the timer quickly, start with fresh fictional state, set the interval to five seconds, save, and watch for **Scheduled review**.

## Data sources

Slack, Jira, and the knowledge review table are simulated. SQLite stores the rehearsal threads, assignments, and review history at `state/demo.sqlite3`. The model interprets the employee's wording and recent messages through Ollama on loopback. The app uses that intent and the evidence in the request to select the application's active approved revision. Reviewer titles and instructions remain editable, and titles do not control retrieval scope.

**Data sources** shows the SQLite path, the designated private Sheet and Confluence snapshot, and the last Sheet access result. The routing adapter looks up the relevant provisioning or support owner from a fresh Sheet read at handoff. When a rule is missing, ambiguous, or unavailable, the ticket records the reason and uses **Demo Service Desk**. Routing rules never supply published knowledge directions.

The workspace's `routing-data/sheet.json` points to the existing native Sheet. It is kept with local data. On a fresh checkout, use a local `routing-data/sheet.json` with a `spreadsheet_id` for the authorized Sheet. The **Ticket Assignment Guide** tab uses the headers in `routing_guide.py`.

For Windows runtime access, enable the Google Sheets API in a Google Cloud project for your work account. In **Google Auth Platform → Clients**, create a **Desktop app** OAuth client and save the downloaded JSON as `routing-data/google-oauth-client.json`. If the Google Auth audience is External and the app is in Testing, add your work email as a test user. In the demo, open **Data sources → Connect Google Sheets** and sign in with the owner account. **Verify Sheet routing** creates two fictional Jira handoffs in an isolated SQLite directory, checks that the second uses an edit to one temporary Sheet row, and clears that row. Use **Paste or import guide** to append eligible new rows while preserving edits to existing rows.

For a separate rehearsal, change the port and state directory. Choose a new subdirectory inside the demo. For an outage check, point `--ollama-url` at an unused loopback port. The app will show the connection failure and still offer a human handoff.

```powershell
py -3.12 -B app.py --port 8766 --state-dir verification/my-rehearsal/state --no-sheet
```

## Repeat the browser checks

With Chrome installed and the local model ready, run the browser harness with Node.js 22 or newer. Use the loopback port where your Ollama model is available. Each case launches its own app state and Chrome profile under `verification/runs/` and writes a JSON report there.

```powershell
node verification/run.mjs http://127.0.0.1:11435
```

## Verification on this machine

Headless Chrome 158 passed 19 checks in isolated state. Tests covered Claude and Groundswell from both flagging and scheduled review, title and revision separation, draft gating, privacy, the provided Slack conversation examples, and Jira's `wheres groundswell` before publication, after publication, and during an outage. Chrome used a per-run sandbox override in the managed test environment. The delivered workspace holds the report under `verification/runs/workflow-1796501077197/report.json`.

Twenty-one of the browser requests completed real Qwen calls. The 20 warm calls took 2.318–4.251 seconds, with a 3.329-second median. The first cold call took 21.578 seconds on the test host's Intel i7-1265U with about 31 GiB usable RAM. The deployed app can check and explain missing Google sign-in, and the Sheet protocol was tested against a local test double. Live Google routing verification requires the work-account Desktop OAuth setup above.
