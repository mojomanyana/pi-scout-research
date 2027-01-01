# Changelog

## 1.8.0-v4.4

- Long research arrives whole. The small limits for a question, a scope, a brief, its findings, reasons, citations and gaps, and the answer are gone. A question or a scope may have 100,000 characters, a brief 1 MiB. Up to 100 URLs can be named, instead of six. A quote still has at most 25 words.
- A question, a scope, a link or a list of links that is still too long is refused before a search is counted. The message says how long it is and how long it may be.
- A long brief is read in parts, and each part says how to go on. An answer above 65,536 characters and page texts above 1 MiB lie in private files beside the brief. The result names the files.

- The worker keeps a page of up to 8 MiB of text whole, instead of one passage or a few samples of a large page. The model sees the parts that fit the question best and can read on anywhere. A page that is too big or missing costs only itself.
- Direct mode uses the first 16 MiB of a longer page instead of refusing it. It shows the model more passages and says how much of a page was read. When no part of a page fits, it makes no model request and says why.
- Very large pages, and pages without line breaks, no longer fill the memory or stop Pi for seconds. No passage begins or ends in the middle of a character.

- A refused brief names all its mistakes at once, each with its place. The model still sees its draft and corrects it, instead of writing all of it again.
- Paid work is kept. When the model does not correct a refused draft, or its output limit cuts the draft, the worker saves the complete findings. A citation that did not hold is left out. A finding without any citation is marked unverified.
- One wrong extract in direct mode no longer costs the others. It is kept as an unverified claim.
- When a brief was saved or drafted, Scout also delivers it if the provider fails, the allowance is used up or the last answer is cut. The result says what happened.
- The worker knows what is left of the allowance. With little left it shows smaller parts of a page, or only the first of the supplied pages, and it stops reading while the brief can still be saved.
- Research on supplied URLs may use up to twelve model calls, instead of six, within the same allowance.

- A question that is too long for Brave no longer switches Brave off. Brave gets its first words, once, when the worker's own search has found nothing. This also works for a long text without spaces, such as Chinese. When a long question has no words to search for, the result says that Brave was not available.
- When Pi refuses a Scout call because a field is wrong, the model now sees which rule the call broke.

- The worker image now contains Pi 1.9.0 and refuses to be built with another version. The package asks for Pi 1.9.0 or later and is tested with it.
- The next research builds the worker image again. If you set `PI_SCOUT_WORKER_IMAGE`, build that image from this version and select its new ID, or clear the setting. An image of an earlier version is refused before the first model request.
- Earlier versions still read their saved briefs. They do not show or read briefs above 24,000 bytes that this version saved.

## 1.8.0-v4.3

- Keep matching searches on hold across sessions while their cleanup is uncertain. Check the original operation before retrying. Confirm worker shutdown before saving the report.

- Recheck named pages under the original research allowance and identify affected findings. Keep missing citations and disagreement visible.
- Reserve capacity across concurrent requests and retain provider billing labels only when every charge is explicit.
- Stop oversized direct downloads during streaming. Use current Pi session events and one 24,000-byte brief limit.

## 1.7.0 - 2026-12-23

- Set persistent per-investigation allowances from Pi Daddy or the Scout section of ecosystem.json.
- New defaults are 8 searches, 24 model calls and 240,000 reported tokens. Existing explicit limits still apply. Changes take effect on the next investigation.

## 1.6.0 - 2026-12-23

- The restricted worker can traverse its read-only program directories. Image builds run an offline startup check under the same user. A worker that exits silently before its first message reports WORKER_STARTUP without disclosing its error stream.
- Preserve the investigation budget across steering messages. Reuse a matching saved result only while its evidence is still available.

## 1.5.1 - 2026-12-17

- Keep evidence warnings with results that already contain the exact saved reference. Saving a new brief now leaves those earlier messages in place, which helps prompt reuse. Missing or withheld references still receive a separate reminder.

## 1.5.0 - 2026-12-17

- Queue concurrent searches, skip exact repeats after saving a brief and share a per-request allowance of four searches, twelve model calls and 120,000 reported tokens. The last response may cross the token threshold. See the README for overrides.
- Return measured usage and available prices to Pi, including failed research. Explain when a limit prevents another model call.
- Keep relevant passages from large pages when possible, mark gaps and reduce the default preview length.
- Allow a local brief to reuse verified worker citations on the active branch while retaining the original source and incomplete status.

## 1.4.0 - 2026-12-13

- Direct URL research now checks selected passages against the supplied pages. Exact source lines can support a finding. Unverified answers and missing pages stay visible as gaps. An exact quote still needs a relevance check.
- Scout withholds a brief when a worker returns before cleanup or a callback finishes. A missing result now fails validation. Session changes invalidate earlier work.
- A cancelled setup request leaves ownership intact. Recovery checks the owner and its build client before retiring a stale lock. Incomplete records stop another build.
- Windows now runs additional setup and saved-brief link checks. If you pin a Docker worker image, rebuild it from this version and select the new immutable ID.

## 1.3.0 - 2026-11-30

