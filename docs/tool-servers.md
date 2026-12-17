# More tool servers

ood-api's tools are always offered. A site can add other MCP servers under `servers`, started as a command that speaks stdio or reached at a `url`, and each turn, from the user's message to the answer, offers every server the settings list. This page is the reference for adding any server; the servers below have their own pages, with settings that have been tested end to end except where the table says otherwise.

## Tested servers

| Server | What it answers |
|---|---|
| [XDMoD](servers/xdmod.md) | Site and personal usage from Open XDMoD, with charts |
| [Globus](servers/globus.md) | Finding collections, listing folders, transfers and their status, once globus-mcp supports it |
| [Grafana](servers/grafana.md) | The site's dashboards, and node metrics through Grafana's Prometheus datasource |
| [Prometheus](servers/prometheus.md) | Node metrics, such as CPU and memory over time, by PromQL query |
| [Jira](servers/jira.md) | Jira and Jira Service Management through Atlassian's Rovo MCP server, with each user signed in to Atlassian |
| [ServiceNow](servers/servicenow.md) | A ServiceNow instance's MCP server, with each user signed in to ServiceNow; the sign-in is tested, the MCP server not yet |

## Adding a server

### Names

ood-api's tools keep their own names. Every other server's tools are offered as `<server>__<tool>`, such as `xdmod__site_usage`, so a server name has no underscores; [settings](settings.md#settings) has the full rule. On cards and in the steps, such a tool is named by the title its server gives it, if it has one of 60 characters or fewer, with the server's `display`, as in "Find my job (XDMoD)"; the card also shows the offered name. A `tools.writes` entry for such a tool uses the same name, and an entry with `__` that does not start with a configured server's name turns the app off. An entry without `__` names ood-api's tool of that name and the tool of that name on every other server, so `run_report` gates `xdmod__run_report` too. A tool whose name has characters other than letters, digits, `_` and `-`, whose offered name is longer than 64 characters, or that its server lists twice is left out, and the log says `ood-agent: tool server <name>: a tool was left out, since <reason>`.

### Tools that reach the network

A tool that can send data to an address it is given, such as one that fetches a page, searches the web or drives a browser, must be gated. Give its server `egress: true`, which makes every tool of that server a change the user approves on a card, whatever the tool says about itself. Otherwise a tool is a change unless its annotations say `openWorldHint: false`, since MCP takes a missing hint to mean the tool can reach anywhere, or its server has `egress: false`. Set `egress: false` only for a server that reaches nothing but addresses the site set. xdmod-mcp needs neither, since its tools say `openWorldHint: false`. A server's hints are its own description of itself, so `egress` is the site's word on what it trusts.

### Read-only tools named with a write verb

A tool is also a change when a word of its name is a write verb, such as `submit`, `delete` or `transfer`, whatever it says about itself, since a tool named for a change that claims to be read-only is not to be taken at its word. A server can name its tools after its service, though: every tool of Globus's server starts `globus_transfer_`, so even listing a folder would ask first. `tools.reads` lists the tools the site vouches are reads, by their full offered name, and lifts that one rule for them, as long as the tool also says it is read-only. The other rules still apply, so the tool must also say `openWorldHint: false`, or its server have `egress: false`. A tool of a server at a url off the portal host can run without a card only with `egress: false`. A name without a `__` prefix means ood-api's tool of that name only, unlike in `tools.writes`, and a tool named in both `tools.reads` and `tools.writes` turns the app off. `tools.reads` is not allowed in a profile, and a profile's `tools.writes` overrides it in that profile. [Globus](servers/globus.md#reads) lists the four it needs:

```yaml
tools:
  reads:
    - globus__globus_transfer_list_directory
```

### Environment

ood-api gets the per-user server's whole environment. Any other server gets only `HOME`, `USER`, `LOGNAME`, `PATH`, `LANG` and `LC_ALL`, when they are set, the user's time zone as `TZ`, and the variables its `env` names. Nothing else in the per-user server's environment reaches it.

### Notes for the model

A server's `prompt` is told to the model, after the line naming the server's tools, in turns that offer that server, as notes from the site's settings. Use it for how to use the tools, such as "search before answering a how-to question, and cite the page you used". It comes before the site's policies from `agents.d`, which stay the only instructions the model is told to follow as policy. Each server's prompt is at most 8 KB and all of them together at most 16 KB, since every turn carries them. A server's own instructions come before its `prompt`; see [The server's own instructions](#the-servers-own-instructions).

### The server's own instructions

An MCP server sends instructions when a client connects, describing how to use its tools, as Grafana's and Atlassian's Rovo server do. The assistant gives them to the model by default for any server, framed as the server's description rather than the site's or the user's, as long as they are at most 8 KB; longer ones are left out whole. They change nothing about approvals: whether a tool runs at once or on a card comes only from `tools.reads`, the tool's annotations and `egress`. Set `instructions: false` on a server to leave them out. A server's `prompt` follows them, so use it only for what is specific to the site.

### Each server runs as the user

Every server run by `command` is a process of the user's own, like the per-user server itself, so it can do what the user can do on the portal host. Add a server only if you trust it as you trust ood-api. A server at a `url` runs wherever its service does, and gets the arguments of each call to its tools; see [Servers at a url](#servers-at-a-url).

A server that cannot start or list its tools is left out of that turn, and the log says `ood-agent: tool server <name> could not start (<reason>)`. The other servers, ood-api among them, are not affected.

### What the model sees

Each server's tool descriptions and input schemas go to the model as the server lists them, with its own instructions and the site's `prompt`. A tool whose input schema the agent cannot check arguments against is left out, and the log says so. An extra server may offer at most 64 tools and 64 KB of descriptions and schemas in all, so its listing cannot fill the model's window; tools past either limit are left out and logged. A server that did not start is named to the model as unavailable right now, so a question only it could answer gets that answer rather than a guess. When the turn is over each server is closed, and one still running five seconds later is killed with its process group.

## Servers at a url

A server the site runs as a service, such as a documentation search, is reached over MCP's Streamable HTTP with `url` in place of `command`:

```yaml
servers:
  docs:
    url: https://mcp.access-ci.org/documentation/mcp
    display: ACCESS documentation
    egress: false
    prompt: Search the documentation before answering a how-to question, and cite the pages you used.
```

The address is https, or plain http to the portal host itself on a port below 1024, which normally only root can listen on. `local_http: true` allows any port, for a service the site runs on the portal host; any user there can listen on such a port while the service is down, so it trusts every user of the host, and the address names `127.0.0.1` or `[::1]` rather than `localhost`, which can mean either. With `OOD_AGENT_ENV=development`, for testing only, any port is allowed too. The address is used as written, and the agent follows no redirect, so give the exact address of the MCP endpoint, trailing slash and all if it has one. Every user can read the settings, so the address holds no key, in its query or anywhere else, and one with a user name or password turns the app off. Each turn connects for the length of the turn, does not reconnect, and ends its session after, waiting at most five seconds for the service to answer that. The agent reads at most 8 MB of any one answer. A portal host that reaches the internet only through a proxy needs `NODE_USE_ENV_PROXY`; see [Behind a proxy](installation.md#behind-a-proxy). A server at a url gets nothing from the per-user server's environment. One that needs no credential from the user, such as one that keeps its own key, as the ACCESS documentation service does, needs nothing more; one that signs each user in with OAuth, such as Jira's, takes `connect`, as [Remote servers that sign users in](#remote-servers-that-sign-users-in) says.

Whatever the model puts in a tool's arguments goes to that service, and the model may put in a search what it read from the user's files. `egress: false` lets those calls run without a card, so on a service run by someone else it means that party can receive the contents of the user's files without the user approving each call. Set it only for a service the site trusts with that, as it would trust ood-api; otherwise each call shows a card. A server at a url off the portal host is itself somewhere else, so its tools show a card on every call whatever they say about where they reach, and only `egress: false` lets them run without one; a server whose url names `127.0.0.1`, `[::1]` or `localhost` follows its tools' hints as a command server does. The try-it image sets it, since everything in that image is made up.

## Charts

A server whose settings include `charts.origin` may send a chart beside a tool's text, as xdmod-mcp does, in its result's `structuredContent.chart`. The assistant keeps a chart only if it is a valid `@connectci/xdmod-charts` payload with more than one value. The assistant draws it in the page's side pane, with its caption, a choice of chart or table, CSV and PNG downloads, and a link to XDMoD when the link is on `charts.origin`, which must be an `https` address. The answer keeps a button that opens the chart again. Charts go to the page only; the model gets the text alone. A chart over 256 KB is ignored and logged, and a server without `charts` has its charts ignored.

![An XDMoD chart of weekly CPU hours on two clusters, in the side pane beside the answer](images/xdmod-chart.jpg)

The page's Content Security Policy allows `blob:` images for the PNG download. On Dashboard pages the panel shows charts too, without the PNG download, since the Dashboard's own policy decides `blob:` images there.

## Connect

Any server can have `connect`, a server at a url only with `sign_in: oauth`, and each one gets its own row in the Settings pane, described in [Where users connect](#where-users-connect), and its own token. A token connected for one server is never given to another. The page addresses each server's connection at `api/connect/<name>`. A page from the first release, still open in a browser, can connect only while the site has a single server with `connect`, and that server takes a pasted token.

Settings for a server that takes a token from its environment, as most MCP servers do, look like this:

```yaml
servers:
  docs:
    command: /opt/docs-mcp/bin/serve
    display: Research Computing docs
    connect:
      sign_in: token
      url: https://docs.example.edu/account/tokens
      pass_as: {env: DOCS_API_KEY}
      check: [whoami]
      expect_user: false
```

`pass_as` says how the server gets the token. `fd`, the default, writes it to descriptor 3 and adds `--token-fd 3` to the server's arguments, as xdmod-mcp expects. `{env: NAME}` puts it in that one variable, which can't be one the server always gets, one its `env` passes through, one starting `OOD_API_`, or one that tells a program what code, certificates or proxy to use, such as `LD_PRELOAD`, `PYTHONPATH` or `HTTPS_PROXY`. Descriptor 3 is the safer of the two, since a variable is in the server's environment for as long as it runs and is passed on to anything it starts, so prefer it when the server takes it. A sign-in can also write the token to a file; see [Token files](#token-files). A token is never put in a server's arguments, which any user on the host can see. A server that prints its token, such as in an error about a refused key, has it replaced with `[token]` in its answers and in its standard error before they reach the model, the conversation or the log.

`check`, when set, runs the server's command with those arguments, and the token reaches it the same way as it reaches the server, and with `expect_user`, the default, `--expect-user` and the user's name come after the arguments, then, with `fd`, `--token-fd 3`, in that order; set it to `false` for a check that doesn't take that flag, as in the example, where the check can only say the token works. The check exits 0 when the token works and is that user's, 3 when it works but is someone else's (its last line of output is the warning shown to the user), and anything else when it does not work (its last line is the reason shown). A server that cannot run without a token, as many that take one from the environment can't, gets `required: true`: it is not started until the user connects, and the model tells a user who asks something only it could answer to use Connect. Without `required`, a server is started without a token, as xdmod-mcp is for XDMoD's public views, and one that fails to start is named to the model as unavailable. Without `check`, a pasted token is kept unchecked: the page says it could not be checked, and a wrong token shows up only when the service refuses it during an answer. `connect.note` adds a sentence to the dialog, such as a service's limit on tokens per account.

The first release's form, `kind: xdmod` with `check_args`, still works, with a check that reads the token on standard input.

## Sign in with a provider

A service that signs users in with OAuth, such as Globus, or a site's own Keycloak, gets `sign_in: oauth`. The dialog then offers Sign in with the server's `display`, such as Sign in with Globus, in place of a token field. The user signs in at the provider in a new tab, and the token the provider gives comes back to the assistant without the user ever seeing it. Settings for a service behind a site's Keycloak look like this, and [Globus](servers/globus.md) has a complete, tested setup:

```yaml
servers:
  allocations:
    command: /opt/allocations-mcp/bin/serve
    display: Allocations
    connect:
      sign_in: oauth
      oauth:
        authorize_url: https://keycloak.example.edu/realms/hpc/protocol/openid-connect/auth
        token_url: https://keycloak.example.edu/realms/hpc/protocol/openid-connect/token
        revoke_url: https://keycloak.example.edu/realms/hpc/protocol/openid-connect/revoke
        issuer: https://keycloak.example.edu/realms/hpc
        client_id: ood-agent
        scopes: [openid, email]
        callback: portal
        redirect_uri: https://ondemand.example.edu/pun/sys/ood-agent/api/connect/allocations/callback
        refresh: true
        shared_session: true
      pass_as: {env: ALLOCATIONS_TOKEN}
      required: true
```

`scopes` lists at least one scope. A scope holds no spaces except inside `[...]`, where a provider such as Globus lists dependent scopes, such as a collection's `data_access`, separated by spaces.

Register the assistant with the provider as a public client, one that has no secret, with `redirect_uri` as its only redirect address, exactly as it is here; a site that uses both callbacks registers a client for each. The sign-in uses PKCE, so a code is useless without the verifier of the sign-in that asked for it. With `callback: portal` the provider sends the browser back to the assistant's own callback, whose path must end with `/api/connect/<name>/callback`, and the dialog notices on its own once the user has signed in. With `callback: paste` the provider shows the user a code to paste into the dialog instead, which suits a provider that will not send the browser back to the portal's address. The dialog tells the user to paste the code only there.

The page says who the provider says signed in, from the `id_token` when `openid` is among the scopes. That name is shown to the user and never compared with the Unix user, since a provider's accounts need not match the cluster's; the service the server reaches decides what the token may do. `issuer`, when set, refuses a sign-in that comes back naming another provider, and, with `callback: portal`, one that comes back without naming its provider, so set it only for a provider that sends `iss`, as Keycloak does unless its client is set to exclude the issuer from the authentication response.

`token` picks, for a provider that gives one token per service, the one the server gets; unset, it gets the main one. Only that token is kept. An access token lasts as long as the provider says. Once it has ended and cannot be renewed, the page offers Sign in again, the model is told the server is not connected, and a `required` server is not started; to sign in as someone else before then, the user disconnects first.

With `refresh: true` the assistant also keeps the refresh token, asked for with `access_type=offline` as Globus and Google expect, and renews the access token before it starts a server, so a sign-in lasts as long as the assistant's process does, unless the provider ends it first. An OIDC provider that hands out refresh tokens only for the `offline_access` scope gets it from `scopes`, which may list it only with `refresh: true`. Keycloak gives a refresh token without it, one that lasts as long as the user's Keycloak session; with it, an offline session that lasts for weeks by default. A refresh token is a longer-lived credential than an access token, so a site turns this on only when its users would otherwise sign in too often. Without it, a refresh token the provider sends anyway is dropped but not revoked, since revoking Keycloak's ends the access token beside it.

Keycloak's access tokens last five minutes by default, shorter than an answer can take, so a Keycloak site gives the client an access token lifespan of at least `turn_seconds` plus a minute, eleven minutes by default, and sets `refresh: true` if a sign-in should outlast that. When tokens last less than an answer can take, `turn_seconds` plus a minute, every server start renews them, and the log says so. A renewal that fails because the provider cannot be reached is tried again a minute later; meanwhile a token that has ended is not given.

The provider sends the browser back to the callback from its own site, so the portal's sign-in cookie must come with a top-level visit from another site. A cookie with `SameSite=Lax`, `None`, or no `SameSite` at all works; a portal whose session cookie is `SameSite=Strict` sends the callback to its own login instead, and that site uses `callback: paste`. `callback: paste` needs a provider page that shows the code. We know of no page at Atlassian or ServiceNow that shows the code, so such a portal cannot use [Jira](servers/jira.md) or [ServiceNow](servers/servicenow.md) as far as we know. Like Open OnDemand itself, the callback trusts every page served from the portal's address, including interactive apps under `/rnode/` and `/node/`; see [SECURITY.md](../SECURITY.md#keys-and-tokens).

With `revoke_url`, Disconnect gives the tokens back to the provider, refresh token first, and so does the assistant's process when it stops, as far as the second it is given allows, as do a sign-in or renewal that another window's connect or disconnect overtook, and a sign-in a new one replaced. Keycloak ties all of a user's sign-ins to one client to a single session, so revoking a refresh token on one portal host would end the user's sign-in on another; a Keycloak site sets `shared_session: true`, and then only Disconnect revokes refresh tokens, while the rest give back their access tokens and drop the refresh token. Without `revoke_url`, or when the provider cannot be reached, tokens stay valid at the provider until they expire. How long a sign-in lasts is in [How long a connection lasts](#how-long-a-connection-lasts).

### Token files

With `sign_in: oauth`, `pass_as: {file: NAME, format: globus}` writes the token in globus-sdk's token storage format to a file and puts the file's path in that variable, for a server that reads its tokens from a file, the form we have proposed to globus-mcp, which is not yet released; see [Globus](servers/globus.md). Each start of the server gets its own file, readable only by the user and written whole before the server starts, and it is deleted when the server exits. The files are kept with the assistant's conversations, in `~/<portal>/data/sys/ood-agent/<host>/tokens/`, which ood-api's file tools refuse, so the model cannot read them. Each assistant process has its own directory there, removed when it stops. What a killed process leaves behind is removed by an assistant that starts or writes a file there later, on any host sharing the home: a token file once its token has ended, any other file once it is three days old, and a directory once it has been empty for a day. A file is never rewritten: a server runs for one answer, and its token is renewed before it starts to last that long. The file holds the token of the resource server `oauth.token` names and the user's Globus identity, from the sign-in's ID token, so the settings need `oauth.token` and the `openid` scope. A user who connected before a server was given a token file connects again.

## Where users connect

On the full page, a gear in the top bar opens the Settings pane, which lists the site's servers that have `connect`, each with a status line and a Connect or Disconnect button. A small dot on the gear shows when a connection the user made has broken. The gear is not shown when the site has no such server, and not in the Dashboard panel.

A connection counts as broken when the server refused its token, or the token expired and could not be renewed. A refused token is detected only for a server at a url that signs in with OAuth, from its 401. A token the user pasted is never broken, since nothing refuses or renews it: it is held until the assistant's process stops or the user disconnects.

Under an answer, Connect buttons appear for the servers that answer needed. A server counts as needed when the turn used a connection that turned out to be broken, or when the assistant called `suggest_connect`, a tool built into the assistant that names one of the site's sign-in servers the user has not connected. The assistant is offered it only for a server that is not connected, and is told to call it only when the question needs that account. Only the latest answer that has Connect buttons keeps them as buttons; an earlier one says "<server> was needed here." A button the assistant suggested is marked "Suggested by the assistant".

The Dashboard panel shows the same buttons, but only an OAuth sign-in that returns to the portal works there, and it opens in its own tab. For a server that takes a pasted token or a pasted code, the panel shows a link to the full page instead.

Two settings, on the server's `connect`, shape the suggestion. `suggest: false` keeps the assistant from suggesting that server; the model is then only told to connect it in Settings, and a broken connection still shows its button. `description` is up to 200 characters on what the server is for, such as "the user's IT help tickets", and goes to the model in `suggest_connect`'s description so it knows when to suggest the server. `tools.off: [suggest_connect]` turns the tool off for every server. It matches that exact name only, so it never turns off a tool of that name on a server.

## Remote servers that sign users in

A service run by someone else, such as Atlassian's or a ServiceNow instance's MCP server, answers as the signed-in user, so each user signs in to it themselves. Give its server at a `url` the same `connect` block as in [Sign in with a provider](#sign-in-with-a-provider), with `sign_in: oauth`. The dialog offers Sign in with the server's `display`, the user signs in at the provider, and the token comes back to the assistant without the user ever seeing it. [Jira](servers/jira.md) and [ServiceNow](servers/servicenow.md) are worked examples.

### What the server must support

The assistant is a public client: it has no secret, since anything the per-user server can read, the user can read. A server can be used if its provider offers all of these, and the helper below checks them:

- Protected-resource metadata, RFC 9728, at `/.well-known/oauth-protected-resource` on the server's address, naming the provider's authorization server.
- The authorization-code grant with PKCE `S256` and public clients, in the authorization server's metadata.
- For a client with no pre-registered ID, a client ID metadata document: the provider fetches the client's description from the address used as `client_id`. The authorization server's metadata says `client_id_metadata_document_supported: true` when it does. A provider that has no such support, or whose instance admin registers clients by hand, gives the site a client ID to use as `client_id` instead, as [ServiceNow](servers/servicenow.md#registering-the-client) does.

### Hosting the client metadata document

The document is a small JSON file with no secret in it: the client's name, its redirect addresses and `token_endpoint_auth_method: none`. The site hosts it at any public https address the provider can fetch, and that address is the `client_id`. In the default portal configuration, Open OnDemand serves `/public` from `/var/www/ood/public` without a sign-in, so a portal reachable from the internet can use `https://<portal>/public/ood-agent-client.json`. A portal the provider cannot reach uses another public host the site controls, such as a static site. One document can list the callback of every portal host the site connects. The helper below writes one server's callbacks, so a site that shares one document across servers adds the other servers' callbacks to its `redirect_uris` by hand. Check it by fetching the document's address from outside the portal's network; the provider fetches it the same way. Changing the address of the document changes `client_id`, which signs every user out.

### The helper

`build/oauth-client.mjs`, in the release, finds the provider from the server's address, checks it supports the above, and writes the document and the settings to paste. It never writes the settings file and holds no secret.

```sh
cd ~ && node /var/www/ood/apps/sys/ood-agent/build/oauth-client.mjs --server jira \
  --url https://mcp.atlassian.com/v2/mcp \
  --client-id https://ondemand.example.edu/public/ood-agent-client.json \
  --redirect-uri https://ondemand.example.edu/pun/sys/ood-agent/api/connect/jira/callback \
  --scopes "read:me read:account offline_access read:jira:agent-interface" \
  --out ood-agent-client.json
```

`--server` is the name the server has under `servers`: lowercase letters and digits, at most 16, and not `ood`. `--redirect-uri` is the portal's callback for that server, `api/connect/<name>/callback` under the app, and is repeated once for each portal host. `--scopes` is the list the site wants; the provider's own list of scopes is printed as a comment, for reference. `--name` sets the client's name on the consent screen, "OnDemand assistant (<portal host>)" by default. Without `--out` the document is printed with the settings. The helper prints the host users will sign in at, so check it is the provider you expect, and stops with the reason if a check fails. Run it from a directory you can write to, such as your home, since the app's own directory is root's. It fetches the provider's metadata itself, so on a portal host behind a proxy set `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` in your shell first; see [Behind a proxy](installation.md#behind-a-proxy). The address of `--url` and each `--redirect-uri` must be https; a loopback http address is accepted only with `OOD_AGENT_ENV=development`, for testing only. That is stricter than the settings, which take `http://localhost` as a `redirect_uri` outside development, and the settings load a server with `connect` only at an https `url`, so a block printed for a loopback http `--url` is for trying the helper, not for the settings. It exits 0 when every check passes, 1 when a check fails and 2 when it could not run. Copy the document to the address you gave as `--client-id`, then paste the printed block under `servers` and set `display` to the name users see. The helper prints no `revoke_url`, so a site whose provider's metadata has a `revocation_endpoint` adds it as `revoke_url`.

A provider the helper stops on, such as one without client ID metadata document support, can still be used if the provider registers the client another way. The admin then writes the `connect` block by hand from the authorization server's metadata: `authorization_endpoint` becomes `authorize_url`, `token_endpoint` becomes `token_url` and `revocation_endpoint` becomes `revoke_url`, and `client_id` is the ID the provider registered.

### The settings

```yaml
servers:
  tickets:
    url: https://mcp.example.com/v1/mcp
    display: Tickets
    egress: false
    connect:
      sign_in: oauth
      note: Sign in with your example.com account.
      oauth:
        authorize_url: https://auth.example.com/authorize
        token_url: https://auth.example.com/token
        revoke_url: https://auth.example.com/revoke
        client_id: https://ondemand.example.edu/public/ood-agent-client.json
        scopes: [read, write, offline_access]
        refresh: true
        redirect_uri: https://ondemand.example.edu/pun/sys/ood-agent/api/connect/tickets/callback
```

The server's `url` is https, and an http address, whether allowed by `local_http` or by `OOD_AGENT_ENV=development`, cannot have `connect`. The token is always sent as `Authorization: Bearer <token>`, so `pass_as`, `check`, `check_args`, `expect_user` and `oauth.token` are refused. `oauth.resource` is the resource the token is for, sent with the sign-in and every renewal. It defaults to the server's `url`. The helper checks that the `resource` the server's protected-resource metadata publishes equals the url, and prints it. A site whose provider wants another address on the same origin sets `oauth.resource` to it by hand, or to `false` for a provider that refuses it. `issuer` is set only for a provider that sends `iss` back to the callback, which the helper does for you. A server at a url with `connect` answers nothing without the user's token, so it is not reached until they have one, and `required` changes nothing for it. When the user has not connected, or their token was refused or ended with nothing to renew it, the model is told the server needs their account: it suggests Connect through `suggest_connect`, as [Where users connect](#where-users-connect) says, or, with `suggest: false`, tells them to connect it in Settings. Only a server that fails for another reason, such as one that cannot be reached, is named to the model as unavailable.

### What the assistant does with the token

The token goes only to the server's own address, in the Authorization header, never in a tool's arguments, and the model never sees it. The agent follows no redirect, so a reply that points elsewhere gets no token. It is removed from everything the server's side can show: results, tool listings, errors and the log.

When the server refuses the token with a 401, which happens when the user withdrew consent at the provider or the token was revoked there, the page shows the connection as signed out at once and the model tells the user to connect again. If the assistant holds a refresh token it tries one renewal at the next start. A refused change is reported as not done. When the server answers 403 with `insufficient_scope`, the token is fine but the site's `scopes` lack one a tool needs; reconnecting cannot fix it, so that call fails with a message asking the user to contact support, and the log says `ood-agent: <server> needs scope <scope>`. Add the scope to `scopes`, and users connect again to get it.

### Disconnect

Disconnect forgets the sign-in in the assistant, and with `revoke_url` also revokes it at the provider. A provider without a revocation endpoint, such as Atlassian, keeps the grant until its token ends or the user removes the app at the provider, on Atlassian's connected-apps page; the page for each server says where.

### What the server can do

The server answers as the user, with the scopes the site asked for, so the site's `scopes` are the most it can do, and the provider's own permissions for the user still apply. Text such as a ticket or a comment is written by other people and reaches the model, which is why the tools that change things stay on cards. `egress: false` lets a tool run without a card when its annotations say it only reads, but the arguments of every call go to the provider's service, so set it only for a provider the site trusts with what the model may put there, as in [Servers at a url](#servers-at-a-url).

## How long a connection lasts

A pasted token and everything from a sign-in are kept only in the memory of the assistant's process, in the user's per-user server, except a token file that `pass_as: {file: ...}` writes; they are given to their own server alone, and gone when that process stops. Open OnDemand stops an app that has had no request for `passenger_pool_idle_time`, 300 seconds by default, so while a server is connected, an open assistant or Dashboard page asks after it every minute, for up to half an hour since the page opened, came back into view, or had the user's last input; input in other apps, such as a shell or Jupyter, does not count. With mod_auth_openidc, as Open OnDemand sets it up, those requests also count toward the portal session's inactivity timeout. A connection ends about five minutes after no assistant or Dashboard page is open, half an hour and five minutes after the last input, with "Restart Web Server", or when Open OnDemand cleans up the idle per-user server, and the user connects again from the page.
