---
updated: 2026-10-29
---

# Regent architecture

Regent is one runtime with Slack, MCP and CLI interfaces. The official Claude Code CLI
executes agent work; project repositories supply their own instructions, skills and MCPs.
Branded client distributions live in their owners' repositories, independently of the execution engine.

## Request flow

```mermaid
flowchart LR
    Slack[Slack adapter] --> Core[Core]
    MCP[MCP adapter] --> Core
    CLI[CLI] --> Core
    Core --> Runner[Official Claude CLI]
    Core --> Store[SQLite store]
    Runner --> Project[Source checkout or worktree and project MCPs]
```

Adapters authenticate the caller, translate input into `Inbound` and present `Output`.
The core owns run/session state, cancellation, budgets, project selection and tool policy.
An adapter cannot authorize an operation merely by hiding its button or tool description.
Transport-specific checks coexist with core authorization and validated tool arguments.

## Module boundaries

| Location                                           | Responsibility                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `src/server.ts`, `src/mcp-server.ts`, `src/cli.ts` | Stable executable entrypoints.                                                        |
| `src/runtime.ts`, `src/startup.ts`                 | Shared server composition, CLI compatibility, validated ports and cleanup.            |
| `src/core/`                                        | Runs, sessions, history, project context, shared activity views and tool schemas.     |
| `src/execution/`                                   | Official CLI subprocess, event decoding, environment boundaries and composed prompts. |
| `src/adapters/slack/`                              | Slack events, identities, message formatting, streaming and reconnects.               |
| `src/adapters/mcp/`                                | External MCP tools, OAuth, client bridge and progress resources.                      |
| `src/adapters/http*.ts`                            | Loopback HTTP transport and connection lifecycle.                                     |
| `src/storage/`                                     | SQLite state, durable deliveries and shared redaction.                                |
| `plugins/executor/`                                | Executor protocol, default communication policy and permission hooks.                 |
| `plugins/regent/`                                  | Generic client manifest, delegation skill and installation guide.                     |

The core and storage do not import Slack/MCP SDKs or adapter implementations. CI checks this
boundary. Configuration, the runtime and adapters assemble implementations; there is no
service locator or separate daemon for each interface. The same SQLite file has one runtime
writer. CLI checks alongside a running server use a separate `REGENT_DB`.

## Lifecycle and state

Slack and MCP server modes share `createRuntime`. Startup acquires the SQLite runtime claim,
starts configured listeners and adapters, then recovers interrupted work. Failed startup
cleans up resources already created. The access-policy SIGHUP handler belongs to this runtime and is removed first, including failed startup.
Idempotent shutdown cancels work, drains durable output, stops Slack, closes HTTP and finally closes SQLite.
WebSocket upgrades are closed too; HTTP server close alone is insufficient.

Preserve `log/v2.sqlite`: its historical filename is part of deployed instance configuration.
Schema migrations are versioned in the store. Keep migrations compatible with existing state;
folder moves do not justify deleting databases, conversations or worktrees. Back up SQLite before
a schema upgrade; older runtimes reject newer schema versions, so do not downgrade against a
newer live database or restore an old snapshot over newly accepted work.

## Execution and data boundaries

Regent does not classify natural-language requests. Ordinary messages use the same task
profile and reach Claude unchanged, apart from explicit repository selection. Claude uses
conversation and repository instructions to decide whether to answer, investigate,
implement or validate. Investigation is not a prerequisite for an edit. Optional MCP intent
arguments and slash prefixes select the model and time limit for that message only; they
grant or remove no tools, infer no authorization and do not carry over from an earlier
message. Existing stored profiles and public tools remain compatible.

The runner launches the unmodified official CLI. There is one execution mode. A conversation
starts in the selected project's shared checkout without a worktree and answers from there.
To change code, the executor calls the CLI's native `EnterWorktree` with the name Regent
assigns the conversation; the same session continues in that worktree, and later runs start
in it with `--worktree`. The CLI does not choose where it lives: the executor plugin's
`WorktreeCreate` hook asks the core, which creates it from the project root at
`.worktrees/<name>` and returns that path. A session that moved into a submodule therefore
still gets its worktree at the project root, never inside the submodule. Worktrees the CLI
created under `.claude/worktrees/` before this stay where they are. `src/core/execution-context.ts`
selects the location and `conversations.session_cwd` binds the persisted CLI session to it
(schema 12). `conversation_worktrees` (schema 13) records each conversation's worktree and
when it was last used; Git remains the source of truth for what exists, and
`pnpm regent worktrees` lists them.
A directory change starts a fresh CLI session with a bounded prior-request/result handoff;
the Regent conversation, history, caller and queued work remain the same. A turn handed to
a queued continuation closes its activity without posting a reply. Agent runs keep the
CLI's auto memory: it lives outside the worktree, is shared by every conversation of the
project, and its directory is writable like a scratch location. Legacy sessions
resume only when their existing worktree matches; a removed worktree is recreated only when the
executor enters it again.

