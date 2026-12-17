# XDMoD

[xdmod-mcp](https://github.com/Sweet-and-Fizzy/xdmod-mcp) answers questions about the site's Open XDMoD, such as "How busy was each cluster last month?" and "How many core-hours did I use this month?", and draws its charts in the page's side pane. Without a token it offers XDMoD's public views; with a user's own XDMoD API token, connected in the assistant, it also answers about that user's jobs and usage.

```yaml
servers:
  xdmod:
    command: /opt/xdmod-mcp/bin/xdmod-mcp
    args: [serve, --config, /etc/xdmod-mcp/site.toml]
    display: XDMoD
    connect:
      sign_in: token
      check: [check-token, --config, /etc/xdmod-mcp/site.toml]
      url: https://xdmod.example.edu
      note: XDMoD allows one API token per account, so a new one replaces any you use elsewhere, such as in Jupyter.
    charts:
      origin: https://xdmod.example.edu
```

`check` needs xdmod-mcp 0.2.0 or newer, whose `check-token` reads the token on descriptor 3 as the server does. With 0.1.0, use the first release's form, `kind: xdmod` with `check_args` in place of `sign_in`, `check` and `note`, which gives the token on standard input and shows the same note.

## Installing

Install it on the portal host, in its own virtualenv at `/opt/xdmod-mcp`. It needs Python 3.11 or newer, so on RHEL and Rocky 8 and 9 run `dnf install python3.11` first; its [README](https://github.com/Sweet-and-Fizzy/xdmod-mcp#install) has the steps, and its [releases](https://github.com/Sweet-and-Fizzy/xdmod-mcp/releases) have the wheel to install, starting with [0.2.0](https://github.com/Sweet-and-Fizzy/xdmod-mcp/releases/tag/v0.2.0). Its site file is `/etc/xdmod-mcp/site.toml`, owned by root and readable by users, and not under `/etc/ood`, since the package keeps its own settings. In that file and in `connect.url`, the address is the site's XDMoD, the same host as `OOD_XDMOD_HOST` at a site that has turned on the Dashboard's XDMoD widgets. Without a token, xdmod-mcp offers XDMoD's public views, such as site-wide usage.

xdmod-mcp checks XDMoD's certificate against Python's certifi bundle, not the system's store. A site whose XDMoD certificate is from an internal CA sets `SSL_CERT_FILE` to the system bundle with `pun_custom_env` in `/etc/ood/config/nginx_stage.yml`, and lists `SSL_CERT_FILE` in the server's `env`, as `env: [SSL_CERT_FILE]`:

```yaml
# /etc/ood/config/nginx_stage.yml
pun_custom_env:
  SSL_CERT_FILE: /etc/pki/tls/certs/ca-bundle.crt
```

## Charts

With `charts.origin`, xdmod-mcp's charts open in the page's side pane; see [Charts](../tool-servers.md#charts).

## Connect XDMoD

![The Connect XDMoD dialog, asking for an XDMoD API token, with a link to get one](../images/connect-xdmod.jpg)

With `connect`, the full page's Settings pane has a Connect XDMoD button, and one appears under an answer that needed XDMoD. A user pastes an XDMoD API token from their XDMoD profile, which `connect.url` links to, and the app checks it with `check` and `--expect-user` and the user's name. A token that does not work is refused with XDMoD's reason. A token whose account is not the user's gets a warning, and the user can connect it anyway. Once connected, the next turn also offers xdmod-mcp's tools about the user's own jobs and usage, which xdmod-mcp offers only when its site file sets `trusted_unix_user = true`. Leave out `connect` to offer only the public views; turning on the server does not ask users for anything.

The token is kept only in the memory of the assistant's process, in the user's per-user server. It is never written to disk, the conversation store, a conversation, the log or a response, and the model never sees it. Each turn hands it to xdmod-mcp on an inherited pipe (`--token-fd 3`), never in its arguments or environment, since the user's other processes can read both from `/proc`. When the assistant's process stops, the token is gone and the page asks for it again; see [How long a connection lasts](../tool-servers.md#how-long-a-connection-lasts). Disconnecting drops it from memory and stops the xdmod-mcp of any answer already underway, which then tells the user to send their message again; connecting another token does the same. The token stays valid in XDMoD until the user revokes it there or it expires. A token still being checked when the user disconnects is not used.

Like the rest of the assistant, Connect XDMoD trusts every page served from the portal's address, including interactive apps reached through `/rnode/` or `/node/`; see [SECURITY.md](../../SECURITY.md#before-turning-it-on). A site that proxies interactive apps it does not trust on the portal's host should weigh this before it sets `connect`.

XDMoD allows one API token per account, so a user who makes a new one replaces any token they use elsewhere, such as in Jupyter. The page tells users to treat the token like a password, since anyone who has it can use XDMoD as them. The account check only catches a pasted mistake: a PI's or staff token sees its group's or center's usernames, so it passes for more than one user.
