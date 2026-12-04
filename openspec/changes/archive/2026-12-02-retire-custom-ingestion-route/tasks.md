## 1. Verify the deployment cutover

- [x] 1.1 Establish read access to an existing retained event. Deploy the standard server, remove the custom gateway route and verify that an authorized reader can retrieve the same historical event afterward.
- [x] 1.2 Verify a standard project-key upload through `POST /api/v1/logs` and read back the acknowledged event from the expected project.
- [x] 1.3 Verify that the former client request to the retired path fails and its event is absent. Record that the client was not updated and new reports using that protocol will fail.

## Production verification

On 2026-12-02, the authorized Explorer returned the same historical miniapp event before and after the Tower cutover. Its content digest and stored project and key attribution matched. A standard project-key upload through the public endpoint was acknowledged and read back from the verification project. The temporary credentials were revoked.

A request using the former client protocol returned HTTP 404. Its unique event ID was absent from both Explorer and the underlying store. The paperbroker miniapp was left for its owner to migrate. Until that migration, reports sent to the former endpoint will fail.
