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
When the receiver has the mesh extension and does not allow the authenticated
source peer to control it (`peerControlsThis: false`), admission is refused
with `accepted: false`.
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

A record may also carry one optional `links` object describing this node's control policy and
device-map facts:

```json
{
    "links": {
        "peers": [
            {
                "nodeId": "mac",
                "name": "Steve's Mac",
                "platform": "darwin",
                "peerControlsThis": true
            }
        ],
        "phones": [
            {
                "deviceId": "dv3n8k1m5q9r2t6w0y4z7a1c",
                "phoneId": "p123456789012345678901234",
                "name": "Steve's iPhone",
                "platform": "ios",
                "computers": [
                    {
                        "nodeId": "mac",
                        "deviceId": "dv3n8k1m5q9r2t6w0y4z7a1c",
                        "name": "Steve's Mac",
                        "platform": "darwin"
                    }
                ]
            }
        ],
        "pending": [
            {
                "a": "mac",
                "b": "pc",
                "want": "bControlsA",
                "waitingFor": ["pc"]
            }
        ]
    }
}
```

`links.peers` lists at most 100 configured peers (`nodeId`, `name`, `platform`,
`peerControlsThis`), `links.phones` lists at most 64 paired phones (`deviceId`, `phoneId` or
`null`, `name`, `platform`, and at most 100 `computers`), and `links.pending` lists at most 200
pending pair changes (`a`, `b`, `want` one of `"both"`, `"aControlsB"`, `"bControlsA"`, `"none"`,
and `waitingFor` of 1–2 node IDs). Facts in `links` are for display and early refusal only; every
action is checked again on the callee against its own durable `peerControlsThis`. A receiver that
cannot read `links` drops that property alone and keeps the rest of the record.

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
`frame_too_large`, `busy`, or `forbidden`, and a human-readable `message` of at most 512
characters. A code the caller does not know is treated as `handler_error`. A handler that throws
is reported as `handler_error` with a fixed message; local error text, paths, and database errors
never cross the session. A procedure reports a failure its caller should understand inside its own
result.

Mesh frames ignore unknown fields. Each side drops the properties of `params` and `result` that
its own definition of the method does not name before checking them, so a newer installation may
add optional ones. The token authenticates the installation, not a person; the callee enforces
access control using the session-proven caller node ID, never a claim inside `params`.

### Access classes

Every mesh procedure declares `access: "link" | "control"`. A procedure with no declaration
defaults to `"control"` (fail closed). Before validating parameters or invoking a handler, the
callee checks the authenticated session's caller node ID against its own durable
`peerControlsThis` setting for that peer (default `true` for existing and newly paired links):

- `link` — allowed on any authenticated peer session regardless of `peerControlsThis`.
- `control` — allowed only when `peerControlsThis` is `true` for the session-proven caller node
  ID; otherwise refused with error code `forbidden` (for mesh procedures) or `accepted: false`
  (for version 1 `message` frames).

One narrow transfer-scoped exception applies inside `control` so that a node controlling a peer
(`A → B` one-way) can still push files to it (`send_to_node` and ComfyUI jobs carrying
`input_files`):

- A callee lets a caller whose `peerControlsThis` is `false` run `transfer.manifest`,
  `transfer.read`, and `transfer.hash` **only** when the callee's own transfer record shows a
  live (`state` not `completed`, `failed`, or `cancelled`) outgoing transfer that the callee
  itself offered to that exact session-proven caller node ID with `transfer.offer`,
  `params.path` matches that transfer's offered source path (and any `listingId` belongs to that
  same transfer and caller), and no more than one hour (`3,600,000` ms) has elapsed since the
  offering node's own `createdAt` timestamp for that transfer (independent of what the reader
  reports).
- Once that transfer finishes, once the one-hour hard limit elapses, or for any other
  `transferId` or any other path, those three procedures are refused with `forbidden`.
- Every other `transfer.*` procedure (`transfer.offer`, `transfer.status`, `transfer.files`,
  `transfer.cancel`) stays strictly `control` and is always refused with `forbidden` when
  `peerControlsThis` is `false`.

Every peer-reachable entry point on a session and its access class:

