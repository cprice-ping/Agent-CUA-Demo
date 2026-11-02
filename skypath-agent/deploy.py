"""Deploy or update the SkyPath agent on Vertex AI Agent Engine.

Follows the NotFlux deploy pattern (../NotFlux-MCP/notflux-agent/deploy.py):
ADK directly — not Agent Studio — so the before_agent_callback can inject
per-session MCP auth headers from Vertex session state.

RUNTIME PYTHON VERSION — IMPORTANT:
    Deploy from a Python 3.12 (or 3.13) venv. Agent Engine builds a runtime
    image matching your local Python minor version; the 3.14 image fails to
    boot ("failed to start and cannot serve traffic", no serving logs).

Prerequisites:
    python3.12 -m venv ~/.venvs/skypath-agent && source ~/.venvs/skypath-agent/bin/activate
    pip install -r requirements.txt
    gcloud auth application-default login

Usage:
    python deploy.py --create                 # first deployment
    python deploy.py --update <engine-id>     # update env/requirements in place
"""

import argparse
import os
import base64

import vertexai
from vertexai.agent_engines import AgentEngine, AdkApp

PROJECT_ID = 'cprice---agentic-demos'
LOCATION = 'us-west1'
DISPLAY_NAME = 'skypath-agent'
STAGING_BUCKET = os.environ.get('STAGING_BUCKET', 'gs://3682147732-agent-engines-staging')
AGENT_SERVICE_ACCOUNT = os.environ.get(
    'AGENT_SERVICE_ACCOUNT',
    # Per-agent user-managed SA (NotFlux pattern): gives the metadata-server
    # OIDC identity a stable, policy-addressable subject. Prereq:
    #   gcloud iam service-accounts add-iam-policy-binding \
    #     <SA> --role roles/iam.serviceAccountUser \
    #     --member serviceAccount:service-<PROJECT_NUMBER>@gcp-sa-aiplatform.iam.gserviceaccount.com
    '',
)

# Engine env — identity wiring only. The RFC 8693 client secret is the one
# engine-side credential: hop 2 of the exchange (agent_token + Google actor →
# mcp token) runs at PingOne with the dedicated MCP exchange client.

ENGINE_ENV = {
    # Both hops hit the same PingOne token endpoint (custom domain).
    'TOKEN_EXCHANGE_URL': os.environ.get('TOKEN_EXCHANGE_URL', 'https://auth.ping-demos.com/as/token'),
    # Audience stamped on the Google OIDC actor assertion (metadata server).
    'ACTOR_TOKEN_AUDIENCE': os.environ.get('ACTOR_TOKEN_AUDIENCE', 'https://auth.ping-demos.com/as/token'),
    'SEND_ACTOR_TOKEN': os.environ.get('SEND_ACTOR_TOKEN', 'true'),
    # PingOne client for hop 2 (agent_token → MCP token, aud=skypath-mcp-server).
    'MCP_EXCHANGE_CLIENT_ID': os.environ.get('MCP_EXCHANGE_CLIENT_ID', ''),
    'MCP_EXCHANGE_CLIENT_SECRET': os.environ.get('MCP_EXCHANGE_CLIENT_SECRET', ''),
    'MCP_URL': 'https://skypath-agent-gw.ping-demos.com/mcp',
    # The gateway-facing Resource aud — the mint is FOR the PingGateway,
    # which exchanges it downstream for the backend MCP token (double-hop).
    'MCP_AUDIENCE': 'https://skypath-agent-gw.ping-demos.com/mcp',
    # Gateway-facing scope (the PingGateway Resource); the engine relays the
    # agent_token's scopes on top, and PingOne clamps the mint to the
    # person's consented scopes (PEL) — the AS is the only place a scope
    # enters the chain, so the engine never decides scope.
    'MCP_SCOPE': 'skypath:agent:gw',
    # The SUBJECT of hop 2 is a PingOne-minted ACCESS token (the BFF's
    # agent_token) — typed access_token, same as hop 1's subject typing,
    # which provably passes subject validation at this endpoint. The jwt
    # typing triggers PingOne's jwt-subject validation path, which rejects
    # the token ("Token does not match the provided token type"). The ACTOR
    # stays jwt-typed (3rd-party exchange requirement).
    'SUBJECT_TOKEN_TYPE': 'urn:ietf:params:oauth:token-type:access_token',
    'AGENT_MODEL': os.environ.get('AGENT_MODEL', 'gemini-2.5-flash'),
}

# Version pins MUST match the local venv (unpickle failures otherwise) — the
# pins below match the versions documented in the NotFlux deploy, which this
# pattern is copied from. Verify with `pip freeze` after `pip install -r
# requirements.txt` before deploying.
REQUIREMENTS = [
    'google-cloud-aiplatform[adk,reasoningengine]==1.162.0',
    'google-adk[mcp]==2.5.0',
    'google-genai==2.14.0',
    'pydantic==2.13.4',
    'cloudpickle==3.1.2',
    'requests>=2.31',
]


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--create', action='store_true', help='Create a new engine')
    parser.add_argument('--update', metavar='ENGINE_ID', help='Update an existing engine id')
    args = parser.parse_args()

    vertexai.init(project=PROJECT_ID, location=LOCATION, staging_bucket=STAGING_BUCKET)

    import agent  # local module — staged via extra_packages

    app = AdkApp(agent=agent.root_agent, enable_tracing=True)

    # Never deploy empty env values (Vertex rejects them).
    env = {k: v for k, v in ENGINE_ENV.items() if v}
    if not env.get('MCP_EXCHANGE_CLIENT_ID'):
        raise SystemExit('MCP_EXCHANGE_CLIENT_ID is required (engine env) — export it before deploying.')

    create_kwargs = dict(
        requirements=REQUIREMENTS,
        extra_packages=['agent.py'],
        display_name=DISPLAY_NAME,
        env_vars=env,
    )
    if AGENT_SERVICE_ACCOUNT:
        create_kwargs['service_account'] = AGENT_SERVICE_ACCOUNT

    if args.create:
        engine = AgentEngine.create(app, **create_kwargs)
        print('Created engine:', engine.name)
        print('Set AGENT_RESOURCE in skypath-env to:', engine.name)
    elif args.update:
        resource = args.update
        if resource.isdigit():
            resource = f'projects/{PROJECT_ID}/locations/{LOCATION}/reasoningEngines/{resource}'
        # This SDK version has no AgentEngine.get — the constructor takes the
        # resource name (NotFlux deploy pattern).
        engine = AgentEngine(resource)
        # Re-stage the WRAPPED app (NotFlux pattern): without agent_engine= the
        # SDK re-packages the bare agent module and the engine LOSES the
        # AdkApp class methods (async_stream_query etc.) the BFF calls.
        import agent  # local module — staged via extra_packages

        app = AdkApp(agent=agent.root_agent, enable_tracing=True)
        engine.update(
            agent_engine=app,
            requirements=REQUIREMENTS,
            extra_packages=['agent.py'],
            env_vars=env,
        )
        print('Updated engine:', engine.resource_name if hasattr(engine, 'resource_name') else engine.name)
    else:
        parser.print_help()


if __name__ == '__main__':
    main()
