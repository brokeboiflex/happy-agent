# ComfyUI learnings

## The agent never cares which machine has the GPU

The owner makes games on a Mac and generates images with ComfyUI on a Windows PC with a strong
NVIDIA card, both running this daemon and linked. An agent on the Mac asks for an image and the
PNG lands in the Mac project. The module is both ends: next to the agent it routes the job and
brings the files home; next to ComfyUI it fetches the inputs, queues the workflow, follows it,
and stages what was saved. A job runs on this node's ComfyUI when it has one, otherwise on the
one peer that announced one; with several, the agent names one, because which machine works is
the agent's decision. Files move only through the mesh's file transfers, so they obey each
node's own transfer policy.

## The daemon finds ComfyUI and never runs it

ComfyUI is the person's own program. The daemon never starts, installs, or updates it, and it
does not look for one until there is a reason: a peer, a configured `url`, or `enabled = true`.
It asks `/system_stats` at the configured address, or else at 127.0.0.1:8188 and :8000, the
ports of ComfyUI and its desktop app, once a minute while none answers and every 30 seconds while
one does. A port where something else answers rests for ten minutes. Only what stays the same
between looks goes into the mesh record, because a changed record is announced to every peer;
free memory and the queue are asked for when an agent wants them.

## A loopback ComfyUI refuses requests that look like they come from a web page

ComfyUI answers 403 when a request to a loopback host carries an `Origin` that is not its own, or
`Sec-Fetch-Site: cross-site`. The client sends neither, on Node and on Bun alike; the gym's fake
server checks that no request carried them.

## Contract facts come from a real ComfyUI, not from memory

Every response the module parses was recorded from a real ComfyUI 0.46.0 started headless on
loopback with no model installed (`tests/comfyui/fixtures/README.md`). The templated graphs were
submitted to it for every model family, with a LoRA and as image-to-image: it refused each only
for the missing model files, which is how the graphs' node classes and inputs are known to be
right. Out of memory could not be produced without a GPU, so that one fixture is marked as
synthetic. The gym's fake ComfyUI answers with the same recordings.

## Defaults follow the checkpoint's family

There is no default model name. The checkpoint is the agent's choice from what the node lists,
or the only one installed. Size, steps, cfg, sampler, and scheduler follow the family its file
name suggests (Flux, Flux schnell, SD3, SDXL, few-step SDXL, SD 1.5), and the result reports the
family assumed and every value sent, the seed included, so an image can be made again.

## A restart never queues a workflow twice

ComfyUI runs a prompt again when it is queued again. The prompt ID is chosen and stored before
ComfyUI is asked, and after a restart the run looks the ID up in history and the queue before it
submits anything. A prompt that was taken and is now known nowhere is reported lost.
