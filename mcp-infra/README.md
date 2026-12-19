# FastVideo MCP infrastructure — signed reconciliation

The hosted media and operations MCP workers are reconciled from the signed FastVideo MCP candidate in the `fastvideo-mcp-state` D1 database. A successful MCP repository release only accepts the candidate; this repository’s `FastVideo MCP infrastructure` workflow deploys it.

## Conditioned media release

The dedicated media service now accepts explicit T2V, I2V, FL2AV and Ref2VA (see [hosted API guide](https://github.com/zaitrarrio/fastvideo-mcp/blob/main/cloudflare/README.md)). Preserve the existing `GIA_MEDIA` service binding to the `text-encoding-gateway` named entrypoint and the private `GIA_MEDIA_OUTPUTS` bucket. Conditioned jobs use the video origin, validate the exact family-specific signed polling path, and keep legacy LongLive T2V on the encoder origin. A mode advertised by the gateway is not a completed GPU validation.

Release procedure:

1. Confirm the MCP main-branch release workflow succeeded and accepted the signed candidate.
2. Run the normal infrastructure reconciliation workflow (scheduled hourly, manual, or after a change to this directory).
3. Verify `GET https://fastvideo.gialabs.sh/health` and `GET https://ops.fastvideo.gialabs.sh/health` report the candidate commit SHA.
4. An authenticated `tools/list` and `gia_models`/preview request can validate discovery without submitting generation.

Normal reconciliation does not submit paid GPU jobs. The deployment script only runs integration/benchmark generation for separately authorized, exact benchmark commit messages. Do not use those special messages for routine deploys. No automatic resubmission after ambiguous media generation, and never place provider tokens or signed poll URLs in logs.
