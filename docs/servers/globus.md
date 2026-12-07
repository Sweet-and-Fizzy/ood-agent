# Globus

The official [globus-mcp](https://github.com/globus/globus-mcp) server offers Globus Transfer: searching for collections, listing a folder, submitting a transfer and reading a task's events. The assistant signs each user in to Globus and hands the server that user's Transfer token, so the server never logs in itself. This needs a globus-mcp release that takes its token from `GLOBUS_TRANSFER_ACCESS_TOKEN` and says which of its tools only read; both are proposed upstream and not yet released.

```yaml
servers:
  globus:
    command: /opt/globus-mcp/bin/globus-mcp
    args: [--services, transfer]
    display: Globus
    egress: false
    prompt: >-
      The site's own collection is "Example Cluster" (<collection ID>).
      A path /home/<user>/... on the cluster is /~/... on that collection.
    connect:
      sign_in: oauth
      oauth:
        authorize_url: https://auth.globus.org/v2/oauth2/authorize
        token_url: https://auth.globus.org/v2/oauth2/token
        revoke_url: https://auth.globus.org/v2/oauth2/token/revoke
        client_id: <client ID>
        callback: portal
        redirect_uri: https://ondemand.example.edu/pun/sys/ood-agent/api/connect/globus/callback
        scopes:
          - openid
          - email
          - profile
          - "urn:globus:auth:scope:transfer.api.globus.org:all[*https://auth.globus.org/scopes/<collection ID>/data_access]"
        token: transfer.api.globus.org
        refresh: true
      pass_as: { env: GLOBUS_TRANSFER_ACCESS_TOKEN }
      required: true
tools:
  reads:
    - globus__globus_transfer_search_endpoints_and_collections
    - globus__globus_transfer_list_endpoints_and_collections
    - globus__globus_transfer_list_directory
    - globus__globus_transfer_get_task_events
```

## Installing

Install globus-mcp on the OnDemand host, in its own virtualenv at `/opt/globus-mcp`. It needs Python 3.13; [uv](https://docs.astral.sh/uv/) can provide one without changing the system's Python:

```sh
uv venv --python 3.13 /opt/globus-mcp
uv pip install --python /opt/globus-mcp/bin/python globus-mcp
```

## The client

Register the assistant at [app.globus.org/settings/developers](https://app.globus.org/settings/developers) as a thick client, the kind installed and run by users, which has no secret. Its redirect URL is `redirect_uri`, exactly as it is in the settings. A site that cannot have Globus send the browser back to the portal uses `callback: paste` and Globus's own page, `https://auth.globus.org/v2/web/auth-code`, as its redirect.

## Collections

Most collections on Globus Connect Server version 5 need each user's consent for that collection, given as a `data_access` scope inside the Transfer scope's brackets. List one for every collection users should reach, separated by spaces, with the collection IDs from the Globus web app. A collection not listed answers that more consent is needed, and the assistant tells the user the site has to add it; the user then signs in again. Consent given in the Globus web app belongs to the web app and does not reach the assistant.

## Reads

globus-mcp's own process talks only to Globus's services, so the server gets `egress: false`; its tools say they reach other institutions' storage, through Globus, which would otherwise make every one a change. globus-mcp also names its read tools with "transfer", which the assistant takes as a change, so `tools.reads` lists them. Together they let searching and listing run without a card, and only for tools that say they are read-only; a transfer always gets a card.

## Notes for the model

`prompt` names the site's own collection and how paths on the cluster map to it, so "copy my results to the lab's storage" needs no collection ID from the user.

## Compute

`--services transfer` leaves out the Globus Compute tools, which need a login of their own and run code on a remote endpoint.

## How long a sign-in lasts

Globus access tokens last two days, and with `refresh: true` the assistant renews them. As with every sign-in, the tokens are held in the memory of the assistant's process, which an open assistant or Dashboard page keeps running for up to half an hour after the user's last input there; see [Sign in with a provider](../tool-servers.md#sign-in-with-a-provider). The user signs in again after that, or after Restart Web Server.

For how signing in works for any server, see [Sign in with a provider](../tool-servers.md#sign-in-with-a-provider).
