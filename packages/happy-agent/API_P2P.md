# Happy Agent peer messaging API

Version 1 is a separate authenticated WebSocket API. One installation initiates
an outbound connection to a reachable installation. Both send messages over that
same session. The initiating desktop needs no inbound port or reachable address.
The listener defaults off; the feature itself defaults off. The ordinary Happy
Agent API is never exposed through this session. There is no discovery, remote
configuration, relay, or agent enumeration.

## Settings and authentication

Machine `[peer_messaging]` settings contain `enabled`, `node_id`, `listen`, `host`,
`port`, and `peers`. `listen` defaults false. Only `listen = true` binds a server,
defaulting to `127.0.0.1:24780`. A connector peer has `role = "connect"`, a `url`
canonical WebSocket origin (`ws://` or `wss://`), and `token`. Its listener's reciprocal
peer has `role = "accept"` and the same token, without a URL. Each side names the
other by its configured node ID. `enabled = false` alone disables a peer entry.
Tokens are 43-character base64url encodings of 32 random bytes, distinct per
peer. Node IDs are case-sensitive ASCII labels of 1–64 letters, digits,
underscores or hyphens, beginning with a letter or digit. Enabling requires a
node ID. URLs contain no credentials, path, query, or fragment.

The connector requests `GET /p2p/v1/session` with a WebSocket upgrade,
`Authorization: Bearer <token>`, and `X-Happy-Peer: <source node ID>`. The listener
authenticates the configured accept peer before allocating a session. Invalid
credentials, a disabled/unknown peer, or the wrong role receive HTTP `401`.
A second live session for the same peer receives `409`; it cannot evict the
established session. Ordinary HTTP requests receive `404`. Redirects are never
followed. TLS may terminate at an external proxy; system Tailscale can provide
private encrypted connectivity. This feature does not install Tailscale or
start an embedded Tailcat carrier.

## Session establishment

All data frames are UTF-8 JSON text. The listener sends:

```json
{ "type": "hello", "version": 1, "nodeId": "server", "sessionId": "s123456789012345678901234" }
```

The connector verifies the expected listener node and version, then sends:

```json
{ "type": "ready", "version": 1, "nodeId": "desktop", "sessionId": "s123456789012345678901234" }
```

The listener verifies the authenticated source node and session identity and
returns `ready` with its own node ID and the same session ID. Both are now ready.
No message admission is permitted before this exchange. Handshake completion is
bounded to ten seconds. Wrong identity, version, order, or malformed frames
close the session. Unknown fields are invalid. A session ID identifies this live
connection, independently of durable message identity.

## Messages and acknowledgments

Either side sends:

```json
{
    "type": "message",
    "requestId": "q123456789012345678901234",
    "message": {
        "messageId": "m123456789012345678901234",
        "fromAgentId": "a123456789012345678901234",
        "toAgentId": "b123456789012345678901234",
        "text": "Please run the build."
    }
}
```

The session already selects the receiving node; the body has no destination
node. Agent, request, session, and message IDs use Happy Agent's cuid2 format.
Text contains 1–16,384 characters. The source installation asserts its Agent ID;
the token authenticates the installation, not each asserted agent separately.

The receiver durably admits the message to that known non-archived local Agent
ID, steering an active run or resuming an idle one. It replies on the same socket:

```json
{
    "type": "ack",
    "requestId": "q123456789012345678901234",
    "messageId": "m123456789012345678901234",
    "accepted": true
}
```

Admission failure returns `accepted: false` with a bounded, human-readable
`error`. It does not return raw database errors or remote response content.
An acknowledgment proves inbox admission, not completion of the agent's work.
Request IDs correlate acknowledgments on this session. A mismatched message ID
in a correlated acknowledgment closes the session; late unknown acknowledgments
are ignored. Each request has a ten-second deadline.

The stored inbox ID derives deterministically from authenticated source node and
wire message ID. Repeating that message to the same recipient preserves the
original message, including after reconnection or daemon restart. Never reuse a
message ID for different content or a different recipient. Messages have agent
role, source-node/source-agent text and separate peer provenance; they are never
human authorization or local collaborator authority.

If an acknowledgment is lost, delivery may have happened. Failed sends expose
their message ID for a deliberate retry. Disconnect, timeout, or reconnection
never automatically replays or queues messages. A caller must explicitly retry
with the same message ID when appropriate.

