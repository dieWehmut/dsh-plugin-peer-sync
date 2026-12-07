# dsh-plugin-peer-sync

Offline-first planning and explicit, additive synchronization of DSH plugin profiles across two or more nodes. It does not deploy DSH, restart hosts, create missing profiles, or contact a default peer.

## Requirements

- Node.js 22 or later.
- `dshmarket` and `dsh` available on each configured node, or explicit `marketCommand` and `dshCommand` overrides.
- SSH access for non-local nodes. The tool never prompts for credentials and uses `BatchMode=yes`.

## Configuration

```json
{
  "nodes": [
    { "name": "alpha", "ssh": "admin@alpha.example", "profiles": ["web"], "marketOrder": ["alpha", "beta", "gamma"] },
    { "name": "beta", "ssh": "admin@beta.example", "profiles": ["web"] },
    { "name": "gamma", "ssh": "admin@gamma.example", "profiles": ["web"] }
  ],
  "allowUpgrade": false,
  "uninstall": "keep"
}
```

Every node is both a source and a target by default. Set `role` to `source` or `target` to restrict its direction. `profiles` restricts inspection to existing profiles; omitting it discovers profiles. `dshHome` must be an absolute path. `env` can provide a string map for local commands.

The legacy configuration remains supported:

```json
{ "remote": "user@peer.example", "profiles": ["web"] }
```

`--peer`, `DSH_PLUGIN_SYNC_PEER`, and `DSH_PLUGIN_SYNC_REMOTE` provide the same single-remote compatibility mode. When no configuration is supplied, the legacy peer file is read from `$DSH_HOME/state/dsh-plugin-sync/peer`. No peer is hardcoded.

## Usage

```sh
# Read-only plan; exit 1 when changes are pending.
dsh-plugin-peer-sync --config dsh-plugin-sync.json --json

# Apply non-conflicting planned actions.
dsh-plugin-peer-sync --config dsh-plugin-sync.json --apply

# Select a release candidate explicitly and remove only plugins absent from all sources.
dsh-plugin-peer-sync --config dsh-plugin-sync.json --apply --allow-upgrade --uninstall extra

# Legacy two-node compatibility.
dsh-plugin-peer-sync --peer user@peer.example --profile web --check
```

`--check` is the default and always wins over `--apply` when it appears later. Check mode performs no mutations. Apply mode uses a local exclusive lock and continues independent actions when another node or dependency fails.

## Safety and failure behavior

- Multiple sources of the same plugin must agree on its spec; otherwise only that plugin is marked as a conflict.
- Installed versions and local `link:`, `file:`, or `workspace:` dependencies are not silently overwritten. Upgrade requests still report mismatches as conflicts.
- Missing profiles are never created. A failed inspection is isolated to its node, and a failed mutation is reported as a partial target result.
- Extra plugins are retained by default. `--uninstall extra` can remove them only during apply mode.
- Exit codes are `0` for a clean or successful apply, `1` for a read-only plan with pending actions, and `2` for usage errors, conflicts, node failures, or failed actions. JSON output stays on stdout; diagnostics go to stderr.

## Development

```sh
/opt/dsh/node/bin/npm test
/opt/dsh/node/bin/npm run check
NPM_CONFIG_CACHE=/tmp/dsh-plugin-sync-npm-cache /opt/dsh/node/bin/npm pack --dry-run
```

Tests use isolated local fixtures or in-memory adapters; no real SSH host, production profile, GitHub service, or QQ account is needed.
