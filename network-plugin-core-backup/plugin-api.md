# HugoSMP Plugin API v1

Plugins run as separate Node.js child processes. They receive a small capability checked API over IPC; they never receive Microsoft tokens, session cookies, database handles, filesystem write access, or a direct network API. A plugin must export `activate(api)` from the JavaScript entry file. It may return an async cleanup function.

## Manifest

The source directory contains `plugin.json`. A signed GitHub release publishes these three files at the release root:

- `hugo-plugin.json`
- `hugo-plugin.zip`
- `hugo-plugin.sig`

The ZIP contains a copy of the exact JSON manifest at its root. The release tag must match the manifest SemVer version. The manifest uses this shape:

```json
{
  "id": "example-plugin",
  "name": "Example Plugin",
  "description": "A short description",
  "category": "COMMUNITY",
  "version": "1.0.0",
  "apiVersion": 1,
  "entry": "index.mjs",
  "capabilities": ["accounts.read", "notifications.send"],
  "dependencies": {},
  "signingPublicKey": "-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----"
}
```

Supported categories are `NETWORK`, `COMMUNITY`, and `MANAGEMENT`. The Network category is only a category today; no VPN or network-routing plugin is included. Plugin IDs use lowercase letters, digits and hyphens. Versions and dependency ranges use SemVer.

## API

```js
export async function activate(api) {
  const accounts = await api.accounts.list();
  api.log.info(`Found ${accounts.length} permitted account records`);
  const remove = api.events.on('bot:status', (accountStatusList) => {
    // Handle a status update. The list excludes credentials and token data.
  });
  return async () => remove();
}
```

Available methods:

| API | Required capability | Result |
| --- | --- | --- |
| `api.accounts.list()` | `accounts.read` | Account IDs, display aliases, player names, status, AFK flag |
| `api.bots.start(accountId)` | `bots.control` | Start a bot process |
| `api.bots.stop(accountId)` | `bots.control` | Stop a bot process |
| `api.logs.read(accountId, limit)` | `logs.read` | Sanitized account log entries |
| `api.settings.read()` | `settings.read` | Server host, port and Minecraft version |
| `api.notifications.send(text)` | `notifications.send` | Dashboard notification, at most 500 characters |
| `api.events.on('bot:status', callback)` | `accounts.read` | Subscribe to public bot status snapshots |
| `api.events.on('bot:log', callback)` | `logs.read` | Subscribe to sanitized bot log entries |
| `api.log.info/warn/error(text)` | none | Write a sanitized plugin log entry |

The host verifies the capability again for every API request. `api.bots.*` is a global bot-control grant, so only the Owner can install, enable, or grant plugin capabilities. Team user permissions remain scoped per account.

## Signing and publishing

Create an Ed25519 key pair outside the plugin source directory and keep the private key offline. For example, with OpenSSL:

```sh
openssl genpkey -algorithm ED25519 -out publisher-private.pem
openssl pkey -in publisher-private.pem -pubout -out publisher-public.pem
```

Set `HUGO_PLUGIN_PRIVATE_KEY` and `HUGO_PLUGIN_PUBLIC_KEY` to those file paths. From the launcher repository root, package a plugin source directory that has `plugin.json` and the entry file:

```sh
node scripts/sign-plugin-release.js plugins/examples/community-hello release-plugin
```

Create a GitHub Release in the plugin repository, use the manifest version as the tag (for example `v1.0.0`), and upload the three generated assets. Add the public repository topic `hugosmp-plugin` to list it in the marketplace. The private key must never be committed or uploaded.

## Runtime limits

Archive limits are 25 MiB compressed, 60 MiB unpacked and 1,500 files. Absolute paths, path traversal and symlinks are rejected. Plugins run with Node's permission model and can read their own installation directory. The runtime exposes no network, file write, child process, or worker-thread permission. Keep the entry self-contained; third-party modules must be bundled into the release.

Node documents its permission model as defense in depth and explicitly says it does not provide a security guarantee against malicious code. A release signature proves who signed the package and that it was not changed; it does not make the publisher trustworthy. Install only plugins whose source and publisher you trust. Plugin activation is opt-in and automatic updates stop when the signing key or requested capabilities change.