Slack history has no conversation-wide 2,000-message or 200,000-character rejection.
The redacted snapshot is retained for the run; previously delivered messages are filtered
before packing recent context. The prompt body has a 60,000-character history budget,
independent of Claude's token window. Omitted contents remain available through the internal
`regent_read_history` reader, in pages of at most 16,000 characters, scoped to the active
run token. Only complete delivered messages are acknowledged. Missing history and pagination
failures remain explicit errors, rather than silently returning an incomplete snapshot.

Attached Slack files never travel in the prompt. The history lists each one with its id,
type and size. Before a turn starts, the core downloads the files of its pending messages,
at most ten per turn and 50 MiB each, to `log/attachments/<conversation>/<file>/`, outside
every repository and worktree, and appends the absolute path; the executor opens them with
its own tools, and Regent neither converts nor unpacks them. A failed download is stated
in the entry without failing the turn. The internal `regent_get_attachment` tool repeats
the download on request and accepts only file ids present in the active run's snapshot,
image originals included. Download URLs are refreshed from Slack and the bot token stays
in the adapter. Contents are user data and are not redacted on disk. A conversation's
attachments are removed on reset, on worktree cleanup and seven days after their last use.

For outgoing Slack attachments, the internal `regent_share_files` tool gives an active run a
private temporary staging directory. It accepts regular files by name, up to ten and 50 MiB
per upload. The Slack adapter uses `files:write` to upload and share the batch in the run's
reply destination. Credentials stay in the adapter. Confirmed names are reused within a run
and the staging directory is removed at turn teardown. Text replies still use `regent_reply`.

The official CLI still owns automatic compaction. A failed resumed execution may retry once
in a fresh CLI session only for a recognized context overflow, before any agent tool use,
with current authorization and remaining time/cost budget. The conversation, intent,
repository environment and worktree remain unchanged; the retry receives prior decisions,
bounded history and the original request. A known-full session is detached for the next
human continuation when recovery is unsafe or fails. Its transcript and project files are
not deleted. Quota, authentication, rate, budget and unknown compaction failures do not
trigger this recovery. The total run deadline also bounds history loading.

The inactivity watchdog follows the CLI's structured live background-task snapshots.
While non-ambient background work remains active, a quiet parent stream is a valid wait;
the configured total run deadline and user cancellation still apply. When the live set
empties, ordinary inactivity detection resumes, including after an intermediate result.
Older CLIs without snapshots use task lifecycle events and structured shell background
results; command output text alone never exempts a run from inactivity detection.

`execution_failure` events distinguish provider context, provider quota, request rate,
authentication, Regent budget and Slack history failures. The runner preserves error result
text even when the CLI reports subtype `success` and exits nonzero. Deadline and
inactivity interruptions, unexpected process exits, invalid events and startup failures
also produce a terminal notice marking the work incomplete. A user stop takes precedence
over a concurrent executor error, preserves queued work and does not trigger recovery.
Slack persists terminal notices through durable delivery; MCP clients must report failures
instead of presenting a partial `result` as completed work. Failed and interrupted MCP run summaries expose optional
`failure.source`, `failure.code` and `failure.message`, including provider reset text when
available. Cost and token usage cover all attempts; successful recovery is not reported as
a terminal failure. Tests simulate these conditions and do not claim to exhaust a real
provider context window or subscription quota.

Core/hook policy keeps two boundaries around that freedom. Edit tools write only inside the
conversation's worktree, once entered, or in scratch locations (the system temporary directory
and the conversation's own attachment directory); `EnterWorktree` is accepted only for the conversation's
own worktree and `ExitWorktree` is refused, except to leave a linked worktree Regent does not track. A run that
answers normally but ends with an editing or worktree tool refused and never working afterwards
is recorded as a `run_blocked` event, counted in `/metrics` (`regent_runs_blocked`), flagged in
`pnpm regent runs`, and announced in `slack.alerts_channel` when one is configured; its state
stays `completed`, so clients see no new state. Each run also snapshots `git status` of the
project's shared checkout when it starts and again when it ends (`src/core/shared-checkout.ts`);
entries that appeared in between, outside `.worktrees/` and `.claude/`, are recorded as a
`shared_checkout_changed` event and announced in the same channel. A concurrent run of the
same project can be the source, which the notice states. A command run from the project's shared checkout
may read, build, fetch, pull and reinstall the committed lockfile, but recognized Git state
changes, other package installs and output redirected outside the worktree are refused,
because every conversation reads that checkout. A new project created elsewhere in the
workspace is not a shared checkout. These are heuristics over the command text: an elaborate command can still write
there, so the instruction remains the rule and the check its safety net. `regent_git_read` executes bounded read-only Git argv
without a shell, disabling executable Git filters, fsmonitor and external diff/textconv.
It receives a minimal environment, not transport credentials. Trusted project hooks and MCP
implementations still execute under the operator's account; these guards are not an OS sandbox.
External services/database credentials must enforce their own data permissions.

