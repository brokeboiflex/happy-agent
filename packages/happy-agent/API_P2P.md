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
