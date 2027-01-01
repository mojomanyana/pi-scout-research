# pi-scout-research

Scout provides a portable Pi research skill, source snapshots and private briefs. Its optional Docker worker lets an agent delegate a public research question through one tool, `scout_research`. Released under MIT.

The skill does not depend on Principal, pi-daddy or skill-harness. Those packages can use Scout through normal Pi tool discovery and governance. Scout uses **contextual deferred tool activation** (no Scout tool is declared to the model on an ordinary coding turn; see [Tool activation](#tool-activation)), deterministic parallel URL fetching (`concurrency=4`), research using the active Pi model by default (choose another in Dashboard Settings or set `scout.model` in `ecosystem.json`), and optional Docker isolation (pinned `node:24.19.0-bookworm-slim` with automatic stale-image pruning).

For the complete ecosystem, follow the [Pi ecosystem quickstart](https://github.com/mojomanyana/pi-daddy#start-here).

## Use from Pi

Install Scout:

```bash
pi install npm:pi-scout-research
```

Start Pi (or `/reload` an idle session) and ask Scout a public research question. No environment variables or separate build command are required. On first open-web use, Scout finds Docker, builds its pinned worker from the installed package, and reuses that image on subsequent calls.

### Direct Official-Docs Mode (No Docker Required)

If Docker is closed or unavailable and you supply explicit `sourceUrls` (official documentation URLs), you can opt into SSRF-safe direct HTTPS fetching via `~/.pi/agent/ecosystem.json`:

```json
{
  "models": { "fast": "fireworks/accounts/fireworks/models/glm-5p3-flash" },
  "scout": { "directUrls": true }
}
```

Or per-session via `PI_SCOUT_DIRECT_URLS=1`. Direct mode only fetches explicitly supplied `https://` URLs after DNS resolution checks block localhost, RFC1918 private IPs, link-local/cloud metadata (`169.254.169.254`), and private IPv6 ranges (15 seconds per page, no cookies). Of a page above 16 MiB the first 16 MiB are used, and the brief says so. Open-ended web search still requires Docker isolation.

In direct mode Scout asks the model to select exact, short lines from the displayed passages. They are the parts of the pages that fit the question best; when a page is longer, the result says how much of it was read. When there is no part of a page to show, or none fits, Scout makes no model request and says why. For HTML, these lines come from normalized text. Inline formatting stays within a statement and preformatted code keeps its line breaks. Check the original page for layout or visibility.
The quoted text becomes the finding. An extract that is not one exact line is kept as an unverified claim and costs no
other extract. Free-form responses stay unverified in the private brief. Of an answer that was cut, the complete extracts count.
An unavailable page, a different release in the supplied URL, a prompt limit or an unresolved gap
keeps the record incomplete. With usable extracts Scout returns a partial result. With no verified
extract it returns an error and a reference to the incomplete record when one could be saved.
A complete record still requires review for relevance, currency and conflicting evidence.

Choose your normal Pi model. Ask, for example: “Use Scout to compare the current Node.js support policies for these two public libraries. Give me the relevant sources and uncertainty.” No special skill sequence is required. Scout captures the parent's selected model and thinking level at dispatch. Each model turn uses Pi's native provider/authentication support in the parent and consumes its normal usage allowance. Credentials stay outside the container.

The tool accepts `question`, `scope` and optional `sourceUrls`. Send public material only. If you already know the relevant official documentation pages, provide their HTTPS URLs (up to 100 different ones, without credentials, spaces, control characters or fragments). With supplied URLs, the current worker limits research to those pages and the supplied catalog. It reads each applicable URL once, keeps the whole page and shows the model the passages that fit the question best. The model can read on at any place of a page and cite it. A supplied-URL search allows up to twelve model calls within the shared request allowance. Citation line numbers refer to the retained passage, or to the whole page when the quote was read there. The saved brief records unread pages and explicit release mismatches. For open-ended discovery, omit the URL list. A supplied URL does not verify publisher identity. Offline mode does not accept public source URLs or fetch them.

Scout saves a private brief under `~/.pi-scout-research/briefs/` and returns its saved path, exact reference and cleanup confirmation. A returned result may be complete or incomplete: a saved partial brief with a citation-checked supported or conflicting finding returns normally, lists its gaps, and retains its incomplete status. An incomplete brief without such findings still signals a tool error. `PI_SCOUT_BRIEFS` can select another operator-owned root. Current-branch references are restored into Pi context after reload or compaction; brief bodies are retrieved only when needed. Notes from abandoned branches are not selected. Briefs are evidence, not approval or training labels.

WSL automatically uses Docker Desktop's Windows client when the Linux client is missing or is the WSL integration placeholder. If an existing Docker client cannot reach its daemon, Scout reports that problem rather than choosing another daemon. Advanced operator overrides remain available:

```bash
export PI_SCOUT_DOCKER_PATH='/mnt/c/Program Files/Docker/Docker/resources/bin/docker.exe'
export PI_SCOUT_DOCKER_HOST='npipe:////./pipe/dockerDesktopLinuxEngine'
```

`PI_SCOUT_WORKER_MODE=offline` disables worker web access. Public mode is the default. On the next research request Scout automatically prepares the worker matching the installed package's sources. To prewarm it, run `scout-worker-build` from that same installation. If you set `PI_SCOUT_WORKER_IMAGE=sha256:...`, rebuild from the updated package's Dockerfile and select the new immutable image ID, or unset the override to use automatic preparation. These settings must be present in Pi's environment.

Scout's `scout_research` implementation runs in the Pi session where Scout is loaded; no Docker command or image parameter is supplied by the model, and that session owns its worker lifecycle. A governed child can call it only when Daddy explicitly offers a parent-run tool for that delegation. Daddy's parent-tool proxy runs the real tool in the root session; it does not install Scout in the child. The proxy requires a callable parent tool and a supported host connection, and currently supports a direct child using the root's provider and model. It cannot be passed through another child. Permission alone does not supply a missing tool or proxy.

The package provides the `/skill:research` command for guided research. When a governed child needs `scout_research`, use Daddy's reported parent-run tool availability for that child. If the tool is unavailable there, call Scout in the parent and pass the findings and any saved brief reference to the role continuing the work. The child needs the findings themselves when it cannot call `scout_brief_read`.

### Tool activation

Scout's tools use Pi's `deferred` exposure. They are always callable from other tools (Pi's `ctx.executeTool`, codemode, `tool_search` and Daddy's parent-run proxy for a governed `scout-public` child), but they are declared to the model only when a turn needs them:

- the user's message asks for research (for example names Scout or `scout-public`, asks to research, fact-check or cite sources) or runs `/skill:research`;
- the model reads Scout's `research` or `scout-public` skill file; the tools are declared from its next request in the same run;
- the active branch already holds a Scout record, or research was requested earlier in the session.

Then `scout_research`, `scout_brief_read` and `research_brief` are declared. `research_sources` and `research_read` are added only when `PI_SCOUT_CATALOG` or `PI_SCOUT_WEB_PROFILE` is configured, since without one they have nothing to list or read; with one, asking about the catalog also counts as a research request. `PI_SCOUT_EAGER_TOOLS=1` declares them from Turn 1; `PI_SCOUT_DEFER_TOOLS=1` never declares them automatically.

## Use with the rest of the ecosystem

Start with the product question and existing evidence. A coordinator can retrieve a
selected Bookie record to recover scope or a prior finding, then use Scout only for
the external fact that remains unresolved. For example, checking an SDK's current
upload limit needs the public SDK/version and question, not the private handoff or
the whole repository. Keep returned source and brief references available for the
smallest relevant follow-up; recheck applicability when the question changes.

When research is incomplete, carry its exact brief reference, incomplete status
and unresolved reason into the product handoff. Reuse supported findings that still apply, and address
the missing evidence instead of repeating the whole investigation. A dependent
requirement stays open until its required evidence is available; a saved brief
alone does not satisfy it. Identify which missing facts block which requirements
and which independent work is already authorized. Preserve explicit user stop
conditions and evidence gates; explain a proposed narrower next step rather than
silently overriding a gate.

Scout reports cleanup for workers it starts. Daddy manages delegation and cleanup for the roles that receive a result. The coordinating role owns the product decision.

## Controlling research per request

Scout runs one search at a time. Up to 16 more can wait in order. Cancellation, a changed session or a changed active question can cancel queued work. Once Scout has saved evidence, repeating the exact question, scope and ordered URL list in the same request directs Pi back to the earlier brief.

Scout rechecks the earlier brief's size and digest, branch permission and current model destination before returning a reference. A changed, missing or unauthorized brief leaves the comparison open. Scout withholds its contents and avoids a silent paid retry. A fresh investigation can gather new evidence. A repeated reference retains its earlier coverage and carries no new approval.

For English comparisons on supplied pages, Scout can reserve one excerpt of a page for a short exception that names a repeated search term. The other, higher-ranked excerpts stay in place. The exception is a lead to check. It does not establish a contradiction or source independence.

To recheck evidence in the same investigation, Scout can set `refresh` with the original question, scope and only the affected URLs. It must find one accessible baseline. The normal search, call and token limits still apply. A refresh reports which earlier findings depend on changed, unchanged or unavailable passages and which it did not inspect. A partial recheck or an unresolved earlier comparison stays incomplete in saved briefs, repeats and handoffs. The reminder contains no earlier source text. Scout compares the snapshot, line range and exact quote at each URL. Changing or dropping a cited line keeps the saved comparison open. A finding with an unchecked source stays outside the verified set even when its other citations match. A matching passage alone says nothing about whether the original conclusion is correct.

After a restart, a new, authorized research request can use `refresh: true` with `refreshFrom` set to the exact Bookie registration ID of a saved brief. Supply the same public question and scope and only the affected cited URLs. Director must have one matching ready step on the current task. Bookie must allow the brief body, and Pi Daddy must admit the new attempt. A missing or changed source keeps the decision open. Neither opening Pi nor reading a reference starts another search.

The worker receives only the current public inputs. The old text and registration stay local. The comparison reports changes by finding number. It leaves the previous conclusion for separate review, even if a new page matches. Check the newer result before relying on the old one. Save new evidence through Bookie when further work depends on it.

Each loaded Scout extension shares these defaults across an active investigation on the current branch. Steering while Pi is still working keeps its original allowance. A fresh user request after Pi settles receives a fresh allowance.

With a compatible Pi Daddy, open `/dashboard settings` for the web controls. For the terminal, use `/dashboard split`, then press **5** and **p**. These controls apply to the next investigation. Zero in any field pauses new research. Larger allowances can increase model usage.

| Saved field in `ecosystem.json` | Default | Environment fallback | Counts |
| --- | ---: | --- | --- |
| `scout.maxSearches` | 8 | `PI_SCOUT_MAX_SEARCHES` | Admitted attempts, including unsuccessful setups |
| `scout.maxCalls` | 24 | `PI_SCOUT_MAX_CALLS` | Scout model requests started by the host |
| `scout.maxTokens` | 240000 | `PI_SCOUT_MAX_TOKENS` | Reported Scout tokens, including cache reads and writes |

Use nonnegative whole numbers. Each saved value under `scout` in the active Pi profile's `ecosystem.json` takes precedence over its environment fallback. Reset deletes only that saved value, restoring its environment fallback or the default. Invalid limits block new research. Counters stay in memory until reload or the next request. An SDK call without a user message gets its own allowance. Hosts without agent lifecycle events use the latest user entry. When setting `PI_CODING_AGENT_DIR`, use an absolute directory path.

Before a provider call, Scout estimates input from the serialized public context and reserves output room up to 8,192 tokens or the model maximum, whichever is lower. If there is too little room, it stops research for this request. It keeps evidence intact. The worker is told what is left. When little is left it shows smaller parts of a page. Supplied pages that do not fit at all are not shown, and the brief says how many. It stops reading while there is still room to save the brief and to answer, and it asks the model to name in the brief what was not read. The allowance is approximate. A provider can report more usage than estimated. Scout lists actual overages and keeps a separate reserve for missing usage. Prices and cache reuse depend on the provider. Each worker uses a fresh random cache identifier across its own calls. These settings apply only to Scout.

For supplied pages, a validated partial brief can finish as soon as the save succeeds. Pi already builds its partial answer from checked evidence and open gaps. Rejected citations still require correction. Complete results keep their answer step. When upgrading Scout, old worker images remain available for sessions using them. Reclaim their disk space after those sessions finish.

When a limit stops research, report what is known and what still needs checking. Pi Daddy 2.1 or later can show Scout's measured calls, reported tokens, partial results and limits in request health. Prices depend on provider data.

`research_brief` can reuse a checked quote or a verbatim part of it with the same source ID and line range from any eligible worker brief on this branch. Scout checks the destination, saved digest and source metadata. Partial evidence stays partial. Keep the original brief references with your handoff.

## Modes and limits

- `public`: standard Docker isolation with outbound networking. Keyless Exa discovery and public HTTPS fetch use the pinned reference engine. No browser login, cookies, remote extraction, JavaScript rendering or additional model summary is configured. Search output is a lead; important claims need an original source.
- `offline`: Docker networking is disabled. Optional `PI_SCOUT_CATALOG` supplies selected source snapshots. The model connection still runs through the parent, so selected inputs go to its provider. Offline refers to worker web access, not provider confidentiality.

**Public search.** Set `BRAVE_API_KEY` on the Pi host to use Brave first for the
original public question. A supplied URL goes directly to fetch. Without a usable
key or eligible question, discovery uses keyless Exa. Exa can also supply leads
if Brave is unavailable. Use `PI_SCOUT_SEARCH_PROVIDER=exa` for Exa only.
The existing `PI_SCOUT_SEARCH_FALLBACK=brave` setting keeps Exa first and Brave
as fallback. Set `PI_SCOUT_SEARCH_PROVIDER=brave` to override that older setting.
Brave takes at most 600 characters and 75 words ([documented query limits](https://api-dashboard.search.brave.com/api-reference/web/search/get)).
Of a longer question it receives the first words, and only after a keyless search
with the worker's own words has found nothing. Of a long text without spaces, such
as Chinese, it receives the beginning and the words around it. Anything else above
100 characters without a space, such as an address or a key, is left out of a
shortened question. When no word is left, the result says that Brave was not available.
The search may consume your Brave quota. Scope, catalog text, worker-generated
queries and the model conversation stay outside this request. Five HTTPS leads
can be returned. The worker must fetch the underlying page to cite a supported
finding. Each research request can make at most one Brave call. Offline work never
uses public discovery. Brave-first requires an updated host package and worker
image. An earlier compatible worker/host pair retains its previous search order.

Both use an immutable image ID, UID 1000, read-only root, no host mounts or Docker socket, dropped capabilities, no new privileges, 1 GiB RAM without additional container swap, 2 CPUs and 128 PIDs. Two 128 MiB temporary filesystems hold ephemeral work. One worker may run per parent Pi session. A 20-minute process watchdog and bounded transport prevent indefinitely running or unbounded-output workers; no time instructions are added to the model prompt. A model whose single answer can have fewer than 20,000 tokens is told that number, so that it writes a brief that fits. The worker keeps pages of up to 8 MiB of text, together up to 24 MiB. A page above that costs only itself. The pinned web engine has its own bound of 5 MB per response. Authenticated or dynamic pages may be unavailable.

The parent checks the effective Docker configuration, validates source identities and brief citations, waits for settlement and verifies removal before returning success. Cancellation attempts owned-container cleanup. Unconfirmed cleanup or an unsettled model request blocks another launch in that parent session. A forcibly killed parent can leave a stopped container after the worker's independent watchdog expires. Cleanup is not crash-proof.

**Public mode does not guarantee that every outbound URL, redirect or query is approved.** It does not enforce confidentiality of supplied text. OpenShell is not required. Strict protected online mode remains separate and unqualified. See [SECURITY.md](SECURITY.md).

## Incomplete research and failures

Research can return useful evidence without resolving the whole question. Scout
marks a result `incomplete` when the brief has gaps, unverified claims, no
findings, or a rejected final update. A result without those conditions is `complete`, but that label does not
independently verify the model's interpretation or approve a product decision.
The caller should state what is usable, what is missing and the smallest next
check. Source search and direct fetching are separate capabilities: a failed
search need not prevent fetching an already-known official page within the
agreed scope.

Brief validation names every mistake of a draft at once: source IDs, line ranges,
exact quotations, empty text. A draft has no limit on the number or length of its
findings, reasons, citations and gaps; a quote has at most 25 words. The model
corrects the draft that it still sees. It must preserve
the supplied question and scope. If the model ends without saving a
valid brief, Scout retains an explicitly incomplete receipt with gaps and the exact
unassessed locators of the pages it read. The last draft that was refused, or that the
output limit of the model cut, is kept in it: every complete finding stays, a citation
that did not hold is left out, and a finding without any citation is marked unverified.
Full source snapshots remain in the original
tool result, or in the file that it names when they are large; the receipt does not retain them. It does not turn unvalidated answer
text into findings. If a later brief update was rejected, Scout preserves the
earlier valid draft unchanged and records that issue alongside its reference. What
there is of the rejected update lies, unchecked, in a file that the result names. If
the output limit of the model cut the update, its end is missing there.
Carry this incomplete status and reason with the reference when handing work off:
the older draft alone does not describe the rejected update.
If the model provider fails, the allowance is used up or the last answer is cut after
a brief was saved or refused, Scout delivers it as described above and says what happened.
Without any brief, provider errors remain execution failures, as do cancellation and unconfirmed
cleanup in every case; they are not recovered research. Retention never relaxes session, branch or destination
checks.

Scout returns a failed tool result with a short explanation, a next step, and the
cleanup state. It saves the same bounded diagnostic in the current Pi session as
`scout-worker-failure-v1`; this is a failure record, not a completed brief. It
distinguishes setup, model, source, evidence, result and cleanup failures where the
origin is known. Older explicitly selected worker images may only provide an
unclassified failure. Automatic setup rebuilds when the packaged worker changes.

A known Docker connection failure during setup, before the research worker starts
and with no cleanup block, explicitly reports that no worker cleanup is needed for
that attempt. Its receipt keeps `cleanup: 'unknown'` for compatibility and adds
`workerStarted: false`; it does not confirm cleanup of earlier work. Once the selected
Docker connection is reachable, a deliberate retry through the normal tool may
proceed within the authorized scope. This does not apply to other setup failures
or unsettled setup, worker or model requests.

Earlier search/fetch failures may be listed separately when a later step fails.
They can be recovered during research and do not prove the final failure's cause.
Unknown causes remain unknown. There are no automatic worker retries or host-tool fallbacks.
Compatible workers send only newly appended conversation messages after the host
acknowledges their context, avoiding repeated-prefix traffic while keeping the
existing output and frame bounds. `FRAME_LIMIT` identifies a single frame/context
limit; `OUTPUT_LIMIT` identifies cumulative worker output. Safe diagnostics include
numeric traffic counters, not captured prompts or provider error bodies.
Successful and failed tool results retain host-observed model usage, including
explicit unmeasured or pending calls. These counters are separate from the worker's
session totals and must not be added together. They do not measure billed cost or
prefill/decode speed. See [worker transport and usage](docs/worker-transport.md).
Unconfirmed cleanup or model settlement continues to block another worker.

The parent `research_sources` list describes its local configured sources. It is
separate from sources discovered inside `scout_research`. An empty local list is
valid and does not establish why a public worker failed.

Failure diagnostics contain static categories and lifecycle facts; brief correction
guidance identifies the invalid field and an allowed correction. Neither forwards
raw exception text, provider responses, credentials, query text or command arguments.
If the session changes before failure, diagnostics are withheld from the new branch.

## Portable skill and local sources

`/skill:research` can read local sources without Docker. The `scout_research` tool uses Docker for open-ended web research. If Docker is unavailable, direct mode can fetch explicitly supplied documentation URLs when the operator has enabled it.

When pi-daddy manages a task, starting the worker or fetching an uncached approved web page uses its shared admission and cancellation controls. A read of saved source lines needs no new allowance. Simultaneous requests for the same page on one branch share one fetch; a late result cannot add that page to another branch. A saved brief retains its own hash and coverage under the originating task.

The local extension provides `research_sources`, `research_read` and `research_brief`. Run `scout-catalog approved-sources.json new-catalog.json` with the CLI from the Scout installation that will read the catalog. For a standalone run, use `npx --package=pi-scout-research scout-catalog approved-sources.json new-catalog.json`. The input is an explicit array:

```json
[{"id":"release","title":"Release notes","path":"./release-notes.txt","locator":"local:release-notes.txt"}]
```

Only those UTF-8 files are read, relative to the manifest. The new output must not exist. No recursive scan or network access occurs. Set `PI_SCOUT_CATALOG` before Pi starts. Source IDs and SHA-256 hashes identify exact snapshots; matching quotations do not establish semantic truth. When `research_read` returns `nextOffset`, repeat the same source and line range with that value as `offset` to read the next page. Cite the original line numbers. Multiline quotes retain the source's line endings.

The separate experimental host adapter accepts `PI_SCOUT_WEB_PROFILE` with exact configured URLs via pi-web-access. The worker does not use it. It does not enforce whole-process networking. Historical offline/reference/dynamic fixtures and new worker checks have separate evidence; neither establishes live model quality.
# Compact evidence references

New local and Docker research briefs are retained as exact, content-addressed
references. Restoring the active branch inserts the reference rather than the
whole brief. `scout_brief_read` retrieves only a requested bounded UTF-8 excerpt;
the reference is not semantic approval and does not establish source freshness.
A brief may have up to 1 MiB. One read returns up to 24,000 bytes, or up to 48,000
on request. It never splits a Unicode character and says how to read on.
An answer above 65,536 characters is shown up to that point; the whole lies in a
file beside the brief, and the text names it. So do page texts above 1 MiB.

The standalone reader accepts references recorded on the active branch at
their original effective Pi model destination. It rejects missing, changed or
unauthorized evidence. Other trusted extensions can resolve an exact reference
through `scout:resolve:v1`, with current owner/destination checks and an explicit
in-process authorization callback for cross-session disclosure. A model cannot
provide that callback. No Bookie, Daddy or Principal installation is required.

Scout also checks model history on each request. A change of model, provider
or effective endpoint hides earlier Scout results, arguments and notices.
A branch must still contain a matching permission for a saved brief. Pi can
summarize the surrounding conversation while Scout leaves tool inputs and
evidence out of both compaction and branch summaries. An approved destination
can request the exact excerpt again. The original session stays on disk.
This filter covers Scout tools. It cannot remove text quoted in an ordinary
message or a summary already saved. Start a fresh task for older work without
current evidence.

When Daddy is present, Scout contributes observed worker and retained-brief
status to its terminal dashboard, including whether retained research is incomplete.
On hosts that advertise inventory support, the visible dashboard can also refresh
bounded saved questions, a finding and gap preview, cited-source counts and saved
provenance. Reported complete coverage remains separate from semantic approval.
The latest failure stays separate from saved findings and current readiness.

New saves maintain a private workspace reference index of the 40 newest briefs,
bound to the canonical workspace and its filesystem identity. It contains
metadata and exact references, never another copy of brief bodies. Briefs above
24,000 bytes have a second index of the same kind, so that Scout 1.8.0-v4.3 and
older can still read the first one. Those versions do not show or read the longer briefs. This supports
the human terminal view after `/new`. A failed index write cannot fail research;
the branch reference remains usable and inventory is explicitly incomplete.
Missing indexes mean history is unknown, not that research is empty. Legacy branch
references have limited branch coverage; Scout never scans the whole brief store
or retroactively attributes other sessions to a workspace. At most six exact
briefs are previewed per refresh, within the dashboard's 8 KiB inventory budget.

Terminal previews use a separate human-only workspace read grant. They are never
inserted into model context and do not expand `scout_brief_read` or trusted-peer
destination permissions. Owner changes, cancellation, removed references and
deleted or replaced workspaces revoke pending previews. Refresh resolves no
provider authentication and makes no model, search or research calls.

Worker readiness checks only the selected local Unix-socket or named-pipe Docker
engine, with bounded commands and the same explicit client/host and WSL fallback
selection. Remote or unknown endpoints are left untested. “Local Docker reachable”
does not certify the image or model, or clear an unsettled cleanup guard. Local
source configuration is reported separately and an empty local catalog does not
block public worker research. Configured local files remain “not checked” until a
normal research tool reads them; passive refresh uses the last observed count.
Refresh never builds an image, starts a worker,
repeats retrievals or retries a research request. Older Daddy hosts receive the
legacy status fields only.



## Source and development

The MIT source is at [mojomanyana/pi-scout-research](https://github.com/mojomanyana/pi-scout-research).
Version tags identify release source. Version 0.2.1 adds repository links and
release metadata; research, worker and disclosure behavior are unchanged from
0.2.0. The immutable 0.2.0 source anchor preserves the previously published
package bytes.

See the [offline test instructions](https://github.com/mojomanyana/pi-scout-research/blob/main/tests/README.md)
and [source provenance](https://github.com/mojomanyana/pi-scout-research/blob/main/docs/SOURCE-PROVENANCE.md).
The tests use synthetic Docker/model responses; running them does not make a
model request or start Docker.
