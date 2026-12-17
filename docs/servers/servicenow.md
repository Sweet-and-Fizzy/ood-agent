# ServiceNow

A ServiceNow instance can serve MCP servers of its own, such as one for incidents and requests, and the assistant can use them with each user signed in to the instance, so it acts as that user and sees what they can see. This page is what is specific to ServiceNow; [Remote servers that sign users in](../tool-servers.md#remote-servers-that-sign-users-in) covers the settings and how the token is handled.

## What the instance needs

ServiceNow's MCP Server Console is a paid product: it comes with the AI Native SKUs, of any tier, or ProPlus, and needs Australia Patch 1 or Zurich Patch 7 or later. The ITSM MCP Server also needs Now Assist for ITSM. A ServiceNow admin enables the console and its MCP server. The server's address is

```
https://<instance>/sncapps/mcp-server/mcp/<server>
```

where `<server>` is the name the admin gave it in the console.

## Registering the client

The instance must know the assistant's client before anyone can connect. In the Machine Identity Console, under Inbound integrations, create an "OAuth - Authorization code grant" integration. Let ServiceNow generate the client ID, tick "This is a public client", and set no secret. Register the portal's callback, `https://<portal>/pun/sys/ood-agent/api/connect/servicenow/callback`, as its redirect address. Where the instance's console offers a client metadata document address instead, register the address of a document made with the helper, as [Hosting the client metadata document](../tool-servers.md#hosting-the-client-metadata-document) says; the form in the release tested did not, so use the generated client ID as `client_id`.

Give the client a dedicated, narrow auth scope that covers the MCP server's endpoints, under "Limit authorization to the following APIs". Do not use `useraccount`, which is broad. A token with no auth scope is refused by ServiceNow's APIs, and a scope shared with other clients applies to them too when its list of APIs changes, so make one for the assistant. The user sees a consent screen naming the client and the scope the first time they sign in.

## The settings

```yaml
servers:
  servicenow:
    url: https://example.service-now.com/sncapps/mcp-server/mcp/itsm
    display: ServiceNow
    connect:
      sign_in: oauth
      description: the user's incidents and requests
      oauth:
        authorize_url: https://example.service-now.com/oauth_auth.do
        token_url: https://example.service-now.com/oauth_token.do
        revoke_url: https://example.service-now.com/oauth_revoke.do
        client_id: <generated client ID>
        scopes: [ood_agent]
        refresh: true
        redirect_uri: https://ondemand.example.edu/pun/sys/ood-agent/api/connect/servicenow/callback
```

With a generated client ID, write the block by hand, as [The helper](../tool-servers.md#the-helper) says, from the instance's metadata at `https://<instance>/.well-known/oauth-authorization-server`, with the generated ID as `client_id`. The helper takes only a client metadata document's address as `--client-id`, and stops on an instance that does not advertise support for one, so it applies only where the instance takes a document's address. Set `scopes` to the auth scope you made, here called `ood_agent`. ServiceNow sends no `iss` to the callback, so leave `issuer` unset. Access tokens last 30 minutes, and with `refresh: true` the assistant renews them. `description` says what the instance holds for the user, so the assistant can suggest connecting it from a question that needs it, as [Jira](jira.md#instructions-and-notes) explains.

ServiceNow has a revocation endpoint, so Disconnect gives the user's tokens back to the instance as well as forgetting them. Leave `egress` unset until you have looked at the server's tools, since a ServiceNow server off the portal host shows a card on every call without `egress: false`; then set it as [Jira](jira.md#egress) explains, if the site trusts the instance with what the model may send it. Take the server's tool names from its listing for `tools.reads` and `tools.off`, since each instance's MCP server is defined by its admin.

## Not yet tested

The sign-in half was tested end to end against a ServiceNow developer instance: a public client with PKCE and no secret, a 30-minute access token and a refresh token, and a user's own records read with the token. The MCP server itself was not, since the MCP Server Console cannot be installed on a free developer instance, so the tool names and annotations of a licensed instance's servers are not recorded here.
