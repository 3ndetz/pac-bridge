# Operating the experimental ACP bridge

The source HAPI runner, the relay and each authenticated controller are separate
processes. Restarting one does not require registering another HAPI machine.
Retain the previous runtime, source configuration and relay until existing
sessions have finished; a session established through an old relay cannot be
assumed to survive a relay cutover.

Use an authenticated TLS relay with a stable address, a private authorization
file containing token hashes, and private key files readable only by the service
account. A service manager should start the relay after networking and restart
it after failure. Persist its code, Node runtime, certificate and authorization
file outside temporary directories. Preserve token and certificate identity
when moving existing clients.

The controller must run as the same operating-system user who authenticated
Claude Code. Its service or scheduled task needs a stable Node runtime, the
bridge adapter and dependencies, its private agent token, the trusted relay
certificate, and `PAC_AGENT_RECONNECT=1`. On Windows an interactive logon task
requires that user to be logged in; this does not establish unattended boot
operation. Configure restart after failure and propagate the child exit status.

The source profile needs stable copies of the PAC adapter, dependencies, source
token and trusted certificate. Its existing HAPI runner must inherit those paths
and the relay address before it starts. Retain its machine identity, existing
workspace roots and native models. Do not publish tokens, credentials, private
keys or individual installation paths in the repository.

Verify each change in order: relay and controller readiness, model discovery,
a real source file operation and visible answer through the existing HAPI
machine, then recovery after independently restarting relay and controller.
Archive only the disposable verification session. A service restart is not a
reboot test; logon and reboot recovery require their own verification.

## Updating an existing workstation profile

The workstation adapter in `adapters/workstation/` serves existing OpenCode
profiles with `pac/*` model IDs and a workstation controller launched through
Docker. It uses that controller's scoped bridge and the matching workstation
plugin. The provider-mode installer and the relay in this repository have their
own configuration and session bindings.

In the service user's existing profile, run the following from the PAC Bridge
checkout. Set `--runtime-root` to the existing directory containing
`hapi-opencode`, `bridge` and `bridge-secrets`. The bridge must still read the
token store under that directory. The installer retains the profile's existing
OpenCode binary, workspace roots and controller settings.

```sh
node adapters/workstation/install-hapi.mjs --runtime-root /path/to/existing/runtime
```

The installer updates the command in the same launcher directory. Existing ACP
processes keep their loaded adapter until their sessions are stopped and resumed.
When changing service configuration, use
`node adapters/workstation/run-hapi.mjs runner start-sync --workspace-root /path/to/workspaces`.
Verify at least one original OpenCode session ID with its existing controller
binding. Future changes to the adapter take effect on new ACP processes after
updating the checkout referenced by the launcher.
