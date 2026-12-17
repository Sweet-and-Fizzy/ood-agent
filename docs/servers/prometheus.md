# Prometheus

[prometheus-mcp-server](https://github.com/pab1it0/prometheus-mcp-server) answers questions from the site's Prometheus by running PromQL queries, such as "How much memory is my running job using?" and "Show CPU use on hpc-c1 over the last hour". At a site that runs Princeton's [Jobstats](https://github.com/PrincetonUniversity/jobstats), it reads the same Prometheus that the `jobstats` command reads, so it sees each job's CPU and memory as Jobstats does.

```yaml
servers:
  prometheus:
    command: /opt/prometheus-mcp/serve
    display: Prometheus
    egress: false
    prompt: >-
      Prometheus holds node_exporter metrics for the cluster's nodes, one instance label per node,
      and per-job metrics from cgroup_exporter: cgroup_memory_rss_bytes, cgroup_memory_used_bytes,
      cgroup_cpu_total_seconds and cgroup_cpus, labelled jobid, and cgroup_info, which gives each
      jobid's uid and username. Use them for a running job's memory or CPU use, after finding the job ID
      with the job tools.
tools:
  reads:
    - prometheus__execute_query
    - prometheus__execute_range_query
```

`prompt` tells the model what the site's Prometheus holds and has it find the user's own jobs with the job tools, which list only that user's jobs, before it asks Prometheus about one. Without a prompt, asked how busy the cluster was, the model searched Prometheus for Slurm metrics that were not there. A site with node metrics only says so instead, as "Prometheus holds node_exporter metrics for the cluster's nodes, one instance label per node, and no per-job metrics; for a job's memory or CPU use, use the job tools."

These settings were tested with prometheus-mcp-server 1.6.2, with the patch below, against Prometheus 3.16.0, node_exporter 1.13.1 and cgroup_exporter 0.3.4 reading the cgroups of Slurm 22.05 jobs, on Open OnDemand 4.2.5 with Slurm on Rocky Linux 9, answering through Qwen3.6 35B. They were tested before a server's own MCP instructions reached the model, and have not been tested since; to run the server as it was tested, set `instructions: false` on it, as [The server's own instructions](../tool-servers.md#the-servers-own-instructions) says.

## Installing

Install it on the portal host, in its own virtualenv at `/opt/prometheus-mcp`. It needs Python 3.10 or newer, so on RHEL and Rocky 8 and 9 run `dnf install python3.11` first. Install the 1.6.2 release with [the patch for readable times](#times), saving the patch from this repository's `docs/servers/patches/` first, here as `/tmp/prometheus-mcp-server-iso-times.patch`. The steps stop at the first that fails, so a patch that does not apply leaves nothing installed:

```sh
set -e
curl -fsSL https://github.com/pab1it0/prometheus-mcp-server/archive/refs/tags/v1.6.2.tar.gz | tar xz
cd prometheus-mcp-server-1.6.2
patch -p1 < /tmp/prometheus-mcp-server-iso-times.patch
python3.11 -m venv /opt/prometheus-mcp
/opt/prometheus-mcp/bin/pip install .
```

The server reads the Prometheus address from its environment, and a server gets only a few of the assistant's own variables, such as `HOME` and `PATH`, plus those its `env` names, so a short script owned by root sets it and starts the server. Save it as `/opt/prometheus-mcp/serve`, mode 755:

```sh
#!/bin/sh
export PROMETHEUS_URL=http://cluster-stats:8480
export PROMETHEUS_MCP_SERVER_TRANSPORT=stdio
export PROMETHEUS_DISABLE_LINKS=true
export PROMETHEUS_ISO_TIMES=true
exec /opt/prometheus-mcp/bin/prometheus-mcp-server "$@"
```

At a Jobstats site, `PROMETHEUS_URL` is the address in `PROM_SERVER` in Jobstats' `config.py`, the Prometheus the `jobstats` command reads. `PROMETHEUS_DISABLE_LINKS` leaves out the links to Prometheus's own page that the server otherwise adds to its results. `PROMETHEUS_ISO_TIMES` needs the patch. The server also takes a login for a Prometheus that asks for one, in `PROMETHEUS_USERNAME` and `PROMETHEUS_PASSWORD` or `PROMETHEUS_TOKEN`; we tested a Prometheus without one.

## Reads

Every tool says it is read-only and also says it reaches an open world, which makes each one a change the user approves on a card; without `egress: false`, even listing the metrics showed one. The server talks only to the Prometheus the script names, so it gets `egress: false`. Two of its tools, `execute_query` and `execute_range_query`, have a write verb in their name, so `tools.reads` lists them; they only read, through Prometheus's query API. With these settings, all six tools run without a card:

| Tool | What it does |
|---|---|
| `health_check` | Whether the server can reach Prometheus |
| `execute_query` | A PromQL query at one time |
| `execute_range_query` | A PromQL query over a range of time |
| `list_metrics` | Metric names, optionally filtered |
| `get_metric_metadata` | A metric's type and help text |
| `get_targets` | The scrape targets and whether they are up |

## Times

Prometheus gives each point of a result as a Unix time and a value. Without the patch, asked for CPU use over the last hour, the model put the wrong time beside each value, close to an hour off, twice: it counted from the start of the hour it asked for, although Prometheus held only the last few minutes. A sentence in `prompt` telling it to convert each time did not help, and neither did Grafana's own Prometheus query tool, which gives Unix times too.

The patch adds an option, `PROMETHEUS_ISO_TIMES`, that puts the time in ISO 8601, in UTC, after each point, as `[1796749440, "82.8", "2026-12-08T17:04:00Z"]`. With it, the same question asked twice got the right times both times, shown in the user's time zone. The patch is small and changes nothing unless the option is set, so it is meant to go upstream.

## What it answers

With cgroup_exporter's metrics, asked "How much memory is my running job using?", the model found the user's running job with ood-api's job tools, then queried `cgroup_memory_used_bytes` and `cgroup_memory_rss_bytes` for that job ID, and the answer matched the job. With node_exporter, it answers questions about a node, such as CPU and memory over time. Asked "How much memory did my last job use?" without per-job metrics, it answered from the job's record in Slurm, through ood-api.

cgroup_exporter labels each job's metrics with `jobid`, `step` and `task`, the last two empty for the job as a whole, and its `cgroup_info` metric gives each `jobid`'s `uid`, and its `username` when the exporter is started with `--collect.username`; without that flag, leave the username out of `prompt`. Node metrics describe the whole node, so on a node shared by several jobs they cannot be put down to any one job; a question about one job's use needs the per-job metrics.

The model sometimes passes `list_metrics` a number as text, which the server's schema refuses; the model then asks again without it.

## Who sees what

Prometheus has no users of its own, so the server reads with one identity for everyone, and every user's assistant can query whatever the site's Prometheus holds. At a Jobstats site this is the trust model already in place: the `jobstats` command queries Prometheus over HTTP with no credentials, as the user who runs it, and the site's Grafana dashboards take a job ID as a template variable, so any user can already look up any job's metrics, and which jobs are their own is a convention. Pointed at the same Prometheus, the assistant sees what `jobstats` and the site's dashboards already let every user see, no more. The prompt above has the model find the user's own jobs first, so it answers about them. Asked about another user's job, the model in testing looked through the job tools, found only the user's own jobs, and said so.

A site whose Prometheus is not already open to users, and that wants only staff to have its metrics through the assistant, gives Prometheus a login and keeps the credential where only a staff group can read it, as [Grafana](grafana.md#who-sees-what) does with its token. Who can use the server is set by who can read that credential; a [profile](../settings.md#profiles) with `servers_off: [prometheus]` only leaves it out of that profile's assistant, for users who pick it.

Enforcing per-user access in Prometheus itself, such as prom-label-proxy behind a proxy that signs users in and adds a label for each, is possible but more than most sites run, and we have not tested it with the assistant.
