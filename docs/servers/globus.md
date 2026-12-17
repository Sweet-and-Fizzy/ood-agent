# Globus

The official [globus-mcp](https://github.com/globus/globus-mcp) server offers Globus Transfer: searching for collections, listing a folder, submitting a transfer and reading a task's events. The assistant signs each user in to Globus and hands the server that user's Transfer token, so the server never logs in itself. globus-mcp 0.2.1 says which of its tools only read. Reading the user's token from a file the assistant writes is a change we have proposed to globus-mcp ([globus/globus-mcp#13](https://github.com/globus/globus-mcp/issues/13)) and is not yet released, so `pass_as` below will follow the form the release takes. Its next release also renames `globus_transfer_get_task_events` to `globus_transfer_list_task_events`; list the name the installed version uses in `tools.reads`.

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
      When Globus says more consent is needed for a collection, tell the user
      the site can add that collection to the assistant's Globus sign-in, after
      which they connect again; consent given in the Globus web app does not
      reach the assistant.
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
      pass_as: { file: GLOBUS_TOKEN_FILE, format: globus }
      required: true
tools:
  reads:
    - globus__globus_transfer_search_endpoints_and_collections
    - globus__globus_transfer_list_endpoints_and_collections
    - globus__globus_transfer_list_directory
    - globus__globus_transfer_get_task_events
```

`pass_as` hands the server the user's Transfer token in a file, the form proposed in globus-mcp#13, which the assistant writes for each start of the server and deletes when it exits; see [Token files](../tool-servers.md#token-files). `args` leaves out the Globus Compute tools, which need a login of their own and run code on a remote endpoint. `prompt` names the site's own collection and how paths on the cluster map to it, so "copy my results to the lab's storage" needs no collection ID from the user.

## Installing

Once the token file is released, install globus-mcp on the portal host, in its own virtualenv at `/opt/globus-mcp`. It needs Python 3.13; [uv](https://docs.astral.sh/uv/) can provide one without changing the system's Python:

```sh
uv venv --python 3.13 /opt/globus-mcp
uv pip install --python /opt/globus-mcp/bin/python globus-mcp
```

A portal host that reaches the internet only through a proxy lists the proxy's variables in the server's `env`, as `env: [HTTPS_PROXY, NO_PROXY]`; see [Behind a proxy](../installation.md#behind-a-proxy).

## The client

Register the assistant at [app.globus.org/settings/developers](https://app.globus.org/settings/developers) as a thick client, Globus's name for a public client, one installed and run by users that has no secret. Its redirect URL is `redirect_uri`, exactly as it is in the settings. A site that cannot have Globus send the browser back to the portal uses `callback: paste` and Globus's own page, `https://auth.globus.org/v2/web/auth-code`, as its redirect.

## Collections

Most collections on Globus Connect Server version 5 need each user's consent for that collection, given as a `data_access` scope inside the Transfer scope's brackets. List one for every collection users should reach, separated by spaces, with the collection IDs from the Globus web app. For a collection not listed, globus-mcp answers that more consent is needed and names the scope; the site adds it to `scopes`, and the user signs in again. Consent given in the Globus web app belongs to the web app and does not reach the assistant.

## Reads

globus-mcp's own process talks only to Globus's services, so the server gets `egress: false`; its tools say they reach other institutions' storage, through Globus, which would otherwise make every one a change. A transfer does send data to whatever collection it names, but every globus-mcp tool has "transfer" in its name, which the assistant takes as a change, so a transfer still gets a card. `tools.reads` lifts that rule only for the four tools that search, list and read a task's events, and only while they say they are read-only. Those run without a card, so what the model puts in a search, which may come from the user's files, goes to Globus without the user approving each call.

## How long a sign-in lasts

Globus access tokens last two days, longer than the assistant's process keeps them, so the settings leave out `refresh`. The user signs in again once that process stops; see [How long a connection lasts](../tool-servers.md#how-long-a-connection-lasts). For how signing in works for any server, see [Sign in with a provider](../tool-servers.md#sign-in-with-a-provider).