The selected project's environment and connections load for every run, preserving shared
root context for registered Git submodules. Runs in the shared checkout never prepare nested
worktrees. The conversation's worktree starts without submodule checkouts: the executor decides, from the
prompt and repository instructions, which submodules a request needs and calls
`regent_use_repo` for each, which checks out that submodule and its enclosing ones at the
parent's pinned commits. A new checkout with a `pnpm-lock.yaml` also gets `pnpm install`, so
the executor can run the project's checks and app. The policy only inventories the worktree: file tools aimed at a
pending submodule are denied with that instruction or the shared-checkout path for reads,
and unavailable ones stay denied. Commands that reach a submodule only through their text
are not inspected. On resume, the inventory also copies newly provisioned ignored setup
files listed in each existing checkout's `.worktreeinclude`, while preserving files already
present in the worktree. Submodule membership and Git storage are verified against the
conversation worktree's registration, independently of the shared checkout's current
branch. Retiring a submodule upstream does not invalidate existing conversations or their
initialized nested checkouts. Missing or replaced source checkouts leave unprepared
submodules unavailable without blocking unrelated tools. Failed inventory attempts can
be retried within the same turn.
Independent repositories get their own context and connections. MCP availability inside the
executor is independent of the host chat's connections. Tools and public session contracts
remain compatible when source files move.

The initial request selects the conversation's project. Later explicit selections and
`regent_use_repo` may resolve services and registered submodules in that same project,
but reject a different independent project before changing state or queuing work. In
Slack, a different independent project is reached through a confirmed new thread
(`src/core/thread-proposals.ts`, schema 14 `thread_proposals`): the executor calls
`regent_propose_thread`, or the requester selects that project with `repo:` in the
thread, and Regent posts a proposal with "Abrir hilo nuevo" and "Seguir aquí" buttons.
Only the requester who triggered it can press them, the first press wins, and nothing is
opened without the open button: a text reply leaves it pending. Opening posts a new
top-level message in the same channel or DM, starts a conversation there bound to the
other project with the proposal's summary, and links both threads. Anything inside the
current project, including submodules, services and worktrees, is refused, as is a second
proposal while one is pending, a repeat right after the requester chose to stay, and a
proposal for a project whose thread already exists, which returns its link. Proposals
expire after a day. MCP clients use `regent_start` with `repo`. Execution-profile
changes within the selected project retain their normal handoff and authorization checks.

Repository instructions guide the development and validation appropriate to a request.
The optional `regent_status.phase` labels transitions for immediate progress updates; repeated
updates remain throttled. A phase label neither authorizes an action nor proves a check passed.
It is presentation metadata for the active run, not a persisted workflow or approval gate.
Runtime workspace preparation uses the shared activity timeline, including success/failure;
it does not post a separate conversational notice. Slack delivery and MCP replay use the
same activity state, without publishing workspace paths or setup values.
Routine status, queue and retry updates use that activity timeline too. Slack does not
publish heartbeat messages, partial prose or intermediate model narration. The executor
saves a complete user-facing response in the user's language through `regent_reply`;
each replacement is redacted and persisted as a `reply_prepared` event before the tool
acknowledges it. Later tools or short closing messages cannot overwrite that response.
At the end, the core adds verified runtime outcomes and uses the existing durable
paginated delivery. No schema migration or client-plugin update is required.
The internal executor's [Stop hook](https://code.claude.com/docs/en/hooks#stop) asks the
authenticated `/completion-check` to require consolidation when the reply is missing.
Human waits, context handoffs and live non-ambient background work may end an intermediate
turn without a reply. Preparing a reply while background work remains active is rejected.
An executor advertising the reply tool or checked by the Stop hook cannot complete
successfully without a saved reply. Thinking, subagent text and tool results are never
used as an implicit reply. Routine progress belongs in `regent_status`. Explicit questions, actionable
notices (including context recovery and execution limits) and final outcomes remain
conversational messages. Legacy heartbeat receipts are retained only for cleanup.
The 45-second heartbeat renews native `processing` status while a run is active,
including silent waits for background work. A user stop updates the existing activity
card and clears the native loader without posting cancellation acknowledgements or
partial replies to Slack. Partial results remain stored and available through MCP.
The user-stop marker survives durable delivery retries; executor-requested cancellation,
timeouts and failures retain their terminal notices.