- Scout tools are declared only when a turn needs research: when the message asks for research or runs a Scout skill, when the model reads a Scout skill file (from its next request), or when the branch already holds a Scout record. `research_sources` and `research_read` are declared only with a configured catalog or web profile. The tools stay callable from other tools, including Daddy's parent-run proxy for a governed `scout-public` child. Set `PI_SCOUT_EAGER_TOOLS=1` to restore first-turn activation; `PI_SCOUT_DEFER_TOOLS=1` still disables automatic activation.
- The `research_brief` declaration carries only the brief's shape and names its main limits; brief validation still enforces every length, count and range limit and now refuses unknown brief, finding and citation fields with a `FIELD_UNKNOWN` correction that names the field.

## 1.2.1 - 2026-11-28

- Validate the research question, scope, and exact cited passages when a worker submits a brief. Supplied pages carry passage IDs so the worker can cite what it read and repair a rejected submission within the existing call budget.
- Return a saved partial brief with supported or conflicting evidence and identify the remaining gaps.
- If you set `PI_SCOUT_WORKER_IMAGE`, clear it to use the automatic build, or rebuild the worker from this release and set the new local image ID.

## 1.1.0 - 2026-11-27

- Choose a research model and thinking level in Settings, or use the active Pi model. An unavailable model opens a replacement picker. Cancelling releases Scout for the next request.
- Direct HTTPS research reports missing answers and provider failures explicitly.

## 1.0.2 - 2026-11-25

- Page oversized source lines without splitting Unicode characters.
- Preserve exact multiline citation text across LF and CRLF sources.
- Align documented research commands with the installed package.

## 1.0.1 — 2026-11-25

- Updated `README.md` and `CHANGELOG.md` to document `ecosystem.json` (`models.fast`, `scout.directUrls`), SSRF-safe direct official-docs fetch mode, contextual deferred tool activation, and removed stale JEV / retired Principal role references.

## 1.0.0 — 2026-11-24

- Added opt-in SSRF-safe direct HTTPS fetch mode (`scout.directUrls: true` / `PI_SCOUT_DIRECT_URLS=1`) for user-supplied official documentation URLs when Docker is unavailable.
- Added shared `~/.pi/agent/ecosystem.json` reader (`lib/ecosystem-config.mjs`) for `models.fast` and `scout.directUrls`.

## 0.7.2 — 2026-11-24

- Added contextual deferred tool activation, deterministic parallel URL fetching (`concurrency=4`), Tier-0 fast model routing, pinned `node:24.19.0-bookworm-slim` Dockerfile with stale image pruning, `.gitattributes`, and OIDC `publish.yml`.

## 0.6.0 — 2026-11-21

- Requests with supplied URLs use a shared six-call research budget. Repeated reads reuse exact passages, and unavailable pages or conflicting findings leave the brief incomplete.

- Public discovery uses Brave first when the host has a key. Keyless discovery, direct URLs, offline mode and the explicitly configured Exa-first fallback remain available.

## 0.5.0 — 2026-11-20

- Scout uses supplied public pages directly and keeps Exa as its default discovery service. Hosts can opt into a Brave fallback when Exa produces no usable HTTPS leads. The subscription key stays on the host.
- A supported public finding now needs evidence from a fetched page. When discovery produces only snippets, the brief can retain the leads and explain which evidence is missing.
- Public documentation links to sections of the same page now share one fetch.

## 0.4.0 — 2026-11-20

- Associate new worker research and source fetches with the task that started them when a compatible controller is available. A pause can decline new work, and cancellation records the extent of cleanup. Reads of cached passages remain available.
- Preserve the originating session and branch across asynchronous work. A late result from a previous branch cannot silently become a finding in the newly selected branch. A confirmed Docker setup refusal before launch records that no worker started.
- Publish scoped research observations for optional task history. The native Scout brief retains its findings, citations and gaps. Scout continues to work independently of Bookie and pi-daddy.

## 0.3.2 — 2026-11-18

- Correct the documented pi-daddy integration using actual tool availability.
  Use `scout-public` inline where `scout_research` is callable, or delegate it when
  Daddy explicitly offers a supported parent-run tool for that child. On hosts
  without that route, keep research in the parent and pass the findings and exact
  brief reference to the delegated role. The session hosting Scout still owns
  worker execution and cleanup. The skill name, single declared tool, research
  behavior and disclosure checks are unchanged.
- Add an offline control that asks the installed Daddy's own child-delivery rule,
  with and without eligible parent-tool facts. The same control supports released
  hosts without a proxy. Test dependencies select pi-daddy 0.59.1.
- Keep the saved-reference notice at a stable position in the model request instead
  of re-appending it after the newest message, so provider prompt caching of earlier
  conversation is not disturbed on every request. The notice follows the tool
  results of the turn that saved the brief, or leads the context after summaries
  when that result is no longer present. Saving a newer brief moves the notice once,
  to the newer result; until then the inserted message is identical on every
  request. Its text, the selected reference and all branch, destination and read
  checks are unchanged. The cost effect has not been measured.

