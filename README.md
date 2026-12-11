# my-service

Single-tenant Rust MCP service scaffolded from [markustripp/mstack](https://github.com/markustripp/mstack) (modules and versions in `mstack.json`).

- Routes: `/mcp`, `/health`, plus the embedded web UI from `web/`.
- The `notes` table and tools in `src/main.rs` are mstack's example domain. Replace them with this service's real tools.

## Verify

```bash
cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
cd web && npm run lint && npm run typecheck && npm run build
```

## Deploy

CI (`.github/workflows/deploy.yml`) builds a linux/amd64 image to `ghcr.io/dessolate/my-service` on every push to `main`. Deploying to Uncloud follows mstack's `mstack-deploy` skill: provision a host, `uc machine init`, point DNS, run the auth service, fill in `DOMAIN` in `compose.yaml`, then add the `UNCLOUD_CONFIG_B64` and `DEPLOY_SSH_KEY` repo secrets.
