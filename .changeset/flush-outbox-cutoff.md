---
'logline': patch
---

Keep each reporting flush anchored to its call-time queue while restoring the retry outbox. Concurrent flushes share the normal waiter limit and release their slots on timeout or disposal.
