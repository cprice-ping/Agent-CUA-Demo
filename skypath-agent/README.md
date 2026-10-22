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

# PingOne exchange client for hop 2: agent_token → MCP token (3rd-party
# exchange; the client's Trusted Issuers validate the Google actor). NOT the
# BFF's hop-1 client.
export MCP_EXCHANGE_CLIENT_ID=<e0f8015e-…>
export MCP_EXCHANGE_CLIENT_SECRET=<matching secret>
export AGENT_SERVICE_ACCOUNT=<SA>@cprice---agentic-demos.iam.gserviceaccount.com

python deploy.py --create                # first deploy; prints AGENT_RESOURCE
python deploy.py --update <engine-id>    # env/requirements updates in place
```

Then set `AGENT_RESOURCE` (the printed `projects/…/reasoningEngines/<id>`)
in the k8s secret `skypath-env` and roll the app.

## Identity flow

Both hops run at PingOne (`https://auth.ping-demos.com/as/token`) with
separate exchange clients, so each token carries its own audience:

1. SkyPath BFF (`/api/agent/sessions`): person access token → RFC 8693 →
   `agent_token` (aud=skypath-agent, scope skypath:agent) → stored in Vertex
   session state as `pingone_authorization`.
2. Agent (`inject_mcp_auth`, each turn): `agent_token` (subject) + Google
   OIDC ID token (actor, `actor_token_type=jwt`) → RFC 8693 → fresh
   `mcp_token` (aud=skypath-mcp-server) → McpToolset Authorization header.
   Fail-closed. The exchange client's Trusted Issuers define which Google
   actors are valid and how they map into the act claim.
3. Flights MCP validates issuer/audience/act and calls the PingOne
   Authorize PDP for booking decisions; HITL challenges flow back through
   the agent as unchanged JSON.
