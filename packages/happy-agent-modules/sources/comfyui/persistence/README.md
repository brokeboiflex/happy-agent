# ComfyUI persistence

Two tables of the `comfyui` module alone, so a build without it opens the same data.

```text
happy_agent_comfyui_jobs    one row per job an agent of this node started
  job_id (key) | record (JSON of ComfyuiJob) | finished_at

happy_agent_comfyui_runs    one row per workflow this node's ComfyUI runs
  node_id + job_id (key) | record (JSON of ComfyuiRun) | finished_at
```

A record is written on every change, one write after another per record. A row this build cannot
read is skipped. `node_id` is empty for a run of this node's own agents. The 100 most recently
finished jobs and runs are kept; older runs go with their staged files.
