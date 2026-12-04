## Cutover

Use the repository's standard server image and route reporting traffic to its ingestion endpoint. Remove the deployment-specific upload handler and gateway mapping. The retired protocol used a different envelope and credential, so redirecting its requests to the standard endpoint would not migrate the client.

Keep the existing PostgreSQL database, projects, grants and retention policy. Previously committed events remain available through the authorized Explorer APIs for as long as they are retained. Record a retained event identity before cutover so its readback can be checked afterward. The deployment does not update the old client or provision it with a new reporting credential.
