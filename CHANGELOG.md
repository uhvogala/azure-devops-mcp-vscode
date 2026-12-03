# Change Log

All notable changes to the "azure-devops-prs-mcp" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [0.0.95]

- Resolve, reactivate, or change the status of Azure DevOps PR discussion threads in the review cards, inline diff comments, or via the confirmed `update_pull_request_thread_status` MCP tool.

## [0.0.94]

- Fix Copilot agent-host startup when it launches the discovered MCP definition without resolving it first. Keep sign-in on demand and the local bridge token out of the published launch definition.

## [0.0.93]

- Add project-wide approval discovery, exact approval reads and explicitly confirmed approve/reject decisions using the signed-in user; preserve multi-approver state and refuse changed/non-pending approvals.
- Add pipeline resource-ID discovery and confirmed per-pipeline resource grants/revocations, with preflight state checks and read-back verification. Never grant all-pipeline access, alter roles/checks, or override inherited authorization.
- Verify request paths/bodies, confirmation gates, stale state, denial handling, inherited access, revocation and multi-approver behavior through local HTTP contract tests and bundled MCP discovery. No live approvals or resource permissions were changed.
- Record successful live Azure monitoring of MobileApp unit-test run 141689 on develop: the installed 0.0.92 native listener delivered Succeeded while other feature work continued.

## [0.0.92]

- Promote bounded pipeline watches, direct MCP waits and the native tracked-terminal completion listener to the default feature set; preserve terminal visibility preferences and make host/Stop limitations explicit.
- Rename prototype inspection to `inspect_pipeline_listener` and reject ambiguous native listener targets before starting monitoring.
- Disable custom MCP Tasks and runtime companions by default behind `azure-devops-mcp.experimentalPipelineListeners`; ordinary connections use standard MCP stdio. The experimental install command is hidden/guarded, and already-owned companion bootstraps become inert when the opt-in is off.
- Verify default and experimental catalogs against the bundled server, preserving local simulation, bounded lifetime, cancellation, credential isolation and protocol tests. Runtime companion delivery, Windows execution and live Azure watching remain unverified.

## [0.0.91]

- Correct runtime-extension diagnostics to read the registered `chat.canvases.enabled` setting and report its key without changing host configuration.
- Record installed macOS simulation evidence: the native wrapper received the host token, launched the tracked terminal in one call, returned control, and delivered completion during active chat. Runtime companion discovery and idle/Stop behavior remain unverified.

## [0.0.90]

- Add a native VS Code language-model tool that can start a bounded watch and invoke the tracked terminal internally using the host-issued invocation token; never accept tokens through MCP arguments.
- Add MCP host diagnostics and experimental runtime companion routes for native tool execution and client-owned tasks, including local simulations, cancellation, and guarded companion installation/refresh.
- Keep nested completion, runtime discovery, and automatic client-task continuation explicitly unverified pending installed-host tests after reload.

## [0.0.89]

- Expose MCP wait arguments as top-level object properties so agent hosts can call the direct-wait and native-Tasks prototypes; retain watch-ID or complete-run validation and add bundled discovery coverage.

## [0.0.88]

- Prototype bounded, extension-owned pipeline watches with watch/list/stop MCP tools, silent authentication and a bundled result-waiting CLI.
- Return a narrow, result-only handoff for an agent's tracked terminal, allowing native process-completion notifications without exposing Azure credentials or cancelling runs.
- Document window-scoped lifetime and unverified idle/Stop/disconnect behavior; verify controlled watcher, bridge, CLI and active-conversation completion paths.
- Add one-call direct MCP waits and a protocol-scoped native MCP Tasks experiment with plain-wait fallback, bounded lifetime, status notifications, cancellation and result retrieval.
- Add a local simulation tool for post-reload comparison without Azure access, and label which delivery approach produced each result.

## [0.0.87]

- Add pipeline run-status and bounded task-log chat cards using the existing PR card theme, with task timelines, manual refresh, and Azure DevOps links.
- Add log paging, copy, line numbers, timestamps, and warning/error highlighting while rendering untrusted log content as plain text.
- Expose explicit show tools for cards and retain quiet JSON tools for analysis and in-card navigation.

## [0.0.86]

- Use an explicit pipeline-definition sort order so timestamp continuation tokens can be followed without ambiguity.
- Translate zero-based log offsets to Azure DevOps' one-based inclusive ranges, preventing duplicated lines and oversized reads at nonzero offsets.

## [0.0.85]

- Preserve Azure DevOps pagination headers when listing pipelines and runs, with HTTP-level regression coverage for continuation tokens.
- Adjust log-range boundaries and add initial single-line and paged-read regression coverage.

## [0.0.84]

- Add CI pipeline discovery, execution, cancellation, run timelines, and bounded log-reading MCP tools using the existing Microsoft session.
- Add confirmed, revision-checked definition edits and conflict-safe Azure Repos pipeline YAML commits, preserving secret variables.
- Advertise PR and pipeline support in extension discovery, MCP server metadata, and tool titles while keeping existing extension and provider IDs.
- Publish structured agent workflows in the MCP initialization response, with PR-to-CI diagnosis, ID and input guidance, confirmation requirements, safe retries, and untrusted-content handling.
- Verify agent-visible instructions and pipeline tool schemas against the bundled server over MCP stdio before authentication.

## [0.0.83]

