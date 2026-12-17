# Jira

Atlassian's Rovo MCP server gives the assistant Jira and Jira Service Management, such as "Open a Get IT help request about my VPN" and "What is the status of HELP-12?". Each user signs in to Atlassian, so the assistant acts as that user: a request it files has them as its reporter. This page is what is specific to Atlassian; [Remote servers that sign users in](../tool-servers.md#remote-servers-that-sign-users-in) covers the helper, the settings and how the token is handled.

```yaml
servers:
  jira:
    url: https://mcp.atlassian.com/v2/mcp
    display: Jira
    egress: false
    connect:
      sign_in: oauth
      description: the user's IT help tickets
      oauth:
        authorize_url: https://auth.atlassian.com/authorize
        token_url: https://auth.atlassian.com/oauth/token
        client_id: https://ondemand.example.edu/public/ood-agent-client.json
        scopes:
          - read:me
          - read:account
          - offline_access
          - read:jira:agent-interface
          - write:jira:agent-interface
          - read:jsm:agent-interface
          - write:jsm:agent-interface
        refresh: true
        redirect_uri: https://ondemand.example.edu/pun/sys/ood-agent/api/connect/jira/callback
tools:
  reads:
    - jira__discover
    - jira__executeRead
  off:
    - jira__executeDestructive
```

## Before you start

Rovo MCP must be on for the Atlassian organization, and the portal's address may need to be on its domain allowlist. Both are set by the Atlassian organization admin, which is often central IT and not the research computing center, so ask early. Until it is allowed, Atlassian refuses the server's users.

## The client

Atlassian accepts a client ID metadata document as the `client_id`, so the site needs no Atlassian developer account and no secret. Host the document at a public https address, as [Hosting the client metadata document](../tool-servers.md#hosting-the-client-metadata-document) says. In the default portal configuration, a portal reachable from the internet can serve it from `https://<portal>/public/ood-agent-client.json`; a portal that is not uses another public host, and one document can list every portal host's callback. Then run the helper, from a directory you can write to, such as your home, and with the proxy variables in your shell on a portal host behind a proxy, as [The helper](../tool-servers.md#the-helper) says:

```sh
cd ~ && node /var/www/ood/apps/sys/ood-agent/build/oauth-client.mjs --server jira \
  --url https://mcp.atlassian.com/v2/mcp \
  --client-id https://ondemand.example.edu/public/ood-agent-client.json \
  --redirect-uri https://ondemand.example.edu/pun/sys/ood-agent/api/connect/jira/callback \
  --scopes "read:me read:account offline_access read:jira:agent-interface write:jira:agent-interface read:jsm:agent-interface write:jsm:agent-interface" \
  --out ood-agent-client.json
```

The helper passes against Atlassian's live metadata and prints `https://auth.atlassian.com/authorize`, `https://auth.atlassian.com/oauth/token`, a `resource` equal to the url and `refresh: true`. Users sign in at `auth.atlassian.com`, which the helper prints so you can check it. Atlassian did not send `iss` back, so `issuer` stays unset.

## Scopes

These scopes were tested and work together:

```
read:me read:account offline_access read:jira:agent-interface write:jira:agent-interface read:jsm:agent-interface write:jsm:agent-interface
```

`read:account` is needed: without it, Rovo's `getAccessibleAtlassianResources`, which the model calls once to learn the site's cloud ID, is refused, and the model's call fails with a message to contact support while the log says `ood-agent: jira needs scope read:account`. `offline_access` gives a refresh token, which with `refresh: true` lets a sign-in outlast Atlassian's eight-hour access token.

## Tools and approvals

Tools are offered as `jira__<tool>`. Rovo lists a small set of tools, and reaches Jira Service Management through them: the model calls `discover` to find an operation, such as the one that lists a project's request types or the one that creates a request, then runs it with `executeRead` or `executeWrite`. Atlassian's annotations are accurate, and `executeDestructive` is the only one marked destructive.

`execute` is a write verb to the assistant, so `executeRead` would show a card for every look-up although it only reads. `tools.reads` lists `jira__executeRead` for that reason, and it runs without a card. `discover` has no write verb in its name and runs without a card anyway; `jira__discover` is listed only so both look-up tools are in one place. `executeWrite` stays a change, so creating a request or a comment is shown on a card for the user to approve. `tools.off` leaves out `jira__executeDestructive`, so destructive operations are not offered through `executeDestructive`. A site reviews the tools Rovo lists and adds any it does not want the assistant to use, such as ones for Confluence or Atlassian's Teamwork Graph, to `tools.off` as `jira__<tool>`.

## egress

Every Rovo tool says it reaches nothing outside Atlassian, but a server at a url off the portal host shows a card on every call unless `egress: false` is set. `egress: false` lets the reads above run without a card, and the arguments of every call, search text and ticket keys among them, go to Atlassian. Set it because the site already trusts Atlassian with its tickets; without it every look-up is a card. Changes still show a card either way.

## Instructions and notes

Rovo sends its own instructions when the assistant connects, saying to learn the cloud ID once and to reach operations through `discover` and `executeRead` or `executeWrite`, and by default they reach the model (`instructions: true`). The settings above have no `prompt`, since those instructions cover how the tools work. Add one only for what is specific to the site, such as which service desk and request type to use, under `servers.jira`:

```yaml
servers:
  jira:
    # url, display, egress and connect as above
    prompt: >-
      Requests for IT help go in the HELP service desk, as the "Get IT help" request type.
```

`connect.description` says what Jira holds for the user. It goes to the model with `suggest_connect`, so the assistant can offer Connect under an answer to a question that needs Jira; see [Where users connect](../tool-servers.md#where-users-connect).

## Tickets are written by others

A ticket's title, description and comments were written by other people, and the model reads them. That is why the tools that change things stay on cards, with the user shown what would be filed or changed before it is.

## Disconnect

Atlassian has no revocation endpoint, so Disconnect forgets the sign-in in the assistant but the grant stays at Atlassian until it ends. A user who wants it ended at once removes the app on Atlassian's connected-apps page, in their Atlassian account settings; the assistant then shows Connect again, and Connect works.
