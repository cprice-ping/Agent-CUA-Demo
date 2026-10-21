# SkyPath Agent (Vertex AI Agent Engine)

ADK agent embedded in the SkyPath demo. Searches and books flights through
the Flights MCP server on behalf of the signed-in person.

## Deploy

**Use a Python 3.12 or 3.13 venv — NOT 3.14.** Agent Engine builds a runtime
image matching your local Python minor version; py314 images fail to boot
with only a generic "failed to start" error.

```bash
python3.12 -m venv ~/.venvs/skypath-agent && source ~/.venvs/skypath-agent/bin/activate
pip install -r requirements.txt
gcloud auth application-default login

export EXCHANGE_CLIENT_ID=<booking client id (or dedicated exchange client)>
export EXCHANGE_CLIENT_SECRET=<matching secret>

python deploy.py --create                # first deploy; prints AGENT_RESOURCE
python deploy.py --update <engine-id>    # env/requirements updates in place
```

Then set `AGENT_RESOURCE` (the printed `projects/…/reasoningEngines/<id>`)
in the k8s secret `skypath-env` and roll the app.

## Identity flow

1. SkyPath BFF (`/api/agent/sessions`): person access token → RFC 8693 →
   `agent_token` (aud=skypath-flights-mcp) → stored in Vertex session state
   as `pingone_authorization`.
2. Agent (`inject_mcp_auth`, each turn): `agent_token` → RFC 8693 → fresh
   `mcp_token` → McpToolset Authorization header. Fail-closed.
3. Flights MCP validates issuer/audience/act and calls the PingOne
   Authorize PDP for booking decisions; HITL challenges flow back through
   the agent as unchanged JSON.