Prompts guide behavior; hooks and authorization enforce their documented checks. Hooks are
not an operating-system sandbox. Never read or transfer Claude credentials. Keep runtime
secrets out of client plugins. Tool event persistence retains activity metadata and allowlisted
command summaries; raw tool arguments and results are not retained. Structured secret keys and
text patterns are redacted before persistence. Arbitrary unlabelled prose is not guaranteed to
be secret-free, so avoid collecting unnecessary content.

Repositories own application previews through their hosting provider, including deployment,
authentication and verification. Regent supplies no preview gateway or process manager.
A provider's ready deployment does not establish that a protected view or its data works;
the executor follows project guidance and reports actual evidence and access limitations.
The external reverse proxy publishes only MCP/OAuth routes; internal tool and health
routes stay local. `/completion-check` is authenticated by the active run's token.

Remote publication uses `regent_git_publish` from the conversation's worktree. GitHub
PR state is read before a push: a closed or merged PR requires a new branch and PR.
After pushing, the remote tip and PR head are checked separately; a racing merge or stale
GitHub response is never reported as a verified PR update. Remote deletion requires the
tip to be preserved by another remote branch or a known closed PR ref, excludes the
branch being deleted and the remote HEAD alias from that proof, and uses an exact lease.
The default branch and branches with open PRs are protected. Recognized shell push and
GitHub branch-deletion commands direct the executor to this tool; hooks remain heuristics,
not an operating-system sandbox. This tool does not merge PRs or infer authorization.

An explicit worktree-removal request uses `regent_cleanup_worktree`, scoped to the
active conversation. It defers execution until the official CLI exits; core performs
cleanup from the shared checkout, not from the directory being deleted. It inventories
registered nested checkouts, requires clean tracked/untracked state and verifies new work
against freshly fetched remote refs. Unchanged pinned submodule baselines retain their
existing local branches without requiring a current remote branch to contain old history;
a pin with no local branch must be contained by a fetched remote ref. Explicitly supplied PR refs support squash merges
whose source branches were removed; they are fetched once, without PR polling.
Unknown locks, live CLI/processes, unique local commits, unavailable remotes and unsafe
paths block cleanup. Only stale recognized native locks are released. Registered nested checkouts are removed before the parent.
Success clears the CLI session pointer while preserving the conversation, history,
branches and remote commits. MCP returns additive `run.cleanup`, and the runtime supplies
the actual cleanup result before the executor report, preserving outcomes of other
requested actions such as PR closure or branch removal. A blocked cleanup does not
erase those outcomes. Cancellation/shutdown abort cleanup. A partial
I/O failure stays pending and can be retried. Merge/PR closure, reset, idle time and run
completion alone never trigger removal. No watcher or scheduled cleanup is installed.

## Configuration and runtime resources

`access_policy_file` optionally selects a separate, strictly validated `config/access.yaml`.
The runtime loads it before accepting requests and reloads it only on an explicit `SIGHUP`, without
restarting executors. File edits alone do not apply permissions; there is no polling or access-file
watcher. `src/access.ts` owns file validation and reloading; `src/core/access-policy.ts` exposes
an immutable shared snapshot to the core, Slack and OAuth. Invalid runtime edits retain the last
valid snapshot. Queued authorization is per run author; withdrawal interrupts only those queued
runs and preserves active runs. CLI loads once. Legacy inline lists stay boot-only. See the
[configuration guide](config/README.md) for migration, list semantics and path resolution.

`config/regent.yaml`, `config/access.yaml`, custom communication instructions and `.env` belong to the operator and
remain ignored. `config/regent.example.yaml` is the public template. The bundled default policy
is `plugins/executor/communication.md`; `config/communication.example.md` links to it as a copyable
template. Mandatory runtime resources ship with Docker and are tested inside the built image.

## Extending Regent

- A channel integration supplies `Inbound`/`Output` and caller identity; reuse core execution.
- A core tool defines its schema in `src/core/tool-schemas.ts`, then implements authorization
  and behavior in the core. Both HTTP registration and dispatch use the same schema.
- A lifecycle resource belongs to shared runtime cleanup, including failed startup.
- A persistence change requires migration and restart/recovery tests against previous state.
- A client skill change belongs in its client plugin; project-specific instructions stay in
  the target repository. Executor hooks do not embed business dashboards or data dictionaries.

Use focused regression tests for changed behavior. Fixtures simulate providers without tokens;
real provider checks are opt-in under `test/smoke/`. See [CONTRIBUTING.md](CONTRIBUTING.md).
