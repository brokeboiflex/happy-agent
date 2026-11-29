# ComfyUI tests

```text
recorded answers of a real ComfyUI -> ComfyuiClient     -> parsing, headers, upload, download
recorded refusals and histories    -> comfyuiErrors      -> the sentences an agent is told
recorded /object_info              -> comfyuiGraphs      -> every family's graph is one it accepts
recorded system_stats, big lists   -> comfyuiService     -> the record and its byte budget
recorded histories and /ws frames  -> comfyuiWorkflow    -> saved files, names, progress
```

Every answer in `fixtures/` was recorded from a real ComfyUI; its README says how and which one
is synthetic. Two real daemons, the tools, the transfers, and a fake ComfyUI built from the same
recordings are covered by `mesh_comfyui_runs_on_the_node_that_has_it.test.ts` in the gym.
