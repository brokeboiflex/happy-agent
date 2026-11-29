# ComfyUI tools

`comfyuiTools.ts` defines the four common tools every agent receives while some node of the mesh,
this one or a peer, announces ComfyUI.

```text
comfyui_imagegen / comfyui_workflow -> start once per tool call -> wait up to wait_seconds -> report
comfyui_status -> ask every node with ComfyUI now        comfyui_job -> wait, or cancel -> report
```

- `comfyui_imagegen` takes `prompt` and optionally `negative_prompt`, `checkpoint`, `image`
  (image-to-image), `denoise`, `width`, `height`, `count`, `steps`, `cfg`, `seed`, `sampler`,
  `scheduler`, `guidance`, `loras`, `node_id`, `output_dir`, `file_name`, and `wait_seconds`.
- `comfyui_workflow` takes an API-format `workflow`, `input_files` (`node_id`, `input`, `path`),
  `node_id`, `output_dir`, `file_name`, and `wait_seconds`.
- `comfyui_status` takes `node_id` and `kind` and changes nothing.
- `comfyui_job` takes `job_id`, `wait_seconds`, and `cancel`.

The job ID is minted once in the call's own store, so a call that runs again after a restart
waits for the same job. The two that run work execute on another machine and write outside the
workspace, so they require Auto or Full access and are reviewed in Auto with the target node, the
files read, and the output folder disclosed. Every job result gives the files on this machine with
size and SHA-256, the parameters actually sent, and one sentence; a finished job's pictures are
shown in the chat and the first is returned to the model.
