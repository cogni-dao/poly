---
name: status-update
description: "Send a Poly status update on demand: `/status-update`, a human asking where things stand, or a checkpoint that needs a human gate. The format lives in the hub atom this file points to."
---

# status-update

This file is only a pointer. It holds no format or rules; a copy here drifts from the hub.

1. Read `GET https://poly.cognidao.org/api/v1/knowledge/poly-dev-manager` (Bearer `COGNI_NODE_API_KEY`).
2. Send the §5 status update. A dev manager sends the full card; a worker sends the worker card §5 names.

Fix the format in the hub atom through a reviewed inbox, never here.