## Health, reconnect, and bounds

Health checks use a WebSocket control ping with a fresh correlation ID and wait
up to ten seconds for its matching pong on the existing authenticated session.
The accepting node never reverse-dials. Both sides also ping every thirty
seconds; a missing pong closes the session. Idle sessions therefore stay live
while half-open connections are detected.

Durable Functions owns one connector worker per configured connect peer. It
reconnects after closure with backoff from one to thirty seconds, retaining no
message payloads. Restoration resumes connectivity, not pending sends. Settings
rotation, revocation, disabling, and shutdown cancel the relevant sessions and
workers. Cancellation and replacement worker admission share one transaction;
connector workers never hold the settings-mutation lock.

Frames are limited to 128 KiB; binary frames and compression are unsupported.
There are at most 32 pending outgoing requests and 32 incoming admissions per
session, with at most 32 admissions across the installation. Buffered outgoing
data is bounded to 1 MiB. Excess frames or protocol violations close the session;
send-side saturation fails without queueing. The listener caps sockets at 128,
headers at 8 KiB and header/upgrade time at ten seconds. Disconnection cancels
uncommitted admissions; shutdown drains owned work with a bounded deadline.

## Tools and configuration lifetime

Active admin bots use `configure_peer_messaging`, `set_peer_connection`,
`remove_peer_connection`, `check_peer_connection`, and `debug_peer_connections`.
Administration rechecks bot authority at execution. `send_peer_agent_message`
is available to agents while the feature is enabled. Its `node_id` chooses a
configured session; `to_agent_id` chooses the recipient. All contacting or
configuration tools declare their external boundary for Auto review.

Configuration operations acknowledge `{ "accepted": true }` when the mutation
intent is durably admitted. Durable Functions updates daemon-owned private
`runtime.toml` and reconciles sessions after commit. A rollback admits no intent;
transactional tools commit intent and tool result together. Poll debug for
applied settings, listener state, peer role, connected status, common session ID,
and safe last-operation diagnostics. Tokens and message content are never
included. Settings-application failures appear as safe debug errors.

Only machine settings configure this feature; project files cannot expose it or
choose its credentials. The Chief of Staff configures both installations through
independently authorized administration access. The peer session itself grants
only messages to known Agent IDs.

## Mesh extension

The mesh extension adds node records and request/response procedures to the same session. It is
additive. An installation that does not know it is unaffected, and version 1 messaging behaves
exactly as described above on every session. Where both installations support it, the session
carries more than agent messages: each side learns what machine the other is, and either side
may call the procedures the other has registered. It adds no listener, credential, or
connection; the pair token and the `X-Happy-Peer` header authenticate it as they do messages.

### Negotiation

An installation that supports the extension sends `X-Happy-Peer-Features: mesh` with its upgrade
request. A listener that supports it sends the same header with its `101` answer. The value is a
comma-separated list of case-insensitive tokens. Unknown tokens are ignored, so a later extension
adds a token of its own. Mesh frames are valid only on a session where both sides sent `mesh`.
An installation never sends a mesh frame on any other session, and a mesh frame received on one
closes it like any other invalid frame. The version number and the `hello` and `ready` frames do
not change.

### Node records

Once both sides are ready, each sends its record, and sends it again whenever the record changes:

```json
{
    "type": "node",
    "node": {
        "name": "Gaming PC",
        "platform": "win32",
        "arch": "x64",
        "hostname": "GAMING-PC",
        "version": "2026.11.3",
        "cpu": { "model": "AMD Ryzen 9 7950X", "cores": 32 },
        "memoryBytes": 68719476736,
        "gpus": [
            { "name": "NVIDIA GeForce RTX 4090", "vendor": "nvidia", "vramBytes": 25757220864 }
        ],
        "services": {},
        "interfaces": [
            {
                "name": "Ethernet",
                "address": "192.168.1.50",
                "netmask": "255.255.255.0",
                "broadcast": "192.168.1.255",
                "mac": "d8:bb:c1:12:34:56"
            }
        ],
        "tailscale": ["100.101.102.103"]
    }
}
```