## 0.3.1 — 2026-11-16

- Negotiate append-only model context transfers so later research turns do not
  repeatedly spend the worker's output budget on the same conversation prefix.
  Preserve full-context compatibility, the 4 MiB frame/context limit, 16 MiB
  cumulative output limit, timeouts and owned cleanup.
- Retain host-observed model usage for successful, incomplete and failed runs,
  explicitly identifying unmeasured or still-pending calls. Keep worker session
  counters separate to prevent double counting; no billed-cost claim is made.
- Distinguish individual frame/context limits from cumulative output exhaustion
  and retain bounded numeric traffic diagnostics without prompts, source text,
  private provider errors or Docker arguments.

## 0.3.0 — 2026-11-16

- Show bounded saved research topics, sourced or unverified findings, gaps and
  saved provenance in compatible Daddy dashboards. Keep partial evidence and the
  latest failure separate from current readiness.
- Retain a private workspace reference index for human terminal previews after
  `/new`, with explicit limited history and exact bounded reads. Preserve existing
  model-facing branch and destination permissions; refresh makes no provider,
  authentication, search or research calls.
- Refresh local Docker readiness only for proven local socket or named-pipe
  endpoints. Preserve active-worker and unsettled-cleanup guards, and leave remote
  endpoints untested. Local source readiness uses previously observed configuration.
- Negotiate additive inventory support, retain legacy status compatibility, and
  revoke pending previews on owner, model, access or workspace changes.

## 0.2.5 — 2026-11-16

- Explain when a known Docker connection failure stopped setup before a research
  worker started, so missing cleanup evidence for that attempt is not mistaken for
  an unresolved worker. Keep the compatible cleanup status and expose the narrow
  `workerStarted: false` observation; ordinary authorized retry remains available
  after the selected Docker connection is reachable.
- Keep unsettled setup, worker and model restrictions unchanged. Preserve useful
  partial research and identify which missing facts block which requirements,
  while respecting explicit user stop conditions and evidence gates.

## 0.2.4 — 2026-11-15

- Give the research worker safe, field-specific brief corrections, including
  citation and size limits, so it can repair a rejected brief without guessing.
- Accept optional exact public source URLs and explain direct official-page
  fetching without a search prerequisite. Keep discovery, fetching and local
  source configuration distinct.
- Retain incomplete findings and explicit gaps without claiming research success.
  On a normal model finish without a valid brief, retain gaps and bounded source
  leads instead of treating unvalidated answer text as evidence. Preserve an
  earlier valid draft unchanged when a final update is rejected, with the issue
  recorded alongside its reference. Execution, cancellation and cleanup failures
  remain failures.
- Carry incomplete status with retained references and dashboard observations;
  explain how callers can reuse supported findings and continue the missing check.

## 0.2.3 — 2026-11-15

- Report actionable, static failure categories and next steps for worker setup,
  model requests, source tools, evidence briefs and result validation. Retain a
  bounded failure record in the owning Pi session without raw exception text.
- Preserve cancellation, cleanup and unsettled-work restrictions. Keep recoverable
  tool failures separate from the terminal cause, and withhold failed-job details
  after a session or branch change.
- Clarify that an empty parent source catalog does not diagnose public worker
  availability. Add offline regression coverage without research or model calls.

## 0.2.2 — 2026-11-07

- Include the brief-reference helper in the Docker worker build context and image identity, fixing startup of workers that retain compact brief references. Add an import-closure and image-invalidation regression.
- Clarify optional Bookie evidence reuse, parent-owned JEV advice and narrow Scout delegation. Existing accepted decisions remain authoritative; memory and source hashes do not grant approval or establish freshness.
- Keep standalone Pi use and standard Docker boundaries unchanged. The exact worker inputs passed a scripted offline container check; this does not qualify live web research or model quality.

## 0.2.1 — 2026-11-06

- Link npm metadata to the public GitHub source, issues and README.
- Add a public source history anchored to the exact previously published 0.2.0 payload, with existing offline controls and model-free CI.
- Update installation examples. Research, worker, disclosure and permission behavior is unchanged.

## 0.2.0 — 2026-11-06

- Retain exact private brief references on the active Pi branch instead of restoring whole brief bodies; resolve only bounded requested excerpts with current destination and disclosure checks.
- Add an optional trusted peer resolver and Daddy dashboard contribution without requiring Bookie, Principal or Daddy, granting authority, or adding model calls during restoration/display.
- Preserve existing briefs and the public/offline Docker worker boundaries. Historical body-only briefs need explicit inspection; protected online egress remains unqualified.
- Carry the exact published 0.1.1 Docker preparation/runtime inputs forward. Scripted Pi 1.4.0/1.5.0 evidence remains distinct from live answer quality.

## 0.1.1 — 2026-11-03

- Publish lazy first-use Docker preparation, exact packaged build inputs, image reuse and duplicate-build prevention, WSL client discovery and explicit operator overrides.
- Retained publication evidence verifies the exact npm archive and a fresh scripted Pi 1.4 installation. No GitHub repository or Git tag was created for this source-only npm release.
