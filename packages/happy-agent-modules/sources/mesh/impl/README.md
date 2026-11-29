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
