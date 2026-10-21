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

# Engine env — identity wiring only; secrets never go here (worker creds for
# the PDP live in the flights-mcp secret; the agent's exchange client secret
# is the one engine-side credential the token exchange needs).
ENGINE_ENV = {
    # RFC 8693 goes to the TokenExchange-AS (3rd-party actor support — the
    # agent presents its Google OIDC identity as the actor; P1 3rd-party
    # exchange can replace this later).
    'TOKEN_EXCHANGE_AS_URL': os.environ.get('TOKEN_EXCHANGE_AS_URL', 'https://a2a-token-as.ping-devops.com/as/token'),
    'ACTOR_TOKEN_AUDIENCE': os.environ.get('ACTOR_TOKEN_AUDIENCE', 'https://a2a-token-as.ping-devops.com/as/token'),
    'SEND_ACTOR_TOKEN': os.environ.get('SEND_ACTOR_TOKEN', 'true'),
    # Client registered at the TokenExchange-AS (authenticates the exchange call).
    'AS_CLIENT_ID': os.environ.get('AS_CLIENT_ID', ''),
    'AS_CLIENT_SECRET': os.environ.get('AS_CLIENT_SECRET', ''),
    'MCP_URL': 'https://flights-mcp.ping-demos.com/mcp',
    'MCP_AUDIENCE': 'skypath-flights-mcp',
    'MCP_SCOPE': 'skypath:flights skypath:book',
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
    if not env.get('AS_CLIENT_ID'):
        raise SystemExit('AS_CLIENT_ID is required (engine env) — export it before deploying.')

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
        engine = AgentEngine.get(resource)
        engine.update(requirements=REQUIREMENTS, extra_packages=['agent.py'], env_vars=env)
        print('Updated engine:', engine.name)
    else:
        parser.print_help()


if __name__ == '__main__':
    main()
