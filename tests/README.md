# Offline checks

These suites exercise protocol validation, exact brief references,
branch/destination revocation, native Pi extension loading, the optional Daddy
definition, fake Docker ownership/cleanup, and automatic worker preparation.

CI uses Node 24.19.0 on Linux. Windows can also run the fake Docker setup tests, except for WSL client selection. To exercise the real image separately, set SCOUT_TEST_WORKER_IMAGE to the immutable ID of a fresh build. Leave this variable unset for offline checks. Offline checks use synthetic clients, responses and credentials. They do not establish protected online egress or live research quality.

Install direct test dependencies into a separate directory with scripts disabled:

    npm install --prefix /tmp/scout-test-deps --ignore-scripts --no-audit --no-fund --save-exact @earendil-works/pi-coding-agent@1.9.0 @earendil-works/pi-ai@1.9.0 typebox@1.4.7 pi-daddy@1.2.0

From this repository root:

    SCOUT_PI_SDK_ROOT=/tmp/scout-test-deps/node_modules/@earendil-works/pi-coding-agent SCOUT_DADDY_ROOT=/tmp/scout-test-deps/node_modules/pi-daddy node --test --test-concurrency=1 tests/*.test.mjs

Both environment variables are required to exercise all native controls. Otherwise
native integration controls explicitly skip. The separate prefix is not a runtime
dependency of Scout. CI selects the same direct dependency versions.

`worker-runtime.test.mjs` starts the real worker with the packages that its image installs. Without
Docker it needs them in a folder of their own, named in `SCOUT_TEST_WORKER_RUNTIME`:

    mkdir /tmp/scout-worker && cp worker/runtime/package*.json /tmp/scout-worker
    npm ci --prefix /tmp/scout-worker --omit=dev --ignore-scripts --no-audit --no-fund

The model is scripted and no page is fetched. The image itself and its isolation are not checked.

The Daddy child-delivery control asks the installed Daddy's own planner rule
whether `scout_research` can reach a governed child. A parent catalog entry alone
must be refused. If the installed host has the parent-tool proxy, the control also
checks eligible direct-child delivery and refusal without its required facts or
with a different model. On a released host without that capability, research stays
in the parent. Only a Daddy older than 0.57.0 without the child-delivery rule skips
this control. It launches no child and no worker; full proxy execution belongs to
Daddy's integration checks.

The approved failure-reporting regression groups cover actionable categories;
bounded diagnostics without secrets; cleanup, cancellation and owner transitions;
and independent parent/worker source catalogs. Worker source failures are injected
into mock tools, and native Pi calls use synthetic responses. No test establishes
that a historical remote research failure has been repaired or retries that run.

The approved recovery batch adds checks for field-specific brief corrections,
direct known URLs without a search prerequisite, incomplete evidence retention,
honest partial references/dashboard state, unchanged failure and disclosure
boundaries, and worker packaging. On 2026-11-15, the full suite passed 86/86 on
Pi 1.5.2 with Daddy 0.57.0, and the affected native compatibility subset passed
21/21 on Pi 1.4.0 with Daddy 0.57.0; neither run skipped a test. These are distinct
runtime checks, not 107 unique scenarios. No fixture contacts the official URLs
it names. Live search availability remains a separate question.

The dashboard inventory batch adds bounded workspace retention, `/new`, explicit
unknown history, partial/complete coverage, later failure preservation, legacy
host negotiation, human-only previews with unchanged model-facing permissions,
owner/model/cancellation/replacement revocation, and fake local Docker readiness
including remote-endpoint refusal, WSL fallback and timeout. These fixtures do not
launch Docker, resolve live provider auth, fetch sources or repeat research.
For the new host-schema integration, set `SCOUT_DASHBOARD_CONTRACT` to the explicitly
selected Daddy `src/kernel/dashboard-observation.ts` (or built equivalent).
That check uses the real host validator to verify complete native Scout snapshots,
including long retained failure details; it skips explicitly when no host contract
is selected. The legacy Daddy renderer remains independently exercised through
`SCOUT_DADDY_ROOT`.

The reference-notice placement controls use synthetic Pi context messages and the
natively loaded context handlers. An exact reference already visible in a tool
result keeps a short evidence warning with that result across later saves.
The tests compare the entire earlier message sequence. Missing and withheld
references still use a separate notice after the tool results or after leading
summaries. The checks run offline and do not measure provider cache hits or cost.

The tool-activation and brief-schema controls start a real Pi session from the selected SDK with
Scout's three extensions and a scripted local provider. They check that an ordinary coding turn
declares no Scout tool while the tools stay callable from other tools, that research requests and
skill reads declare them, and that every rule left out of the compact `research_brief` schema is
still checked at save time with the field to correct. No model, network or Docker is used.

`large-research.test.mjs` runs the whole chain with texts of ten times the old sizes and more: the
parent's tool, the runner, a real worker process, the store and the reader. Only the model, the web
engine and the Docker client are stand-ins (`research-chain-fixture.mjs`, `docker-fixture.mjs`).
