# More tool servers

ood-api's tools are always offered. A site can add other MCP servers under `servers`, run by command over stdio or reached at a url, and each run starts or connects to every server it lists. [xdmod-mcp](https://github.com/Sweet-and-Fizzy/xdmod-mcp) is one, for questions about the site's Open XDMoD:

```yaml
servers:
  xdmod:
    command: /opt/xdmod-mcp/bin/xdmod-mcp
    args: [serve, --config, /etc/xdmod-mcp/site.toml]
    display: XDMoD
    connect:
      kind: xdmod
      check_args: [check-token, --config, /etc/xdmod-mcp/site.toml]
      url: https://xdmod.example.edu
    charts:
      origin: https://xdmod.example.edu
```

**Names.** ood-api's tools keep their own names. Every other server's tools are offered as `<server>__<tool>`, such as `xdmod__site_usage`, so a server name has no underscores. A `tools.writes` entry for such a tool uses the same name, and an entry with `__` that does not start with a configured server's name turns the app off. An entry without `__` names ood-api's tool of that name and the tool of that name on every other server, so `run_report` gates `xdmod__run_report` too. A tool whose name has characters other than letters, digits, `_` and `-`, whose offered name is longer than 64 characters, or that its server lists twice is left out, and the log says `ood-agent: tool server <name>: a tool was left out, since <reason>`.

**Tools that reach the network.** A tool that can send data to an address it is given, such as one that fetches a page, searches the web or drives a browser, must be gated. Give its server `egress: true`, which makes every tool of that server a change the user approves on a card, whatever the tool says about itself. Otherwise a tool is a change unless its annotations say `openWorldHint: false`, since MCP takes a missing hint to mean the tool can reach anywhere, or its server has `egress: false`. Set `egress: false` only for a server that reaches nothing but addresses the site set. xdmod-mcp needs neither, since its tools say `openWorldHint: false`. A server's hints are its own description of itself, so `egress` is the site's word on what it trusts.

**Read-only tools named with a write verb.** A tool is also a change when a word of its name is a write verb, such as `submit`, `delete` or `transfer`, whatever it says about itself, since a tool named for a change that claims to be read-only is not to be taken at its word. A server can name its tools after its service, though: every tool of Globus's server starts `globus_transfer_`, so even listing a folder would ask first. `tools.reads` lists the tools the site vouches are reads, by their full offered name, and lifts that one rule for them, as long as the tool also says it is read-only. The other rules still apply, so the tool must also say `openWorldHint: false`, or its server have `egress: false`. A name without a `__` prefix means ood-api's tool of that name only, unlike in `tools.writes`:

```yaml
tools:
  reads:
    - globus__globus_transfer_list_directory
    - globus__globus_transfer_search_endpoints_and_collections
    - globus__globus_transfer_list_endpoints_and_collections
    - globus__globus_transfer_get_task_events
```

**Environment.** ood-api gets the per-user server's whole environment. Any other server gets only `HOME`, `USER`, `LOGNAME`, `PATH`, `LANG` and `LC_ALL`, when they are set, the user's time zone as `TZ`, and the variables its `env` names. Nothing else in the per-user server's environment reaches it.

**Notes for the model.** A server's `prompt` is told to the model, after the line naming the server's tools, in runs that offer that server, as notes from the site's settings. Use it for how to use the tools, such as "search before answering a how-to question, and cite the page you used". It comes before the site's policies from `agents.d`, which stay the only instructions the model is told to follow as policy. Each server's prompt is at most 8 KB and all of them together at most 16 KB, since every run carries them.

**Each server runs as the user.** Every server is a process of the user's own, like the per-user server itself, so it can do what the user can do on the portal host. Add a server only if you trust it as you trust ood-api.

A server that cannot start or list its tools is left out of that run, and the log says `ood-agent: tool server <name> could not start (<reason>)`. The other servers, ood-api among them, are not affected.

**What the model sees.** Each server's tool descriptions and input schemas go to the model as the server lists them, so add only servers the site trusts as it trusts ood-api. A tool whose input schema the agent cannot check arguments against is left out, and the log says so. An extra server may offer at most 64 tools and 64 KB of descriptions and schemas in all, so its listing cannot fill the model's window; tools past either limit are left out and logged. A server that did not start is named to the model as unavailable right now, so a question only it could answer gets that answer rather than a guess. A server whose run is over is closed, and one still running five seconds later is killed with its process group.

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

