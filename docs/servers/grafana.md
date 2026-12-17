# Grafana

Grafana's official [mcp-grafana](https://github.com/grafana/mcp-grafana) server answers questions from the site's Grafana: finding a dashboard, reading dashboards and datasources, and running Prometheus queries through Grafana's datasources, such as "Show CPU use on hpc-c1 over the last hour" and "Is there a dashboard for the compute nodes?". It reads with a Grafana service account the site makes, with the Viewer role, so every user's assistant sees what that account sees.

```yaml
servers:
  grafana:
    command: /opt/mcp-grafana/serve
    args:
      - --disable-write
      - --enabled-tools=search,datasource,prometheus,dashboard,navigation
    display: Grafana
    prompt: >-
      Grafana's Prometheus datasource holds node_exporter metrics for the cluster's nodes,
      one instance label per node; for a job's memory or CPU use, use the job tools.
      Users open Grafana at https://grafana.example.edu,
      so a link to a dashboard is that address followed by its path.
```

`--disable-write` leaves out every tool that changes Grafana, such as updating a dashboard or silencing an alert. `--enabled-tools` keeps the tools for searching dashboards and folders, reading dashboards and datasources, querying Prometheus and making links into Grafana. Without it the server offers 64 tools and about 90 KB of descriptions, more than the 64 KB the assistant takes from one server, so some would be left out; with it, 17 tools and about 24 KB. `prompt` says what the site's metrics hold, so a question about a job goes to the job tools; a site whose Prometheus also holds Jobstats' per-job metrics names them as the [Prometheus page](prometheus.md) does, and where users open Grafana, so links to dashboards open there; see [Links](#links).

These settings were tested with mcp-grafana 2.5.0 and 2.7.0 and Grafana OSS 13.3.2 on its own host, which the server reached at an http address, with a Prometheus 3.16.0 datasource holding node_exporter 1.13.1 metrics, on Open OnDemand 4.2.5 with Slurm on Rocky Linux 9, answering through Qwen3.6 35B, with the server's own instructions reaching the model. From 2.6.0, mcp-grafana turns on its `dsquery` tools by default, among them a chart tool and `save_chart`, which saves a chart to a dashboard. They are in the `rendering` and `dsquery` categories, which the `--enabled-tools` list above leaves out, so with these settings 2.7.0 offers the same 17 tools as 2.5.0. Without `--disable-write`, the chart tool and `save_chart` each show a card.

## Installing

Install the server on the portal host from its [releases](https://github.com/grafana/mcp-grafana/releases), checking the archive against the release's checksum, as `/opt/mcp-grafana/bin/mcp-grafana`. It is a single binary and needs nothing else.

In Grafana, add a service account with the Viewer role and give it a token, from Grafana's administration pages or its API. A Viewer can read dashboards and query datasources; in testing, Grafana refused it when it tried to create a folder. Save the token in `/etc/mcp-grafana/token`, owned by root; [Who sees what](#who-sees-what) says which users it should be readable by.

The server reads its settings from its environment, and a server gets only a few of the assistant's own variables, such as `HOME` and `PATH`, plus those its `env` names, so a short script owned by root sets them and starts the server. Save it as `/opt/mcp-grafana/serve`, mode 755:

```sh
#!/bin/sh
export GRAFANA_URL=https://grafana.example.edu
export GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE=/etc/mcp-grafana/token
export GRAFANA_USAGE_STATS=disabled
exec /opt/mcp-grafana/bin/mcp-grafana "$@"
```

`GRAFANA_SERVICE_ACCOUNT_TOKEN_FILE` has the server read the token from the file, so the token is never in the server's arguments, which any user on the host can see, or in the settings. `GRAFANA_USAGE_STATS=disabled` stops the server from sending Grafana Labs its anonymous usage report, which it does every four hours by default.

## Reads

With `--disable-write`, every tool the settings keep says it is read-only and says `openWorldHint: false`, and none has a write verb in its name, so all of them run without a card and the server needs neither `egress` nor `tools.reads`. Three tools that `--enabled-tools` leaves out, `search_docs`, `get_doc` and `search_plugin_information`, search grafana.com and say so, so they would each show a card if a site turned them on.

## What it answers

With the settings above and the Prometheus server beside it, asked "Which Grafana dashboard shows node memory, and how much memory is the node using right now?", the model found the dashboard with Grafana's search and took the numbers from Prometheus, and both were right. With Grafana alone, asked "Is there a Grafana dashboard for the compute node?", it found the site's Node Exporter dashboard.

Grafana's `query_prometheus` gives each point as a Unix time, as Prometheus does. Asked for CPU use over the last hour through Grafana alone, the model got the values right and the times wrong, putting a peak from half an hour before at "about 60 minutes ago", since it counted from the start of the hour it asked for. Asked again with 2.5.0 and 2.7.0, it put each point a minute early once, and made up every time once. The Prometheus server, [with its patch for readable times](prometheus.md#times), got the times right, so a site that has both offers Grafana for its dashboards and the Prometheus server for questions about time.

## Links

Dashboard search gives each dashboard's path without Grafana's address, and the model linked to that path, which opens on the portal rather than in Grafana. `generate_deeplink` and the Explore link that `query_prometheus` returns use Grafana's own address, its `root_url` setting, so they are right when `root_url` is the address users open Grafana at, even when `GRAFANA_URL` is an internal one. Told in `prompt` to call `generate_deeplink`, the model called it and got the right address, but still wrote the search's path in its answer. The last sentence of `prompt` above, naming the address users open Grafana at, gave the right links in five answers of six; in the sixth the model gave the path alone.

## Who sees what

The server reads as the service account, not as the user, so every user's assistant sees the same dashboards and metrics, those the Viewer role can see. At a Jobstats site this is the trust model already in place: the site's Grafana dashboards take a job ID as a template variable and the `jobstats` command reads Prometheus with no credentials, so any user can already look up any job's metrics, and which jobs are their own is a convention. With a Viewer token and `--disable-write`, the assistant sees what `jobstats` and the site's dashboards already let every user see. Node metrics describe the whole node, so on a node shared by several jobs they cannot be put down to any one job.

For per-job metrics, the [Prometheus page](prometheus.md) has a `prompt` that has the model find the user's own jobs with the job tools before it asks about one, so it answers about them. We tested it with the Prometheus server.

The server runs as each user and reads the token as that user, so the users who can read the token file are the ones who can read Grafana as the service account, through the assistant or otherwise. Give the file to the users who should have that access: every user, at a site whose Grafana dashboards are already open to all of them, or a staff group.

A site whose Grafana is not already open to users, and that wants only staff to have it through the assistant, gives the script and the token file to a staff group, owned by root, with modes 750 and 640:

```sh
chgrp hpcstaff /opt/mcp-grafana/serve /etc/mcp-grafana/token
chmod 750 /opt/mcp-grafana/serve
chmod 640 /etc/mcp-grafana/token
```

For a user outside the group, the server cannot start, the log says `ood-agent: tool server grafana could not start (spawn /opt/mcp-grafana/serve EACCES)`, and the model tells the user Grafana is unavailable and answers without it. Staff get Grafana's answers once their per-user server starts again with the new group. Who can use the server is set by these permissions; a [profile](../settings.md#profiles) with `servers_off: [grafana]` only leaves it out of that profile's assistant, for users who pick it.

Enforcing per-user access is possible but more than most sites run: mcp-grafana's `--require-user-credentials` mode serves over HTTP and reads as each user's own Grafana account, from a header set by a sign-in proxy in front of it. The assistant does not send a user's identity to a server at a url, and we have not tested it.
