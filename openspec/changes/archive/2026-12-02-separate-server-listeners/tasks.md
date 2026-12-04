## 1. Implement and verify listeners

- [x] 1.1 Implement split configuration and role-based routing. Test legacy defaults, independent binds, invalid settings, ingestion authorization and preflight, private routes, and wrong-listener 404 responses with valid credentials.
- [x] 1.2 Share probes, pools and cleanup across both listeners. Verify readiness, metrics protection, release of the first socket when the second bind fails, and shutdown of both listeners.

## 2. Ship deployment examples

- [x] 2.1 Add opt-in Compose and Kubernetes examples plus release packaging. Render the base and split examples and verify their listener settings, published addresses and management access controls.
- [x] 2.2 Document defaults, TLS, private access for readers, rollout and rollback in both languages. Check the consumer guidance, Changeset and built documentation.
