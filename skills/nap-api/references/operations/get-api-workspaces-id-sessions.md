# GET /api/workspaces/{id}/sessions

**Resource:** [workspaces](../resources/workspaces.md)
**List sessions for a workspace**
**Operation ID:** `get--api-workspaces-{id}-sessions`

## Parameters

| Name | In | Type | Required | Description |
|------|------|------|----------|-------------|
| `id` | path | string | Yes |  |
| `limit` | query | integer | No |  |
| `offset` | query | integer,null | No |  |
| `starred` | query | enum: true, false | No |  |
| `exclude_sources` | query | string | No |  |
| `source` | query | string | No | Comma-separated sources to keep, e.g. 'schedule,webhook'. |
| `schedule_id` | query | string (uuid) | No | Keep only sessions started by this schedule. |
| `status` | query | string | No |  |
| `active_after` | query | string (date-time) | No |  |

## Responses

| Status | Description |
|--------|-------------|
| 200 | Paginated session list |
| 404 | Workspace not found |

**Success Response Schema** (inline):

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `items` | object[] | Yes |  |
| `total` | integer | Yes |  |

**`items` fields:**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | Yes |  |
| `workspace_id` | string | Yes |  |
| `name` | string | Yes |  |
| `status` | string | Yes |  |
| `chat_status` | string | Yes |  |
| `source` | string | Yes |  |
| `schedule_id` | string,null | Yes | The schedule that started this session. Kept after the schedule is deleted. Null when `source` is not `schedule`, and for sessions created before this field was recorded. |
| `created_at` | string | Yes |  |
| `last_active_at` | string | Yes |  |
| `message_count` | integer | Yes |  |
| `preview` | string | Yes |  |
| `last_turn_stats` | object,null | Yes |  |
| `starred_at` | string,null | Yes |  |
| `caller_agent` | object,null | Yes |  |
| `pending_agent_calls` | integer | Yes | Calls this session's agent made to other agents (call_agent) whose results have not come back yet. The session is done only when chat_status is not "agent" AND this is 0. |

## Security

- **bearerAuth**