| Entry point                     | Feature         | Access class | Notes                                                                                                          |
| ------------------------------- | --------------- | ------------ | -------------------------------------------------------------------------------------------------------------- |
| `hello`, `ready`, `ping`/`pong` | Peer messaging  | `link`       | Session establishment and keepalive                                                                            |
| `node` frame                    | Mesh            | `link`       | Node record exchange (including `links`)                                                                       |
| `message` frame                 | Peer messaging  | `control`    | Delivers an agent message to a local agent                                                                     |
| `wake.send`                     | Mesh            | `link`       | Relay Wake-on-LAN magic packets                                                                                |
| `pairing.forget`                | Mesh pairing    | `link`       | Delete the session-proven caller peer                                                                          |
| `bible.changed`                 | Bible           | `link`       | Hint to fetch the shared Bible repository                                                                      |
| `links.apply`                   | Mesh links      | `control`    | Apply one link or control change on the callee                                                                 |
| `delegate.start`                | Mesh delegation | `control`    | Create and start a remote task agent                                                                           |
| `delegate.status`               | Mesh delegation | `control`    | Inspect a delegated task                                                                                       |
| `delegate.cancel`               | Mesh delegation | `control`    | Abort a delegated task                                                                                         |
| `delegate.agents`               | Mesh delegation | `control`    | Enumerate bots and tasks                                                                                       |
| `delegate.finished`             | Mesh delegation | `link`       | Deliver outcome of a task the callee itself delegated to the session-proven caller; ignored for any other task |
| `transfer.manifest`             | Mesh transfers  | `control`    | List files below a path (or live `transfer.offer` source offered by callee to caller)                          |
| `transfer.read`                 | Mesh transfers  | `control`    | Read byte range of a file (or live `transfer.offer` source offered by callee to caller)                        |
| `transfer.hash`                 | Mesh transfers  | `control`    | Hash a file or prefix (or live `transfer.offer` source offered by callee to caller)                            |
| `transfer.offer`                | Mesh transfers  | `control`    | Ask callee to fetch and write files                                                                            |
| `transfer.status`               | Mesh transfers  | `control`    | Poll transfer status                                                                                           |
| `transfer.files`                | Mesh transfers  | `control`    | Read per-file transfer outcomes                                                                                |
| `transfer.cancel`               | Mesh transfers  | `control`    | Cancel a transfer                                                                                              |
| `comfyui.start`                 | ComfyUI         | `control`    | Queue a ComfyUI workflow                                                                                       |
| `comfyui.status`                | ComfyUI         | `control`    | Poll a ComfyUI run                                                                                             |
| `comfyui.cancel`                | ComfyUI         | `control`    | Cancel or interrupt a ComfyUI run                                                                              |
| `comfyui.release`               | ComfyUI         | `control`    | Delete staged ComfyUI output files                                                                             |
| `comfyui.describe`              | ComfyUI         | `control`    | Query live ComfyUI devices, queue, and models                                                                  |
| Any undeclared procedure        | —               | `control`    | Fail closed                                                                                                    |

### `links.apply`

Access class: `control`. Runs one device-map step on the callee on behalf of a peer that controls
it. `params` is one of four actions:

```json
{ "action": "setControl", "peer": "mac", "peerControlsThis": false }
```

```json
{ "action": "createInvitation", "peerControlsThis": false }
```

```json
{ "action": "acceptInvitation", "code": "HPAIR1...", "peerControlsThis": true }
```

```json
{ "action": "removePeer", "peer": "pc" }
```

- `setControl` — sets whether `peer` (a valid node ID configured on the callee) may control the
  callee, persists it, and announces the updated record. Refuses with `not_found` if `peer` is not
  a configured peer on the callee.
- `createInvitation` — opens a pairing invitation on the callee (as `POST /v0/mesh/pairing/invitations`
  does) and returns its pairing `code`. Optional `peerControlsThis` (default `true`) sets the
  initial `peerControlsThis` flag persisted for the newly joined peer in the same database
  transaction that admits it.
- `acceptInvitation` — accepts `code` (1–1,024 characters) on the callee (as `POST /v0/mesh/pairing/accept`
  does). Optional `peerControlsThis` (default `true`) sets the initial `peerControlsThis` flag
  persisted for the newly joined peer in the same database transaction that admits it, so a
  newly created one-way link starts in its requested direction without briefly granting both-way
  control.
