# Changelog

## Unreleased

- Fixed Stop leaving the messages a person queued behind a turn waiting until their next send.
  From protocol 38 a person's stop ends the run as stopped and the next run takes up the queue at
  once; other stops (archive, another agent, hooks) still leave it waiting, and the agent's new
  `queueHeld` says so. Added `POST /v0/agents/:agentId/messages/:messageId/steer` and the client's
  `steerQueuedMessage()` to move a queued message to steering or take up a held queue.
- Added protocol 37 `PATCH /v0/agents/:agentId` and the client's `renameAgent()`, so a person can
  rename a session. A chosen title is final: automatic naming never writes over it.
- Added protocol 34 owner-only HTTP routes to add and remove standalone server connections by
  URL, so desktop can connect to a cloud team without asking an admin bot.
- Added required local-plugin author/category metadata and an authenticated, generation-bound PNG
  icon capability for local and remote `rig-connect` catalog clients. This is a hard protocol 5
  cut: older Happy clients are incompatible, legacy manifests without `author`, `category`, or a
  valid bounded square PNG no longer load, and Happy must bump `@slopus/rig-connect` in lockstep
  before consuming the new catalog contract.
- Added protocol version 6 installation discovery for Happy onboarding, including stable Happy Agent data
  epochs, offline CLI inspection, explicit schema compatibility, and bounded browser-safe
  rig-connect discovery.
- Added strict local Happy Cloud enrollment records, independent default-denied capability consent,
  bounded opaque encrypted-payload storage, and live rig-connect reconciliation.
- Added parsed OSC 8 hyperlink metadata to Ghostty snapshot cells and preserved it through remote
  semantic-grid keyframes, patches, reconnect recovery, resize snapshots, and scrollback.

## 0.0.57 — 2026-07-25

- Added durable, first-class session archiving to the daemon, including archive and unarchive
  routes, filtered listings, restart persistence, user-message auto-unarchive, and global
  reconciliation events.
