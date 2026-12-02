## Listener roles

Set the role when creating the HTTP listener. In split mode, allow only the upload route and its preflight on ingestion, plus the liveness and readiness probes. Check the role before authentication, reading bodies or sending UI redirects. Use the existing handlers for admitted routes so CORS, credentials and quota behavior stay consistent with single-listener deployments.

## Process lifecycle

One process owns the database pools, admission counters, metrics and retention worker. Complete database initialization once. A failed bind must release sockets and pools. Shutdown must close both listeners within the existing drain deadline.

## Deployment

Keep the base Compose and Kubernetes deployments compatible. The optional split examples provide separate endpoints. Publish ingestion through a TLS gateway and constrain management connections at the host or cluster network boundary. During migration keep the existing public route restrictions in place until every replica has switched.