- `removePeer` — removes `peer` from the callee (as `DELETE /v0/mesh/nodes/:nodeId` does). Succeeds
  idempotently when `peer` is already absent. When `peer` equals the session-proven caller node
  ID, the callee writes the response first and deletes the peer on the next event-loop turn so the
  response is not cut off by session closure.

The result is one of:

```json
{ "ok": true }
```

```json
{ "ok": true, "code": "HPAIR1..." }
```

```json
{
    "ok": false,
    "reason": "configured",
    "message": "Node pc is set up in happy.toml on this computer."
}
```

`code` is present only for `createInvitation`. `reason` is one of the mesh pairing failure reasons
(`invalid_code`, `unsupported_code`, `expired`, `closed`, `refused`, `unreachable`,
`rate_limited`, `same_node`, `configured`, `connected`, `too_many_invitations`,
`listener_unavailable`, `no_address`, `not_found`, `failed`); later installations may add reasons.
`message` is a human-readable sentence of at most 1,024 characters.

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

### Delegated tasks

An agent on one node hands a task to another node with `delegate_to_node`. Five procedures carry
it. They are the first way one installation learns of, and starts, agents on another: version 1
messaging above still has no agent enumeration, and an installation without the mesh extension is
not affected.

`delegate.start` asks the node to create a fresh agent for a task and hand it the prompt:

```json
{
    "taskId": "tz4a98xxat96iws9zmbrgj3a",
    "fromAgentId": "a123456789012345678901234",
    "title": "Render the title frames",
    "prompt": "Render three frames of the title screen and say where they are.",
    "model": "gpt-6.2-sol",
    "effort": "medium",
    "permissionMode": "auto"
}
```

`taskId` is a cuid2 the asking node chose; it names the task on both nodes for good. `fromAgentId`
is the asking agent. `title` is one line of 1–256 characters and becomes the name of the
conversation. `prompt` holds 1–50,000 characters; a request that does not fit one frame fails on
the asking side, so a longer brief travels as a file. `model`, `effort`, and `provider` are
optional and name what the answering node offers; without `model` it uses its own default.
`permissionMode` is `read_only`, `workspace_write`, `auto`, or `full_access`: the mode of the
asking agent, or the narrower one it chose, and the mode the new agent runs in. The result is one
of:

```json
{
    "accepted": true,
    "agentId": "b123456789012345678901234",
    "folder": "C:\\Users\\steve\\happy\\Tasks\\render_the_title_frames"
}
```

```json
{
    "accepted": false,
    "code": "invalid_model",
    "message": "Node pc does not offer the model \"gpt-9\". Node pc offers: ..."
}
```

An accepted task is a task of the answering installation: one new agent in a folder of its own,
listed with that installation's other tasks, which a person there can open, follow, and steer.
The prompt is its first message, from the asking agent, and its instructions say whose task it
is and that only its final message is sent back. Creating the agent, delivering the prompt, and
recording the task commit together. Asking again with the same `taskId` creates nothing and
answers with the same `agentId`, so a start whose answer was lost is safe to repeat. `code` is
`invalid_model` when the model, provider, or effort is not offered there, or `unavailable`; later
installations may add codes, and `message` is always a sentence for the asking agent.

Nothing holds a request open while the task runs. When the new agent stops for the first time,
the answering node records how the task ended in the transaction that settles the agent, and
sends `delegate.finished` to the asking node:

```json
{
    "taskId": "tz4a98xxat96iws9zmbrgj3a",
    "agentId": "b123456789012345678901234",
    "state": "completed",
    "answer": "Three frames are in my folder: frames/0001.png ...",
    "error": null
}
```

`state` is `completed`, `failed`, or `cancelled`. `answer` is the agent's final message, verbatim:
the text after its last tool call, never its progress before one. It is `null` unless `state` is
`completed`. An answer over 40,000 characters is cut and says so. `error` is a sentence saying why
there is no answer: the remote failure text, or that the run was stopped on that node. The result
is `{ "received": true }`. The answering node sends it again, with growing pauses of at most 30
seconds and at once when the session returns, until it is acknowledged, across closed sessions
and restarts of either daemon, and stops only when the asking node is no longer one of its
configured peers. The asking node acts on the first one and acknowledges every later one without
effect, and it accepts a report only from the node the task was handed to. It gives the outcome to
the asking agent once: as the result of the tool call still waiting for it, or else as a message in
that agent's conversation. Later runs of the same remote conversation are not reported.

