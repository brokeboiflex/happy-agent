# Mesh implementation helpers

Small pieces `MeshModule` composes. None of them holds state.

```text
os.networkInterfaces() -> meshInterfaces -> wake interfaces, Tailscale addresses
Get-NetAdapter -Physical (Windows) -> meshPhysicalAdapters -> physical MAC addresses
name, version, GPUs, interfaces -> meshNodeRecord -> this node's record
local interfaces + target interfaces -> meshWakePlan -> meshWakeTransmit -> packets sent
```

- `meshInterfaces.ts` keeps IPv4, non-internal interfaces with a real MAC address outside
  `100.64.0.0/10`, and holds the subnet arithmetic: the broadcast address and whether an address
  is on a sender's segment. On Windows the caller also passes the physical adapters' MAC
  addresses, because virtual adapters there carry real-looking ones.
- `meshPhysicalAdapters.ts` reads and parses that list. It starts PowerShell only through
  `hiddenChildProcess.ts`.
- `meshNodeRecord.ts` builds the record from what the module probed and what the operating
  system reports at that moment.
- `meshMagicPacket.ts` builds the 102-byte packet, plans which local interface sends for which
  target, and sends. `meshMagicPacketSend` takes its destinations as an argument, which is how
  tests deliver a packet to a listener on loopback instead of a network.

Pairing is composed from the same kind of piece:

```text
secret, node, name, hosts, port, expiry -> meshPairingCode -> "HPAIR1..." and back
bind host + node record -> meshPairingCandidates -> hosts an invitation offers, in order
code hosts + local record -> meshPairingDialOrder -> the order a joiner dials them
keys, nonces, secret, node IDs -> meshPairingCrypto -> transcript hash, MACs, pair token
refused requests -> meshPairingAttempts -> whether the next one is examined
```

- `meshPairingCode.ts` packs an invitation into a binary body, a 4-byte checksum, and
  Crockford base32 behind a version character, and reads it back ignoring case and
  punctuation. A code from a later version is refused by name, never guessed at.
- `meshPairingCrypto.ts` is the key agreement: X25519, HKDF-SHA256, and HMAC from `node:crypto`,
  the construction the mobile connector uses, under mesh labels. Its fixed vector is the one in
  `API_P2P.md`.
- `meshPairingCandidates.ts` chooses the addresses: Tailscale first and then the LAN for a
  listener on every interface, the one bound host otherwise. A joiner dials the addresses it
  has a route to first and drops none.
- `meshPairingAttempts.ts` is the sliding window over refused requests.
- `meshDefaultNodeId.ts` names an installation that pairs before anyone gave it a node ID.
- `meshPairingRequest.ts` is one bounded `POST` to a peer listener: no redirects, a deadline,
  and at most 4 KiB of answer.