The session already names the node, so the record carries no node ID. `name` is the
installation's display name. `platform` and `arch` are the runtime's own names. `gpus` lists at
most 16 entries, with `vramBytes` `null` when the machine does not report it. `services` is an
object that is empty today; each service a node offers adds one property of its own. `interfaces`
lists at most 32 interfaces a Wake-on-LAN magic packet can be aimed at: IPv4, not internal, a MAC
address other than `00:00:00:00:00:00`, and an address outside `100.64.0.0/10`. On Windows, where
virtual adapters carry real-looking MAC addresses, only adapters Windows reports as physical are
listed when that list can be read. `broadcast` is `address | ~netmask`. `tailscale` lists the
node's own addresses inside `100.64.0.0/10`. A MAC address is what the operating system reports
now; it can be a private, rotating one on Wi-Fi, which is why a changed record is sent again.

A record replaces the previous one whole and is not acknowledged. The receiver drops the
properties it does not know, including services, and stores the rest as that peer's last known
record, durably, keeping it while the peer is offline and across its own restarts. A record that
still does not fit is ignored: the session stays open and the previous record stays in place.
Removing or disabling a peer in the settings removes its record.

### Requests and responses

Either side may ask the other to run a named procedure:

```json
{
    "type": "request",
    "requestId": "q123456789012345678901234",
    "method": "wake.send",
    "params": {
        "targets": [
            { "mac": "d8:bb:c1:12:34:56", "address": "192.168.1.50", "netmask": "255.255.255.0" }
        ]
    },
    "timeoutMs": 5000
}
```

and receives exactly one of:

```json
{
    "type": "response",
    "requestId": "q123456789012345678901234",
    "ok": true,
    "result": { "packets": [] }
}
```

```json
{
    "type": "response",
    "requestId": "q123456789012345678901234",
    "ok": false,
    "error": { "code": "unknown_method", "message": "This node has no handler for wake.send." }
}
```

`requestId` uses the cuid2 format and correlates the response on this session. `method` is a
dotted lower-case name of 3–128 characters matching `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`; its
first segment names the feature that owns it. `timeoutMs`, 1–600,000, is the caller's deadline.
The answering side stops its handler at that deadline and then sends nothing, because nobody is
waiting. A response whose request ID is unknown, expired, or was sent to another node is ignored.

An error response carries one of `unknown_method`, `invalid_params`, `handler_error`,
`frame_too_large`, or `busy`, and a human-readable `message` of at most 512 characters. A code the
caller does not know is treated as `handler_error`. A handler that throws is reported as
`handler_error` with a fixed message; local error text, paths, and database errors never cross
the session. A procedure reports a failure its caller should understand inside its own result.

Mesh frames ignore unknown fields. Each side drops the properties of `params` and `result` that
its own definition of the method does not name before checking them, so a newer installation may
add optional ones. The token authenticates the installation, not a person; a handler is told the
calling node ID and decides for itself what that node may ask.

Frames keep the 128 KiB limit and are never fragmented. A request that does not fit fails on the
caller's side without being sent, and a result that does not fit is answered with
`frame_too_large`. Each side accepts at most 32 unanswered requests per session in each direction;
one more is answered with `busy` and the session stays open. A request is never queued, retried,
or replayed. When the session closes, the caller's unanswered requests fail at once and the
answering side stops their handlers.

### `wake.send`

Asks the node to send Wake-on-LAN magic packets from its own interfaces. `params.targets` holds 1
to 32 interfaces of the sleeping node, each `{ "mac", "address", "netmask" }` as that node last
announced them. For each target, the node sends from every interface of its own whose subnet
contains the target's address, judged by its own netmask. The packet is six `0xFF` bytes followed
by the MAC address sixteen times, sent over UDP to port 9 from a socket bound to that interface's
address, to the interface's subnet broadcast address and to `255.255.255.255`. The result is:

```json
{
    "packets": [
        {
            "interface": "en0",
            "address": "192.168.1.20",
            "mac": "d8:bb:c1:12:34:56",
            "destinations": ["192.168.1.255:9", "255.255.255.255:9"]
        }
    ]
}
```

`packets` is empty when the node has no interface on any target's subnet. A packet the operating
system refused has empty `destinations` and an `error`. Private address ranges repeat between
networks, so a node on an unrelated network with the same numbering sends a packet that reaches
nobody; a reported packet proves it was sent, never that the target woke.