`delegate.status` and `delegate.cancel` take `{ "taskId": "..." }` and answer alike:

```json
{
    "known": true,
    "state": "running",
    "agentId": "b123456789012345678901234",
    "folder": "C:\\Users\\steve\\happy\\Tasks\\render_the_title_frames",
    "answer": null,
    "error": null
}
```

or `{ "known": false }` when the answering node has no task with that ID from the asking node,
which also tells an asking node that an unconfirmed start never happened. `state` is `running` or
one of the three final states. `delegate.cancel` ends a running task as `cancelled`, aborts its
agent's current run and that agent's own collaborators at once, and answers with the task as it
stands; the conversation itself stays. A task that had already ended is returned unchanged.

`delegate.agents` takes `{}` and lists the agents another node's agents may address with a
version 1 message:

```json
{
    "agents": [
        {
            "agentId": "c123456789012345678901234",
            "name": "Chief of Staff",
            "kind": "bot",
            "description": "Bot @chief, an administrator of that installation."
        },
        {
            "agentId": "b123456789012345678901234",
            "name": "Render the title frames",
            "kind": "task",
            "description": "Task working in C:\\Users\\steve\\happy\\Tasks\\render_the_title_frames."
        }
    ]
}
```

It holds the answering installation's active bots, then its active tasks, most recently changed
first, at most 200 entries in all. `kind` is `bot` or `task`; later installations may add kinds.

### File transfers

Files and folders move in ordinary requests, each answer within one frame; there is no stream
and no second connection. The node that writes the files asks, so one set of procedures serves
both directions: a node that wants to send asks the other to fetch. Every procedure answers
either its result with `"ok": true`, or a refusal:

```json
{
    "ok": false,
    "code": "denied",
    "message": "/Users/steve/.ssh/id_ed25519 is inside /Users/steve/.ssh, which holds SSH keys and is never transferred."
}
```

`code` is `denied`, `not_found`, `unsupported_type`, `changed`, `listing_expired`,
`too_many_files`, `invalid_path`, `cancelled`, `unknown_transfer`, or `io_error`; later
installations may add codes, and an unknown one is treated as `io_error`. `message` is a sentence
of at most 1,024 characters. Every request names its `transferId`, a cuid2 chosen by the node that
started the transfer, under which both nodes keep their record of it.

A path that names a place on a node is absolute there, or begins with `~/` for that node's home
directory. Paths inside a transferred item are POSIX relative paths with `/` between names,
relative to the parent of the item, so each begins with the name of the file or folder itself.

`transfer.manifest` lists a source:

```json
{
    "transferId": "tz4a98xxat96iws9zmbrgj3a",
    "path": "~/happy/Tasks/render_the_title_frames/frames",
    "destination": null,
    "ifExists": "fail"
}
```

```json
{
    "ok": true,
    "listingId": "l123456789012345678901234",
    "kind": "directory",
    "name": "frames",
    "total": 4,
    "totalBytes": 6291456,
    "offset": 0,
    "entries": [
        { "kind": "directory", "path": "frames" },
        {
            "kind": "file",
            "path": "frames/0001.png",
            "size": 2097152,
            "mtimeMs": 1755400000000,
            "mode": 420
        },
        {
            "kind": "file",
            "path": "frames/0002.png",
            "size": 2097152,
            "mtimeMs": 1755400001000,
            "mode": 420
        },
        {
            "kind": "file",
            "path": "frames/0003.png",
            "size": 2097152,
            "mtimeMs": 1755400002000,
            "mode": 420
        }
    ],
    "skipped": { "links": 0, "denied": 0 }
}
```

A listing is in a fixed order: each folder before what is in it, names in code-point order.
Every folder is listed, so an empty one arrives too. `mtimeMs` is whole milliseconds. `mode` holds
the permission bits of a POSIX source and is absent from a Windows one. Symbolic links and special
files are never followed or listed, and a denied location inside the folder is left out with
everything below it; `skipped` counts both. A source of more than 50,000 entries is refused with
`too_many_files`. One answer carries at most 250 entries and about 96 KiB of them; the asking node
requests the rest with the `listingId` and the `offset` of the next entry until it holds `total`.
The answering node keeps a listing for five minutes, and only its eight newest; after that a page
request answers `listing_expired` and the asking node lists again from the start. `destination` and `ifExists` say
where the asking node means to write, for the answering node's own record of the transfer.