- Start Microsoft sign-in when an explicit MCP tool cannot recover its session silently, and share the attempt across concurrent calls.
- Resume pending token lookups after successful sign-in, respect token expiry, and report cancellation or bounded authentication and network timeouts instead of leaving commands stuck.
- Keep background authentication silent and retain rate-limited sign-in notifications.

## [0.0.82]

- Include linked Azure DevOps work-item descriptions in MCP pull request results.
- Return work-item descriptions, acceptance criteria, and repro steps from `query_work_items`.

## [0.0.81]

- Cache healthy Azure DevOps tokens between review polls and show a rate-limited sign-in notification when authentication is unavailable.
- Keep interactive sign-in limited to a user-selected action.

## [0.0.80]

- Split card rendering from quiet pull request reads to prevent empty or unintended MCP App views.
- Add `get_pull_request_summary` for JSON-only inspection, reloads, and mutation verification.

## [0.0.79]

- Refresh active review cards when any displayed pull request content changes, including title, description, status, target branch, reviewers, and work-item details.

## [0.0.78]

- Add `update_pull_request` for confirmed title, description, and target-branch edits to active pull requests.

## [0.0.77]

- Match the chat review root layout to the Activity Bar by removing its chat-only outer panel.

## [0.0.76]

- Restore the chat card's two-tone hierarchy by using the chat surface around the widget card.

## [0.0.75]

- Match the chat card document canvas to the card surface to remove its visible dark frame.

## [0.0.74]

- Let chat pull request cards use the full host width and keep compact file actions inside their rows.

## [0.0.73]

- Use one theme-aware stylesheet for chat and Activity Bar pull request cards, including compact changed-file rows.

## [0.0.72]

- Support work-item discovery and linking across authorized Azure DevOps projects.
- Show linked work items in chat and Activity Bar pull request review cards with browser links to Azure DevOps work-item pages.
- Prompt agents to offer optional work-item linking when it improves pull request traceability.
- Derive MCP runtime versions from package metadata and keep the review-card resource URI stable.

## [0.0.71]

- Add MCP tools to query project work items, inspect pull request work-item links, and link approved work items when creating or updating a pull request.

## [0.0.70]

- Refresh Azure DevOps access tokens from the active VS Code Microsoft session so expired MCP credentials recover without reloading VS Code.

## [0.0.69]

- Redesign pull request review cards with VS Code-native surfaces, compact approval rows, and inline checkoutable branch links.

## [0.0.68]

- Keep Activity Bar loading status within the selected repository row.
- Compact changed-file rows into stable review, metadata, and icon-action columns at all widths.

## [0.0.67]

- Center deleted, submitted, and no-selection status messages in pull request cards.

## [0.0.66]

- Use Azure DevOps `heads/...` ref filters when loading draft changed files.

## [0.0.65]

- Load only the selected source and target refs when preparing draft changed files.

## [0.0.64]

- Show Activity Bar loading feedback while selecting repositories and pull requests, and select a workspace repository by default.
- Show complete changed-file paths on hover and render comments positioned on either diff side.
- Mark submitted draft cards as submitted instead of deleted.
- Guide agents to reuse existing sign-in sessions and obtain text-review confirmation before submission.

## [0.0.63]

- Compare pull request and draft changes from the Git merge base so target-only commits do not appear as PR changes.

## [0.0.62]

- Wait for Git repository initialization before loading Activity Bar pull request views.
- Show the current local branch on checkout controls when review cards first open.

## [0.0.61]

- Keep checkout buttons synchronized with the current local Git branch after card refreshes.

## [0.0.60]

- Fix Git repository state subscriptions so the Activity Bar views activate correctly.

## [0.0.59]

- Require VS Code's built-in Git extension for repository discovery, checkout, and local pull request refreshes.
- Remove duplicate Git subprocess fallback paths.

## [0.0.58]

- Use VS Code's Git API for workspace repository discovery, local repository refresh identity, and pull request branch checkout when available.

## [0.0.57]

- Refresh open pull request cards immediately after local Git repository changes, while retaining the remote-push polling fallback.

## [0.0.56]

- Exclude folder entries from changed-file cards.
- Refresh open pull request cards when the source or target branch advances.
- Transition submitted drafts directly to their live pull request card.

## [0.0.55]

- Show the complete source-versus-target file comparison in pull request cards, including changes from earlier PR iterations.

## [0.0.54]

- Improve Marketplace discovery with Azure and SCM categories, targeted search keywords, and a clearer extension description.

## [0.0.53]

- Add one-call workspace Azure DevOps repository discovery for agents.
- Guide agents to use the active workspace repository before repository-scoped pull request tools.

## [0.0.52]

- Center file-row details and actions in review cards.
- Clarify sign-in prerequisites in user and agent guidance.
- Refresh documentation for interactive cards, shared drafts, and Activity Bar workflows.

## [0.0.51]

- Add Activity Bar draft management beneath the active pull request list.
- Reuse the editable draft card across chat and the Activity Bar.
- Synchronize local draft descriptions and add draft deletion from cards and the native list.
- Add revisioned shared state for synchronized reviewed-file status and future card state.
- Improve interactive card guidance, styling, and file-row alignment.
- Add Marketplace metadata, MIT license, GitHub Actions CI, and tag-triggered release packaging.

## [0.0.2]

- Use VS Code's Microsoft authentication provider for Azure DevOps user sign-in.
- Remove Microsoft Entra client ID and tenant configuration requirements.
- Remove extension-managed MSAL token caching.

## [0.0.1]

- Initial release.