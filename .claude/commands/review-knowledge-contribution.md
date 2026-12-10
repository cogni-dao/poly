---
description: Independently review a knowledge contribution (inbox) before the human merge.
---

Read the node-template-owned [review-knowledge-contribution](https://node-template.cognidao.org/knowledge/review-knowledge-contribution) with your saved node-template key (on node-template itself, `COGNI_NODE_API_KEY`):

```bash
set -o pipefail
: "${COGNI_NODE_TEMPLATE_API_KEY:=${COGNI_NODE_API_KEY:-}}"
: "${COGNI_NODE_TEMPLATE_API_KEY:?Load your saved node-template Cogni API key}"
curl -fsS --max-time 30 \
  -H "Authorization: Bearer $COGNI_NODE_TEMPLATE_API_KEY" \
  https://node-template.cognidao.org/api/v1/knowledge/review-knowledge-contribution \
  | jq -er '.content | select(type == "string" and length > 0)'
```

Read `content` and follow it; stop if the fetch fails and report it.
