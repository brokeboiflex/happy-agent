# ComfyUI

`ComfyuiModule` lends the person's own ComfyUI to every agent of the mesh. An agent asks for an
image or runs a workflow; it runs on whichever node has ComfyUI, and the saved files land on the
agent's own machine. The wire contract is "ComfyUI" in
[`API_P2P.md`](../../../happy-agent/API_P2P.md); the record a client sees is described with the
mesh nodes in [`API.md`](../../../happy-agent/API.md).

```text
   node of the agent (job)                                 node next to ComfyUI (run)
   +--------------------------+  comfyui.start          +-----------------------------+
   | durable run: follow      | ----------------------> | durable run: execute        |
   |  route: here, the one    |  comfyui.status (poll)  |  transfer.fetch the inputs  |
   |  peer, or the one named  | ----------------------> |  POST /upload/image         |
   |                          |                         |  POST /prompt (stored ID)   |
   |  transfer.fetch staging  | <---------------------- |  GET /history, GET /queue   |
   |  publish into output dir |  comfyui.release        |  GET /view -> staging folder|
   +--------------------------+ ----------------------> +-----------------------------+
            ^                                                  ^   look every 30 s / 60 s
            | comfyui_imagegen, comfyui_workflow,              |   GET /system_stats, /models
            | comfyui_status, comfyui_job (agents)             +-- mesh.setService("comfyui")
```

It takes Config (the `[comfyui]` settings, the inbox, the generated-files folder), Mesh
(procedures, the registry, `setService`), Mesh Transfers (files between nodes), Chat Media (the
pictures a finished job shows), and Durable Functions (the watcher, every job, every run).

## Finding ComfyUI

The module looks only once there is a reason: a peer, `[comfyui] url`, or `enabled = true`. One
durable watcher asks `GET /system_stats` at the configured address, or else at
`http://127.0.0.1:8188` and `http://127.0.0.1:8000`, then lists the usual model folders. It looks
once a minute while none answers and every 30 seconds while one does; an address where something
else answers rests ten minutes. What it found goes into this node's record as `services.comfyui`
(version, devices, model files by kind, capped at 32 KiB) and is withdrawn after a refused
connection or two missed looks. `enabled = false` turns all of it off. Nothing here starts,
installs, or changes ComfyUI.

## A job and its run

A job is what an agent started, kept on its own node; a run is the same workflow on the node next
to ComfyUI, keyed by the asking node and the job ID. A job on this node's own ComfyUI is a run
of this node with an empty node ID, so both paths share one implementation. The run fetches input
files from the asking node, uploads them under `happy/`, writes the names ComfyUI gave them into
the workflow, and stores the prompt ID it chose before it queues anything. It then reads history
and the queue until the prompt ends; the WebSocket only adds step counts. Saved files are
downloaded into a staging folder, the asking node's inbox there, which the job fetches with one
transfer, publishes under the requested name without ever replacing a file, and then releases.

Failures end the job with a code and one sentence: `rejected` names each node, input, and the
values ComfyUI has there; `execution_error`, `out_of_memory`, `interrupted`, `no_output`, `lost`,
`unreachable`, `input`, `transfer`, `output`, and `failed` say what happened and what would help.
A node that is offline is described by Mesh, which mentions `wake_node` when it can be woken.
