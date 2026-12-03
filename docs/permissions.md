# Permissions

The signed manifest is authoritative. The storefront only explains the
vocabulary; it never grants anything. Every call is checked against the live
installation, so a permission shown here is not a blanket grant.

## Network

An app without a network permission gets no outbound route. Do not request one
unless the app needs it.

| Permission | Web app | Container app |
| --- | --- | --- |
| `com.rumahl.os.network` | Brokered HTTP(S) to public and private origins the user approves. | Bridge network with LAN and internet. |
| `com.rumahl.os.network.internet` | Brokered HTTP(S), public destinations only. | Bridge network; the host firewall drops private, link-local and multicast destinations. |
| `com.rumahl.os.network.local` | Brokered HTTP(S), private destinations only. | Bridge network; the host firewall drops public destinations. |

Rules:

- A scoped permission wins over the broad one. Declaring both scopes grants
  nothing.
- Scoped permissions are not available to native apps (they share the host
  network) and are rejected for container apps that use a `host`-network
  service. Both combinations are install-time errors, not warnings.
- `local` containers can use mDNS and other LAN discovery. `internet`
  containers cannot see the router, LAN devices or local services.
- Network reach never implies file access, host devices or another app's data.

The storefront shows one card per declared permission with what the app can and
cannot do. The raw IDs stay in the catalog and the manifest.

## Other platform permissions

`com.rumahl.os.settings`, `com.rumahl.os.window`,
`com.rumahl.os.notification`, `com.rumahl.os.warnings`,
`com.rumahl.os.emergency`, `com.rumahl.os.theme`, `com.rumahl.os.info` and
`com.rumahl.os.capabilities` are granted per installation and re-checked at
call time. Filesystem access uses the separate `rumahl.files.read` and
`rumahl.files.write` family and is only ever granted for files the user picked.

Additional narrow resources:

- `com.rumahl.os.apps` — list the apps the user may launch (id, title,
  version, installation id, runtime). It never returns app data or secrets.
- `com.rumahl.os.storage` — read the calling installation's own data usage and
  quota. It does not list files.
- `com.rumahl.os.clipboard` — read and write plain text while the app is in
  front. The browser keeps its own clipboard permission prompt.
- `com.rumahl.pets.interact` — read the active pet, trigger built-in
  interactions and register pet menu actions. It is never part of a legacy
  capability list.

All of these are opt-in: an app that does not declare the permission is
refused by the bridge on every call.
