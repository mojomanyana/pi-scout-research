# Worker transport and usage

The first model request still contains the complete public worker context. A
compatible host acknowledges the exact request ID with `contextAck` on its model
response. Only after receiving that acknowledgement may the worker send a
`model_request_delta`: a new request ID, that acknowledged `baseId`, and newly
appended messages. The host reconstructs the same context for the selected
provider. This changes transport volume, not the model's input or permissions.

The worker keeps a snapshot of the acknowledged context. Changed instructions,
tool definitions or earlier messages cause a complete request instead. The host
retains its own snapshot separately from provider code, rejects stale bases and
repeated/concurrent request IDs, and bounds the reconstructed context as well as
the incoming frame. No history is inferred from another request or session.

An old host does not acknowledge this capability, so a new worker keeps sending
complete contexts. A new host also accepts old workers' complete requests.

Automatic worker setup rebuilds when packaged worker inputs change. A manually pinned
image does not. The start request therefore carries a version. It is 2 since the size
limits were raised: an image and an extension with different versions refuse each
other before the first model request, instead of meeting each other's limits in the
middle of paid work. Build the pinned image again, or unset `PI_SCOUT_WORKER_IMAGE`.

The start request may name the `allowance` that is left for the investigation
(`calls` and `tokens`). The worker plans its reading with it. The host still counts
and stops on its own.

Limits are 32 MiB per protocol frame and reconstructed model context, 24 MiB for all
source texts of a result, 256 MiB cumulative worker stdout plus stderr, and the
existing process/cleanup deadlines. Real research stays far below them.
Consumed valid traffic is still counted. The optimization avoids retransmitting
unchanged prefixes; it does not disable a resource bound. `FRAME_LIMIT`
now has a distinct public diagnosis from `OUTPUT_LIMIT`. Safe receipts identify
the observed boundary (`worker-frame`, `host-frame`, `model-context`, or
`worker-output`) when the host can determine it, with byte totals and request
counts. They contain no frame contents or raw provider/command text. These
counters can diagnose a run; a successful small probe alone cannot establish why
a larger historical run failed.

`runtime.usage` is counted once from actual host provider responses. It records
calls started, settled, measured, unmeasured and pending. Token totals cover only
responses containing a complete set of valid reported counters; missing usage is
not silently treated as a measured zero. The snapshot is retained on failures,
including cancellation, before an outstanding provider callback can finish later.
`result.usage`, when present, remains the worker's session accounting of the same
calls. Never add the two records together. Neither represents billed cost,
prefill/decode speed or end-to-end elapsed time.

This transport change does not add automatic retries, extra research runs, model
calls, context compaction, or a fixed number of subquestions. A partial sourced
brief remains partial and must be used within its documented gaps.

The optional public discovery capability is advertised on a successful host model
response with `discoveryFallback: true`. Older images ignore this field and older
hosts before Brave support never send it. When Brave is preferred, the host also
sends `discoveryFirst: true`. A compatible image requests Brave before keyless
discovery. Without that preference, it uses Brave only after keyless discovery
has no leads. In either case it can
send one fieldless `discovery_fallback` command. The host runs its own preconfigured
query and replies with a `discovery_result` containing bounded leads or an empty
list. No worker text or credentials are part of the command.
