# ComfyUI fixtures

Answers recorded from a real ComfyUI 0.46.0 (commit `026ed50`), started on macOS with
`python main.py --listen 127.0.0.1 --port <port> --disable-auto-launch --cpu` and no model
installed. Each JSON file is `{ "status": <HTTP status>, "body": <the JSON body> }` unless noted.

| File                                     | Request                                                                          |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| `system_stats.json`                      | `GET /system_stats`                                                              |
| `models.json`, `models-checkpoints.json` | `GET /models`, `GET /models/checkpoints`                                         |
| `queue-*.json`                           | `GET /queue` when idle, with one prompt running, and with two more waiting       |
| `submit-accepted.json`                   | `POST /prompt` with `EmptyImage` → `SaveImage`                                   |
| `rejection-*.json`                       | `POST /prompt` with a workflow ComfyUI refuses, one kind of refusal each         |
| `rejection-templated-sdxl-lora.json`     | `POST /prompt` with the module's own SDXL graph and one LoRA, no model installed |
| `history-success.json`                   | `GET /history/{id}` after that prompt saved two 96×64 PNGs                       |
| `history-cached.json`                    | the same workflow queued again: every node cached, the same files reported       |
| `history-scaled-upload.json`             | `LoadImage` of an uploaded file → `ImageScale` → `SaveImage`                     |
| `history-execution-error.json`           | `SaveImage` with a `filename_prefix` that leaves the output folder               |
| `history-interrupted.json`               | a slow chain of `ImageScale` nodes stopped by `POST /interrupt`                  |
| `history-unknown.json`                   | `GET /history/{id}` for an ID ComfyUI never had                                  |
| `upload*.json`                           | `POST /upload/image`: a new name, a name already taken, and a subfolder          |
| `ws-frames.json`                         | the text frames of `/ws` during `history-success` (an array, no envelope)        |
| `object_info.json`                       | `GET /object_info`, reduced to the node classes the module's graphs use          |
| `output-96x64.png`                       | `GET /view` of the first file of `history-success`                               |

`synthetic-history-out-of-memory.json` is not a recording: no GPU was available. It is
`history-execution-error.json` with the error rewritten to the exception type and the sentence
ComfyUI's `execution.py` appends when `comfy.model_management.is_oom` recognises the failure.