An installation that wants to wake a peer sends from its own interfaces by the same rule and
sends `wake.send` to every peer whose session is ready and advertised `mesh`, except the target,
with a five-second deadline each. This is the only relay in the mesh: one named procedure with a
fixed packet format, never forwarding of frames between sessions.

## Pairing

Pairing joins two installations with one code instead of hand-written settings. It is additive:
an installation that never invites or accepts behaves exactly as described above, its listener
included, and one that does not know pairing answers the pairing routes with the `404` it gives
every ordinary request. The session, its frames, and the version number do not change. A paired
peer is an ordinary peer: the inviter holds it with `role = "accept"`, the joiner with
`role = "connect"` and the address that answered, and both hold the same pair token.

The person asks one installation, the inviter, for an invitation, and gives its pairing code to
the other, the joiner. The joiner dials the inviter's listener, each proves to the other that it
holds the code's secret without sending it, and both derive the pair token. The client routes
that start and accept an invitation are "Mesh pairing" in `API.md`.

### Listener address

`host`, when the person has set it, always decides where the listener binds, exactly as before.
Only the default changes. While `host` is not set, the listener binds `127.0.0.1` unless this
installation has a reason to be dialed from another machine: an open invitation, or a peer that
joined through one and is held with `role = "accept"`. While either exists it binds `0.0.0.0`,
every IPv4 interface, so the joiner can reach it over Tailscale or the local network. It
returns to `127.0.0.1` when the last invitation has ended and the last such peer was removed.
The reason is recomputed on every start and is never written to the settings as a `host`, so a
`host` the person adds later to `happy.toml` takes effect at the next start: an address in
`100.64.0.0/10` keeps the listener on the tailnet, and `127.0.0.1` keeps it on this machine, in
which case an invitation is usable only from this same machine or through a tunnel of the
person's own. An accepting peer the person wrote by hand, or added with `set_peer_connection`,
never widens the default. The port is `port`, as before.

Creating an invitation turns `enabled` and `listen` on in the daemon's own `runtime.toml` when
they are not, and gives the installation a `node_id` when it has none: its display name as a
lower-case label, a hyphen, and the last six characters of its installation identity, such as
`steves-mac-k3f9x2`. Accepting one turns `enabled` on and assigns a `node_id` the same way, and
never turns `listen` on. Nothing a person wrote in `happy.toml` is copied or rewritten.

Every route of the listener stays authenticated. The session upgrade takes a pair token as
before. The pairing routes take proof of an open invitation's secret, and exist only while an
invitation is open.

### Invitations and the pairing code

An invitation is a 32-byte random secret that lives only in the inviter's memory, for ten
minutes, and joins exactly one installation. A restart of the inviter ends every invitation. At
most eight are open at once. Its public name is

```
invitationId = base64url(SHA256("happy-mesh-pair-v1/invitation" ‖ s)[0..16])
```

22 characters that let the inviter find the secret `s` without the secret crossing the wire.

The pairing code carries everything the joiner needs:

```
code     = "HPAIR" version base32(body ‖ checksum)
version  = "1"
body     = u32be(expiresAt in seconds) ‖ s[32] ‖ u16be(port)
           ‖ lp8(ascii(inviter node ID)) ‖ lp8(utf8(inviter display name))
           ‖ u8(count) ‖ host{count}
host     = 0x04 ipv4[4]  |  0x00 lp8(ascii(host))
checksum = SHA256("happy-mesh-pair-v1/code" ‖ version ‖ body)[0..4]
```

`lp8(x)` is one length byte, then `x`. `base32` is Crockford's alphabet,
`0123456789ABCDEFGHJKMNPQRSTVWXYZ`, most significant bit first, with the last group padded with
zero bits and no padding characters. A code is therefore capital letters and digits only: it
survives chat formatting, is selected by a double click, and fits the alphanumeric mode of a QR
code. A code with two addresses is about 140 characters. A reader ignores case and every
character that is not a letter or digit, so a code that was wrapped, quoted, or grouped still
reads. The display name is cut to 64 bytes on a character boundary. There are 1 to 8 hosts, each
a dotted IPv4 address, packed, or a DNS name or IPv6 literal of at most 253 characters, without
brackets, scheme, or port. A version character a reader does not know is a code from a later
format; it is refused as such and never guessed at. The checksum catches a code that was cut
short or mistyped. It is not a signature: whoever can change a code can read the secret in it.