`transfer.read` returns one byte range of one listed file:

```json
{
    "transferId": "tz4a98xxat96iws9zmbrgj3a",
    "path": "~/happy/Tasks/render_the_title_frames/frames",
    "file": "frames/0001.png",
    "offset": 0,
    "length": 92160,
    "size": 2097152,
    "mtimeMs": 1755400000000
}
```

```json
{ "ok": true, "data": "iVBORw0KGgo..." }
```

`length` is 1–92,160 bytes, 90 KiB, so the base64 `data` and its envelope fit one 128 KiB frame.
`size` and `mtimeMs` are the ones the listing gave. A file that no longer has them answers
`changed`, which fails that file and never the transfer. When one answer is the whole file it
also carries `sha256`. The asking node keeps at most four reads unanswered with one peer across
all of its transfers, so transfers never crowd messages or other procedures off the session, and
it holds at most that many ranges in memory. It writes ranges in order into a partial file beside
the destination, named `<name>.<transferId>.part`.

`transfer.hash` returns the SHA-256 of a listed file, or of its first `length` bytes:

```json
{
    "transferId": "tz4a98xxat96iws9zmbrgj3a",
    "path": "~/happy/Tasks/render_the_title_frames/frames",
    "file": "frames/0001.png",
    "size": 2097152,
    "mtimeMs": 1755400000000,
    "waitMs": 25000
}
```

```json
{
    "ok": true,
    "state": "ready",
    "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
}
```

The answering node reads the file as a stream and keeps hashing after `waitMs`, 0–60,000, has
passed; it then answers `{ "ok": true, "state": "pending" }`, and asking again waits for the same
computation. The asking node hashes what it wrote as it writes, compares, and only on equality
renames the partial file to its name; on a mismatch the file fails and the partial file is
removed. When it finds a partial file of the same transfer, it asks for the hash of the first
`length` bytes, where `length` is the largest whole number of 90 KiB ranges the partial file
holds, compares that with its own, and continues from there when they agree or from the start
when they do not. A transfer interrupted by a closed session or a restart of either daemon
therefore resumes from bytes the source confirmed.

`transfer.offer` asks the answering node to fetch `path` from the asking node, which is how a
node sends:

```json
{
    "transferId": "tz4a98xxat96iws9zmbrgj3a",
    "path": "/Users/steve/game",
    "destination": "D:\\incoming",
    "ifExists": "overwrite"
}
```

`destination` is a folder on the answering node, or absent or `null` for its inbox for the asking
node; the item keeps its name inside it. `ifExists` is `fail` by default, `overwrite`, or `rename`.
The answer is `{ "ok": true, "transfer": { ... } }` with the answering node's record of the
transfer, in the shape of `GET /v0/mesh/transfers` in `API.md`. An offer for a transfer ID the
answering node already has from that node creates nothing and answers with its record.

`transfer.status` takes `{ "transferId", "seenUpdatedAt", "waitMs" }` and answers with the same
record. With `waitMs`, 0–60,000, the answer waits until the record differs from the one whose
`updatedAt` the asking node last saw, or the transfer has ended; progress changes the record at
most once a second. This is how the node a transfer comes from follows it. `transfer.files` takes
`{ "transferId", "offset" }` and answers `{ "ok": true, "files": [...], "nextOffset": ... }`, one
page of at most 200 files as `GET /v0/mesh/transfers/:transferId/files` returns them.
`transfer.cancel` takes `{ "transferId" }`, stops the transfer on the answering node, and answers
with its record; either node of a transfer may ask. A node that cancelled a transfer refuses the
other node's later requests for it with `cancelled`. All three refuse with `unknown_transfer`
for a transfer the answering node does not have with the asking node.

