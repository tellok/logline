---
logline: patch
---

Setting `MANAGEMENT_PORT` now gives Logline Server separate listeners for public ingestion and private management. Existing deployments keep their single listener by default. Compose and Kubernetes examples cover switching the Explorer, CLI and MCP to the management endpoint.
