# Gemini Web as a T3 Code agent

Run Gemini Web as an agent in T3 Code, on your own Google account, in a dedicated, visible Chrome window. T3 starts the browser when a task needs it, and the parent thread wakes when the task ends.

Tested on WSL2, Ubuntu x86_64, Node 24 and Google Chrome 152. Other machines are untested.

## How it fits together

```text
T3 Code
  -> wh-resident-acp            the agent T3 starts (webharness)
  -> Resident bus               part of the WebSession adapter, 127.0.0.1:3051 (webharness)
  -> Gemini Autopilot extension controls the Gemini page (gemini-autopilot)
  -> Gemini Web                 uses the WebHarness connector to work on your files
```

The bus and the T3 agent live in `webharness` because they run inside its adapter and follow its tool calls. The page control lives in `gemini-autopilot` because it is part of that extension. Both repositories are needed.

## Set up a new machine

You need:

- The `personal` profile of WebHarness, installed and running. See [Installation](installation.md).
- The WebHarness connector added to the Google account you will use. Type `@` in a Gemini chat to check that it is listed.
- `gemini-autopilot` checked out at a matching version.
- Google Chrome with access to the desktop display.

1. Add `WEBSESSION_RESIDENT_ENABLED=1` to `.env`, then run `webharness setup --profile personal` and `scripts/install-websession-adapter-user.sh`. If the adapter was already running, restart it with `systemctl --user restart websession-adapter.service`. Resident Mode works only in the `personal` profile.

2. Put the two commands on your path:

   ```bash
   ln -s "$PWD/bin/wh-resident" "$PWD/bin/wh-resident-acp" ~/.local/bin/
   ```

3. Open the dedicated browser:

   ```bash
   wh-resident browser open
   ```

4. In that window:
   - Sign in to Gemini.
   - Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select `gemini-autopilot/extension`.
   - Open the extension's side panel. Under **Gemini Web preferences > Chat behavior**, turn on **Resident on startup (dedicated browser only)** and allow access to 127.0.0.1.

   Turn that setting on only in this browser, never in your everyday Chrome.

5. Wait up to a minute, then check the connection and close the setup window:

   ```bash
   wh-resident browser status       # Gemini is connected.
   wh-resident browser down
   ```

6. In T3 Code, open the provider settings and add a local ACP agent with the command `wh-resident-acp` and no arguments.

7. Give it a small read-only task from a T3 thread. The browser should start by itself, and the thread should wake with the answer.

The sign-in and the extension stay in the profile, so steps 3 to 5 are needed once per machine.

## Daily use

| Command | What it does |
| --- | --- |
| `wh-resident browser status` | Shows whether it runs, its memory and whether Gemini is connected |
| `wh-resident browser open` | Opens the selected account and keeps the window open |
| `wh-resident browser up` | Starts Chrome with automatic idle shutdown |
| `wh-resident browser add second` | Opens a separate profile for one-time setup |
| `wh-resident browser use second` | Selects a configured profile |
| `wh-resident browser reload` | Restarts it with the current extension files |
| `wh-resident browser down` | Stops it |

## Launch and steer from another agent

In T3 Code, check the available providers with `orchestrator_capabilities`. On this installation, pass the following to `delegate_task`, replacing the sample task with the actual request.

```json
{
  "target": { "providerInstanceId": "acpRegistry_gemini_web", "model": "websession/resident" },
  "mode": "async",
  "task": "Read the current repository and summarize its test commands. Change no files."
}
```

Keep the returned childThreadId and taskId. One task runs at a time. Other tasks queue. T3 delivers the final answer to the parent automatically.

- To change the running task, run `wh-resident --steer-thread "$childThreadId" "Include the lint command too"` on the same machine. The bus rejects inactive or mismatched threads. Acceptance means the instruction is queued for the next tool response or continuation. The unscoped `--steer` targets whoever holds the tab.
- For a later turn, use T3's thread messaging. T3 may queue or interrupt a running ACP turn. To stop a child, use `task_cancel` with its taskId.
- Give Gemini absolute paths for other authorized repositories. Workspace context includes the local T3 command for listing and reading threads. To contact another thread, explicitly authorize the destination and message. Avoid waiting on the parent.

## Accounts

For a second account, run `wh-resident browser add second`, repeat the sign-in, connector and extension setup, then check `wh-resident browser status`. Use `wh-resident browser use main` to return to the original account. Each profile retains its own sign-in and Gemini chats.

The extension reads the English usage page at most once every five minutes per browser session. Before a task, the browser checks the higher of current and weekly usage. At 90% it prefers another configured account below the threshold. If all are near the limit it chooses the lowest usage below 100%. If all are full it reports the earliest reset. An unreadable page clears the stale reading and the active account stays selected.

Only configure accounts authorized for the same work. Switching can send recent prompts and replies to the other account. During an ACP session, the agent carries over up to 20 missed turns within a 24,000-character budget. It cannot recover that history after the ACP process exits.

## Model

Every message is sent on **Neon High**. The extension checks the model first and switches back if Gemini changed it. If Neon High cannot be selected, nothing is sent and the task fails with the reason.

At peak times Gemini can answer on a lower model, which nothing on this side can prevent. The reply then ends with a note, and Neon High is selected again before the next message. This check relies on the name shown on the page. It cannot see a change that Gemini does not show.

The model is set by `RESIDENT_MODEL` in `gemini-autopilot/extension/src/shared/resident.js`.

## Memory

The browser runs only while it is needed:

- It closes after 3 idle minutes. The next task starts it again in a few seconds.
- It also closes between tasks when it holds more than 1,200 MB.
- A window started with `browser open` stays open until you close it.

## Settings

Set these in the environment of `wh-resident` and `wh-resident-acp`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `WH_RESIDENT_BROWSER_IDLE_MIN` | `3` | Idle minutes before the browser closes |
| `WH_RESIDENT_BROWSER_MAX_MB` | `1200` | Close between tasks above this size |
| `WH_RESIDENT_SWITCH_AT` | `90` | Usage percentage that triggers account selection |
| `WH_RESIDENT_CHROME` | `google-chrome` | Chrome command |
| `WH_RESIDENT_BROWSER_DIR` | `~/.local/state/wh-resident-browser` | Profile and state folder |
| `WH_RESIDENT_URL` | `http://127.0.0.1:3051` | Resident bus address |

The profile folder holds a signed-in Google session. Do not copy, share or commit it. Sign in again on each machine.

## When something goes wrong

| Message | What to do |
| --- | --- |
| Google sign-in is needed | Run `wh-resident browser open` and sign in |
| Another Gemini tab is Resident | Turn off Resident in that tab |
| The page layout is not recognised | Google gave this account a different Gemini page. The extension needs an update; the details are in the ledger |
| Neon High could not be selected | Open the window and check the model menu |
| Gemini kept answering with an error | Gemini's own generic error repeated. Check the files, then retry |

Gemini's generic errors ("I encountered an error doing what you asked", "I'm having a hard time fulfilling your request") are retried: first in the same chat, then in a new tab. Three in a row, or more than eight in one task, end it.

The ledger is `~/.local/state/mcp-dev-bridge/websession-adapter/resident/ledger.jsonl`. It records prompts, tool calls, the model used and page details for failed sends. It contains your task text, so keep it private.

## Known limits

- One active Google account and one running task at a time.
- Automatic approval of permission cards has not been confirmed on a live card.
- Accounts that get the rebuilt Gemini page do not work yet.