The address is https, or plain http to the portal host itself on a port below 1024, which normally only root can listen on. `local_http: true` allows any port, for a service the site runs on the portal host; any user there can listen on such a port while the service is down, so it trusts every user of the host, and the address names `127.0.0.1` or `[::1]` rather than `localhost`, which can mean either. In development any port is allowed too. The address is used as written, and the agent follows no redirect, so give the exact address of the MCP endpoint, trailing slash and all if it has one. Every user can read the settings, so the address holds no key, in its query or anywhere else. Each run connects for the length of the run, does not reconnect, and ends its session after, waiting at most five seconds for the service to answer that. The agent reads at most 8 MB of any one answer. A portal host that reaches the internet only through a proxy needs `NODE_USE_ENV_PROXY`; see [Behind a proxy](installation.md#behind-a-proxy). A server at a url gets nothing from the per-user server's environment and takes no `connect` yet, so it suits a service that needs no credential from the user, such as one that keeps its own key, as the ACCESS documentation service does.

Whatever the model puts in a tool's arguments goes to that service, and the model may put in a search what it read from the user's files. `egress: false` lets those calls run without a card, so on a service run by someone else it means that party can receive the contents of the user's files without the user approving each call. Set it only for a service the site trusts with that, as it would trust ood-api; otherwise each call shows a card. A server at a url off the portal host is itself somewhere else, so its tools show a card on every call whatever they say about where they reach, and only `egress: false` lets them run without one; a service on the portal host follows its tools' hints as a command server does. The try-it image sets it, since everything in that image is made up.

## Installing xdmod-mcp

Install it on the OnDemand host, in its own virtualenv at `/opt/xdmod-mcp`. It needs Python 3.11 or newer, so on RHEL and Rocky 8 and 9 run `dnf install python3.11` first; its [README](https://github.com/Sweet-and-Fizzy/xdmod-mcp#install) has the steps, and its [releases](https://github.com/Sweet-and-Fizzy/xdmod-mcp/releases) have the wheel to install, starting with [0.1.0](https://github.com/Sweet-and-Fizzy/xdmod-mcp/releases/tag/v0.1.0). Its site file is `/etc/xdmod-mcp/site.toml`, owned by root and readable by users, and not under `/etc/ood`, since the package keeps its own settings. In that file and in `connect.url`, the address is the site's XDMoD, the same host as `OOD_XDMOD_HOST` at a site that has turned on the Dashboard's XDMoD widgets. Without a token, xdmod-mcp offers XDMoD's public views, such as site-wide usage.

xdmod-mcp checks XDMoD's certificate against Python's certifi bundle, not the system's store. A site whose XDMoD certificate is from an internal CA sets `SSL_CERT_FILE` to the system bundle with `pun_custom_env` in `/etc/ood/config/nginx_stage.yml`, and lists `SSL_CERT_FILE` in the server's `env`, as `env: [SSL_CERT_FILE]`:

```yaml
# /etc/ood/config/nginx_stage.yml
pun_custom_env:
  SSL_CERT_FILE: /etc/pki/tls/certs/ca-bundle.crt
```

## Charts

A server whose settings include `charts.origin` may send a chart beside a tool's text, as xdmod-mcp does, in its result's `structuredContent.chart`. The assistant keeps a chart only if it is a valid `@connectci/xdmod-charts` payload with more than one value. The assistant draws it in the page's side pane, with its caption, a choice of chart or table, CSV and PNG downloads, and a link to XDMoD when the link is on `charts.origin`, which must be an `https` address. The answer keeps a button that opens the chart again. Charts go to the page only; the model gets the text alone. A chart over 256 KB is ignored and logged, and a server without `charts` has its charts ignored.

![An XDMoD chart of weekly CPU hours on two clusters, in the side pane beside the answer](images/xdmod-chart.jpg)

The page's Content Security Policy allows `blob:` images for the PNG download. On Dashboard pages the panel shows charts too, without the PNG download, since the Dashboard's own policy decides `blob:` images there.

## Connect XDMoD

![The Connect XDMoD dialog, asking for an XDMoD API token, with a link to get one](images/connect-xdmod.jpg)

With `connect`, the chat page has a Connect XDMoD button. A user pastes an XDMoD API token from their XDMoD profile, which `connect.url` links to, and the app checks it with `check_args` and `--expect-user` and the user's name. A token that does not work is refused with XDMoD's reason. A token whose account is not the user's gets a warning, and the user can connect it anyway. Once connected, the next run also offers xdmod-mcp's tools about the user's own jobs and usage, which xdmod-mcp offers only when its site file sets `trusted_unix_user = true`. Leave out `connect` to offer only the public views; turning on the server does not ask users for anything.

The token is kept only in the memory of the user's per-user server. It is never written to disk, the conversation store, a conversation, the log or a response, and the model never sees it. Each run hands it to xdmod-mcp on an inherited pipe (`--token-fd 3`), never in its arguments or environment, since the user's other processes can read both from `/proc`. When the per-user server stops, the token is gone and the page asks for it again. Disconnecting drops it from memory and stops the xdmod-mcp of any answer already underway, which then tells the user to send their message again; connecting another token does the same. The token stays valid in XDMoD until the user revokes it there or it expires. A token still being checked when the user disconnects is not used.

Like the rest of the assistant, Connect XDMoD trusts every page served from the portal's address, including interactive apps reached through `/rnode/` or `/node/`; see [SECURITY.md](../SECURITY.md#before-turning-it-on). A site that proxies interactive apps it does not trust on the portal's host should weigh this before it sets `connect`.

XDMoD allows one API token per account, so a user who makes a new one replaces any token they use elsewhere, such as in Jupyter. The page tells users to treat the token like a password, since anyone who has it can use XDMoD as them. The account check only catches a pasted mistake: a PI's or staff token sees its group's or center's usernames, so it passes for more than one user.

## Connect for other servers

Any server can have `connect`, and each one gets its own Connect button and its own token. A token connected for one server is never given to another. The page addresses each server's connection at `api/connect/<name>`. A page from the first release, still open in a browser, can connect only while the site has a single server with `connect`.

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

`pass_as` says how the server gets the token. `fd`, the default, writes it to descriptor 3 and adds `--token-fd 3` to the server's arguments, as xdmod-mcp expects. `{env: NAME}` puts it in that one variable, which can't be one the server always gets or one its `env` passes through. Descriptor 3 is the safer of the two, since a variable is in the server's environment for as long as it runs and is passed on to anything it starts, so prefer it when the server takes it. A token is never put in a server's arguments, which any user on the host can see. A server that prints its token, such as in an error about a refused key, has it replaced with `[token]` in its answers and in its standard error before they reach the model, the conversation or the log.

`check`, when set, runs the server's command with those arguments, and the token reaches it the same way as it reaches the server, so with `fd` the check also gets `--token-fd 3` after them. With `expect_user`, the default, `--expect-user` and the user's name come after the arguments too; set it to `false` for a check that doesn't take that flag, as in the example, where the check can only say the token works. The check exits 0 when the token works and is that user's, 3 when it works but is someone else's (its last line of output is the warning shown to the user), and anything else when it does not work (its last line is the reason shown). A server that cannot run without a token, as many that take one from the environment can't, gets `required: true`: it is not started until the user connects, and the model tells a user who asks something only it could answer to use Connect. Without `required`, a server is started without a token, as xdmod-mcp is for XDMoD's public views, and one that fails to start is named to the model as unavailable. Without `check`, a pasted token is kept unchecked: the page says it could not be checked, and a wrong token shows up only when the service refuses it during an answer. `connect.note` adds a sentence to the dialog, such as a service's limit on tokens per account.

The first release's form, `kind: xdmod` with `check_args`, still works, with a check that reads the token on standard input.

## Sign in with a provider

A service that signs users in with OAuth, such as Globus, or a site's own Keycloak, gets `sign_in: oauth`. The dialog then offers Sign in with Globus in place of a token field. The user signs in at the provider in a new tab, and the token the provider gives comes back to the assistant without the user ever seeing it.

```yaml
servers:
  globus:
    command: /opt/globus-mcp/bin/serve
    display: Globus
    connect:
      sign_in: oauth
      oauth:
        authorize_url: https://auth.globus.org/v2/oauth2/authorize
        token_url: https://auth.globus.org/v2/oauth2/token
        revoke_url: https://auth.globus.org/v2/oauth2/token/revoke
        client_id: 0123abcd-…
        scopes:
          - openid
          - email
          - "urn:globus:auth:scope:transfer.api.globus.org:all[*https://auth.globus.org/scopes/<your collection's id>/data_access]"
        callback: portal
        redirect_uri: https://ondemand.example.edu/pun/sys/ood-agent/api/connect/globus/callback
        token: transfer.api.globus.org
        refresh: true
      pass_as: {env: GLOBUS_TRANSFER_TOKEN}
      required: true
```

Most Globus collections, the site's own among them, need the user's consent for that one collection, its `data_access` scope, before the Transfer token can list or move files there. Globus asks for it as a dependent scope inside the Transfer scope's brackets, as above; list each collection the assistant should reach, separated by spaces inside the brackets. Without it, Globus answers the tool with ConsentRequired and the scope it needs, which the site then adds here, and the user signs in again to give it.

Register the assistant with the provider as a public client, one that has no secret, with `redirect_uri` as its only redirect address, exactly as it is here; a site that uses both callbacks registers a client for each. The sign-in uses PKCE, so a code is useless without the verifier of the sign-in that asked for it. With `callback: portal` the provider sends the browser back to the assistant's own callback, whose path must end with `/api/connect/<name>/callback`, and the dialog notices on its own once the user has signed in. With `callback: paste` the provider shows the user a code to paste into the dialog instead, which suits a provider that will not send the browser back to the portal's address; Globus's page for this is `https://auth.globus.org/v2/web/auth-code`. The dialog tells the user to paste the code only there.

The page says who the provider says signed in, from the `id_token` when `openid` is among the scopes. That name is shown to the user and never compared with the Unix user, since a provider's accounts need not match the cluster's; the service the server reaches decides what the token may do. `issuer`, when set, refuses a sign-in that comes back naming another provider, and, with `callback: portal`, one that comes back without naming its provider, so set it only for a provider that sends `iss`, as Keycloak does.

`token` picks, for a provider that gives one token per service, the one the server gets; unset, it gets the main one. Only that token is kept. An access token lasts as long as the provider says. Once it has ended and cannot be renewed, the page offers Sign in again, the model is told the server is not connected, and a `required` server is not started; to sign in as someone else before then, the user disconnects first. With `refresh: true` the assistant also keeps the refresh token, asked for with `access_type=offline` as Globus and Google expect, and renews the access token before it starts a server, so a sign-in lasts until the per-user server stops or the provider ends it. An OIDC provider that hands out refresh tokens only for the `offline_access` scope gets it from `scopes`, which may list it only with `refresh: true`. Keycloak gives a refresh token without it, one that lasts as long as the user's Keycloak session; with it, an offline session that lasts for weeks by default. A refresh token is a longer-lived credential than an access token, so a site turns this on only when its users would otherwise sign in too often. Without it, a refresh token the provider sends anyway is dropped but not revoked, since revoking Keycloak's ends the access token beside it. Keycloak's access tokens last five minutes by default, so a Keycloak site either sets `refresh: true` or gives the client a longer access token lifespan in its realm. When tokens last less than an answer can take, `turn_seconds` plus a minute, every server start renews them, and the log says so. A renewal that fails because the provider cannot be reached is tried again a minute later; meanwhile a token that has ended is not given.

The provider sends the browser back to the callback from its own site, so the portal's sign-in cookie must come with a top-level visit from another site. A cookie with `SameSite=Lax`, `None`, or no `SameSite` at all works; a portal whose session cookie is `SameSite=Strict` sends the callback to its own login instead, and that site uses `callback: paste`. Like Open OnDemand itself, the callback trusts every page served from the portal's address, including interactive apps under `/rnode/` and `/node/`; see [SECURITY.md](../SECURITY.md#keys-and-tokens).

Everything from a sign-in is kept the way a pasted token is: only in the per-user server's memory, given to its own server alone, and gone when the per-user server stops. With `revoke_url`, Disconnect gives the tokens back to the provider, refresh token first, and so does the per-user server when it stops, as far as the second it is given allows, as do a sign-in that another window overtook or a new one replaced. Keycloak ties all of a user's sign-ins to one client to a single session, so revoking a refresh token on one portal host would end the user's sign-in on another; a Keycloak site sets `shared_session: true`, and then only Disconnect revokes refresh tokens, while the rest give back their access tokens and drop the refresh token. Without `revoke_url`, or when the provider cannot be reached, tokens stay valid at the provider until they expire.