The receiving node makes names legal for its own platform. Everywhere it refuses a path that is
absolute, has an empty, `.` or `..` name, holds a NUL, or names a bare drive letter. On Windows it
also refuses a name beginning with a drive letter, replaces each of `< > : " | ? * \` and every
control character with `_`, prefixes `_` to the reserved device names `CON`, `PRN`, `AUX`, `NUL`,
`COM1`–`COM9`, and `LPT1`–`LPT9` with or without an extension, and replaces a trailing space or
period with `_`. Where two entries would then take one place, including on a volume that folds
letter case, the first keeps it and each later one fails with the reason; folders that differ only
by case are not merged. It creates folders one level at a time and refuses to write through a
symbolic link, so nothing is written outside the destination.

Each node applies its own policy to both what it serves and where it writes, as "What a node
shares" in `API.md` describes: only below its transfer roots, never inside its private state,
settings, or credential stores, judged on the path with every link resolved. The pair token proves
which installation asks; it does not widen that policy.

### Bible

`bible.changed` tells a peer that this node just pushed to the Bible, so the peer fetches now
instead of at its next minute's fetch. `params` is `{ "remote": "<the repository URL>" }`, at
most 2,048 characters; the result is `{ "accepted": true }` when the peer's own Bible is the
same repository, by exact URL, and it starts a sync, and `{ "accepted": false }` otherwise. It
is a hint, never a delivery: it carries no files or commits, a node sends it with a five-second
deadline to every peer whose session is ready and advertised `mesh`, and nothing is retried. A
peer that misses it fetches on its own schedule. "Bible" in `API.md` describes the rest.

### ComfyUI

A node whose machine runs ComfyUI lends it to the agents of its peers. An agent asks for an image
or runs a workflow; the node next to ComfyUI fetches the input files, queues the workflow, follows
it, and stages what it saved; the asking node fetches those files back with the file transfers
above. Five procedures carry it. A node without this feature answers them with `unknown_method`.

A node looks for ComfyUI on its own machine only once it has a peer, or its owner set
`[comfyui] url` or `enabled = true` in its `happy.toml`. It asks `GET /system_stats` at the
configured `url`, or else at `http://127.0.0.1:8188` and then `http://127.0.0.1:8000`, once a
minute until one answers and every 30 seconds while it does. It never starts or installs ComfyUI.
`enabled = false` turns the feature off on that node: it neither looks nor offers the tools,
`comfyui.describe` answers that nothing is available, and `comfyui.start` refuses new runs. While ComfyUI answers, the node's record carries
`services.comfyui`:

```json
{
    "comfyui": {
        "version": "0.46.0",
        "devices": [
            {
                "name": "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync",
                "type": "cuda",
                "vramBytes": 25756696576
            }
        ],
        "models": [
            {
                "kind": "checkpoints",
                "names": ["sd_xl_base_1.0.safetensors", "flux1-schnell-fp8.safetensors"],
                "total": 2,
                "truncated": false
            }
        ]
    }
}
```

`version`, `devices`, and their `name` and `type` are ComfyUI's own; `vramBytes` is `null` when it
does not say. `devices` has at most 8 entries. `models` lists the model folders `checkpoints`,
`diffusion_models`, `loras`, `vae`, `text_encoders`, `controlnet`, `upscale_models`, and
`background_removal` that hold at least one file, at most 16 kinds. `names` are file names exactly
as ComfyUI lists them, sorted, to be passed back unchanged; at most 100 per kind, and fewer when
the whole description would exceed 32 KiB of JSON, the longest list being shortened first.
`total` counts every file of that kind and `truncated` says whether `names` lost any. Free memory
and the queue change too often for a record and are read with `comfyui.describe`. When ComfyUI
refuses connections, or misses two looks in a row, the node announces a record without
`comfyui`. A receiver that cannot read `services.comfyui` drops that property alone and keeps the
rest of the record.

`comfyui.describe` takes `{}` or `{ "kind": "embeddings" }` and answers what the node's ComfyUI
has right now:

```json
{
    "available": true,
    "comfyui": {
        "version": "0.46.0",
        "devices": [
            {
                "name": "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync",
                "type": "cuda",
                "vramBytes": 25756696576,
                "vramFreeBytes": 23001563136
            }
        ],
        "queue": { "running": 1, "pending": 0 },
        "models": []
    }
}
```

or `{ "available": false, "message": "..." }`. `queue` counts the prompts ComfyUI runs and holds,
from every client. `models` is shaped as in the record, with at most 200 names per kind within
80 KiB; `kind` asks for that one folder by ComfyUI's name instead of the usual ones.

`comfyui.start` asks the node to run one workflow on its ComfyUI:

```json
{
    "jobId": "jz4a98xxat96iws9zmbrgj3a",
    "workflow": {
        "1": { "class_type": "LoadImage", "inputs": { "image": "" } },
        "2": {
            "class_type": "SaveImage",
            "inputs": { "images": ["1", 0], "filename_prefix": "happy/knight" }
        }
    },
    "inputFiles": [{ "nodeId": "1", "input": "image", "path": "/Users/steve/game/art/knight.png" }]
}
```