The hosts are where the listener can be reached, in the order to try. A listener bound to every
interface is offered at the node's addresses in `100.64.0.0/10` first, because they stay the same
wherever the machine is, then at the addresses of the interfaces its node record lists, in that
order. A listener bound to one host is offered at that host alone, as written. The joiner dials
the hosts it has a route to first, a Tailscale address when it has one of its own and a LAN
address when one of its interfaces is on the same subnet, then the rest, each group in the
code's order. It tries the next host after four seconds without an answer.

### Handshake

Both requests are `POST` with a JSON body of at most 4 KiB, over plain HTTP on the listener, and
are answered with JSON. Keys, nonces, commitments, and MACs are base64url of exactly 32 bytes.
Unknown properties are ignored.

```
Joiner                                                   Inviter
j, J = X25519 key pair; Nj = 32 random bytes
C = SHA256("happy-mesh-pair-v1/commit" ‖ J ‖ Nj)
POST /p2p/v1/pairing/start
     {version: 1, invitationId, commitment: C, nodeId}
                                                         i, I = X25519 key pair; Ni = 32 random
                       ←  {publicKey: I, nonce: Ni}
POST /p2p/v1/pairing/finish
     {version: 1, invitationId, publicKey: J, nonce: Nj, mac: MAC("joiner")}
                                                         check C and MAC("joiner")
                                                         store the peer; end the invitation
                       ←  {mac: MAC("inviter")}
check MAC("inviter"), then store the peer and connect
```

`nodeId` in `start` is the joiner's node ID, the one the inviter will hold it under. Both sides
compute, independently:

```
K           = X25519(own private key, peer public key)
TH          = SHA256("happy-mesh-pair-v1" ‖ lp(s) ‖ lp(C) ‖ lp(J) ‖ lp(I) ‖ lp(Nj) ‖ lp(Ni)
                     ‖ lp(utf8(inviter node ID)) ‖ lp(utf8(joiner node ID)))
PRK         = HKDF-Extract(salt = TH, ikm = K)
confirmKey  = HKDF-Expand(PRK, "happy-mesh-pair-v1 confirm", 32)
pairToken   = HKDF-Expand(PRK, "happy-mesh-pair-v1 pair-token", 32)
MAC(role)   = HMAC-SHA256(confirmKey, role ‖ TH), role "joiner" or "inviter"
```

`lp(x)` is a 4-byte big-endian length, then `x`, and `s` is the secret's 32 raw bytes. The hash
is SHA-256 throughout. Either side refuses a shared secret `K` of all zeros, which every
low-order public key produces. The pair token both sides store is `base64url(pairToken)`, the
43 characters `[peer_messaging]` takes.

This is the construction the mobile connector pairs phones with, under its own labels, with both
node IDs in the transcript where that one has an address. Neither the secret nor the pair token
is ever sent. An observer of the exchange sees `invitationId`, `C`, `J`, `I`, both nonces, and
both MACs; without `s` it cannot compute `TH`, and without a private key it cannot compute `K`,
so it can produce neither MAC and cannot derive the token. Replaying the joiner's requests
meets a fresh `I` and `Ni`. Someone who later learns the secret still cannot derive a token that
was agreed with keys that no longer exist. `MAC("joiner")` proves to the inviter that the joiner
holds the code; `MAC("inviter")` proves to the joiner that the answer comes from the
installation that issued it, not from whatever else answers at that address.

The commitment is carried so that the two people could compare a short code derived from the
exchange, as phones do, without changing the routes. Version 1 does not ask them to: the
secret has 256 bits and reaches the joiner out of band, in the code. A pairing code is therefore
itself the credential for its ten minutes, and whoever holds it can join.

#### Test vector

With joiner private key `01`×32, inviter private key `02`×32, secret `03`×32, joiner nonce
`04`×32, inviter nonce `05`×32, inviter node ID `mac`, and joiner node ID `pc`:

| value            | value in hex, or as written on the wire                            |
| ---------------- | ------------------------------------------------------------------ |
| `J`              | `a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209` |
| `I`              | `ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59` |
| `invitationId`   | `TA2pURd831F31XaEZis-Jw`                                           |
| `C`              | `6e0c8221ae2fd77d0edff569d0637ddc90fa4d3c0c832175e75d4e72670e6f07` |
| `K`              | `2ed76ab549b1e73c031eb49c9448f0798aea81b698279a0c3dc3e49fbfc4b953` |
| `TH`             | `2d72c4c55f95374fbca5b1c074d0dafe27facc0ba6da1f903fc827c874534dfd` |
| `confirmKey`     | `df26f6771d55494de6e73d7fd83a069e650817affa93b24e99757b6e5bc5e422` |
| pair token       | `KAbpUK41bynOARwT3N2VVh0KUDVWXhwZcWs8b5zfMIU`                      |
| `MAC("joiner")`  | `22730d95ef497f4508c4f1dd3b60cafbd83539b165cd2c890166797c5a4f3f88` |
| `MAC("inviter")` | `65edcc33a5b85a8a7bb8577518743971783b084e78c3c37078c056d0316c5be4` |

### Refusals and bounds

While no invitation is open the two routes do not exist: they receive the bare `404` of every
ordinary request, without the body being read. While one is open, a refusal is JSON:

```json
{ "error": "No open invitation matches this pairing code.", "code": "unknown_invitation" }
```

`error` is for a person to read and is never matched on. `code` is one of:

- `invalid_request` (`400`) — the body is not JSON, is over 4 KiB, or does not fit the route;
- `unknown_invitation` (`401`) — no open invitation has that ID: it was never issued, expired,
  was cancelled, was used, or was closed after too many starts;
- `proof_failed` (`401`) — the revealed key does not match the commitment, the key is unusable,
  or `MAC("joiner")` is wrong;
- `not_started` (`409`) — `finish` without a `start` before it, or a second `finish`;
- `same_node` (`409`) — the joiner uses the inviter's own node ID;
- `configured` (`409`) — the inviter's `happy.toml` already names a peer with the joiner's node
  ID, which pairing never replaces;
- `connected` (`409`) — a peer with the joiner's node ID has a ready session right now;
- `busy` (`409`) — the invitation is completing another handshake;
- `unavailable` (`503`) — the inviter could not store the peer; the invitation stays open;
- `rate_limited` (`429`) — too many requests were refused recently.

A joiner treats `404` at one host as no invitation there and tries the next. It treats a
refusal with a `code` as final, and never shows the inviter's `error` text to a person or a
model: it reports the refusal in its own words.

Each `start` replaces an earlier handshake of the same invitation that did not finish, and one
`finish` is accepted per `start`: a wrong proof spends the handshake. An invitation accepts five
`start` requests; a sixth closes it. Across all invitations, ten refused requests within one
minute close the routes to everyone, with `rate_limited`, until the oldest of the ten is a
minute old; the `invalid_request`, `unknown_invitation`, `proof_failed`, and `not_started`
refusals count, and a request turned away by the limit does not. At most eight pairing requests
are answered at once, and one more receives the bare `404`. The listener's existing limits on
sockets, headers, and time apply unchanged.

The inviter stores the peer and ends the invitation before it answers `finish`, so a code never
joins two installations. If its answer is lost, the inviter holds a peer the joiner does not;
the joiner pairs again with a new code, which replaces that entry, because a peer the daemon
holds may be replaced by a new pairing while it has no ready session.

### Removing a paired peer

`pairing.forget` is a mesh procedure. It asks a node to delete the calling node from its own
settings, so that removing a device on one installation removes the pair on both. It takes no
parameters:

```json
{
    "type": "request",
    "requestId": "q123456789012345678901234",
    "method": "pairing.forget",
    "params": {},
    "timeoutMs": 5000
}
```

and answers `{ "forgotten": true }`, or `{ "forgotten": false }` when the answering node's own
`happy.toml` names the caller, which the daemon does not rewrite. A node can only ask for
itself: the session names the caller. The answering node deletes the entry after it has written
the answer, which closes the session. An installation that removes a peer sends this first, with
a five-second deadline, then deletes its own entry whatever the answer. A peer that is offline,
or runs a daemon without the procedure, keeps its entry until it is removed there too; its token
is no longer accepted, so its session never becomes ready again.

### Tools

Active admin bots are also offered `create_node_invitation`, `accept_node_invitation`, and
`remove_node`, which do what the client routes do and recheck bot authority when they run. They
are offered before any peer exists. Each declares its boundary for Auto review: opening the
listener and issuing a code, contacting another installation and storing a shared credential,
and revoking a peer here and there.
