# ComfyUI internals

Pure functions over ComfyUI's API format and its answers, and the progress socket.

```text
checkpoint name -> comfyuiFamily -> defaults -> comfyuiImageGraph -> workflow + parameters
history entry -> comfyuiOutputFiles -> saved files       -> describeComfyuiRun -> failure
POST /prompt 400 -> describeComfyuiRejection -> one sentence naming node, input, valid values
/system_stats + model lists -> comfyuiServiceRecord -> services.comfyui, within its byte budget
/ws frames -> readComfyuiProgress -> node and step count (ComfyuiProgressFeed)
tool paths and finished files -> comfyuiFiles -> absolute paths, checks, publish without replacing
```

- `comfyuiGraphs.ts` builds the text-to-image and image-to-image graphs from
  `CheckpointLoaderSimple`, `LoraLoader`, `CLIPTextEncode`, `FluxGuidance`, `EmptyLatentImage` or
  `EmptySD3LatentImage`, `LoadImage`, `ImageScale`, `VAEEncode`, `RepeatLatentBatch`, `KSampler`,
  `VAEDecode`, and `SaveImage`. The family a file name suggests only chooses defaults.
- `comfyuiWorkflow.ts` holds the workflow schema, upload names, setting an input, reading saved
  files from history, and the names delivered files get.
- `comfyuiErrors.ts` turns refusals and failed runs into sentences an agent can act on.
- `comfyuiService.ts` builds the record and caps its lists.
- `comfyuiProgress.ts` reads progress frames; nothing depends on the socket staying open.
- `comfyuiFiles.ts` resolves paths, checks inputs, and publishes outputs.