`jobId` is a cuid2 the asking node chose; it names the job on both nodes for good, and asking
again with the same one starts nothing new. `workflow` is in ComfyUI's API format, 1–500 nodes,
and the request must fit one frame. `inputFiles`, at most 16, are absolute paths on the asking
node: the answering node fetches each one from it with `transfer.*`, under the asking node's own
policy, uploads it into ComfyUI's input folder under `happy/` with a name made from its SHA-256
and its own name, and sets that input of that node to the name ComfyUI stored it under. The
result is `{ "accepted": true }` or
`{ "accepted": false, "code": "unavailable", "message": "..." }` when the node has no ComfyUI
answering or the feature is off; later installations may add codes. An accepted run is recorded
durably and continues across restarts of the answering daemon. Its prompt ID is chosen and stored
before ComfyUI is asked, so a restart never queues the same workflow twice.

`comfyui.status` takes `{ "jobId", "seenRevision"?, "waitMs"? }` and `comfyui.cancel` takes
`{ "jobId" }`; both answer alike:

```json
{
    "known": true,
    "state": "completed",
    "revision": 1795924731002,
    "progress": null,
    "staging": "C:\\Users\\steve\\Happy\\Inbox\\mac\\ComfyUI\\jz4a98xxat96iws9zmbrgj3a",
    "files": [
        {
            "file": "1.png",
            "nodeId": "2",
            "source": "happy/knight_00001_.png",
            "size": 439,
            "sha256": "ab6b31213aca82ee7b2d2d89d72fb29178804090c24f44012d1c268df4094b7f"
        }
    ],
    "filesNotStaged": 0,
    "errorCode": null,
    "error": null
}
```

or `{ "known": false }` when the answering node has no run with that ID from the asking node.
`state` is `preparing` (fetching and uploading inputs), `queued`, `running`, `collecting`
(downloading what ComfyUI saved), `completed`, `failed`, or `cancelled`. `revision` changes
whenever anything else does; with `waitMs`, 0–60,000, the answer waits until it differs from
`seenRevision` or the run has ended. `progress` is a sentence, such as the node that runs and its
step count, or `null`. `files` are the files of type `output` the workflow's nodes saved, at most
64, downloaded from ComfyUI into `staging`, a folder the asking node fetches with
`transfer.fetch`; `filesNotStaged` counts the rest, which stay in ComfyUI's output folder like the
originals. `errorCode` is `rejected` (ComfyUI refused the workflow; `error` names each node, input,
and value it refused and the values it has there), `execution_error`, `out_of_memory`,
`interrupted` (stopped in ComfyUI itself), `no_output` (nothing was saved), `lost` (ComfyUI no
longer knows the prompt), `unreachable`, `input`, `cancelled`, or `failed`; later installations may
add codes, and `error` is always a sentence for the asking agent. `comfyui.cancel` takes the
prompt out of ComfyUI's queue or interrupts only that prompt, removes what was staged, and answers
with the run as it stands; a run that had already ended is returned unchanged.

`comfyui.release` takes `{ "jobId" }` once the asking node has its files and answers
`{ "released": true }` after deleting the staged copies, or `{ "released": false }` for a run that
is unknown or has not ended. Staged files nobody released are deleted when the daemon starts a day or more after the run
ended, and with the run's record once it is older than the node's 100 most recent finished runs.

The answering node talks to ComfyUI over plain HTTP without an `Origin` or `Sec-Fetch-Site`
header, which a loopback ComfyUI refuses when they differ from its own address. Any configured
peer may start runs; the workflow executes with whatever nodes that ComfyUI has installed.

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

While any node of the mesh, this one or a peer, announces ComfyUI, every agent is offered
`comfyui_imagegen`, `comfyui_workflow`, `comfyui_status`, and `comfyui_job`. They run on this
node's ComfyUI when it has one and otherwise on the peer that announced one, or on the node the
agent names, and write the saved files on the agent's own machine. Without a folder they land
beside generated images, in the public home's `Generated` folder. A job is durable on both
nodes; the tools wait a bounded time and otherwise answer that the job is still running, and
`comfyui_job` waits for it again or cancels it.
