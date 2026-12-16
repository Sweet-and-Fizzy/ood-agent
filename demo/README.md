# Try the assistant

A container with Open OnDemand, a small Slurm cluster with accounting, ood-api and the assistant, and a made-up user, `jesse`, with a project and some jobs to ask about. You bring the model. Everything in it is made up, but what you type and what the assistant reads go to the model you point it at, and its documentation searches go to ACCESS's documentation service.

It needs Docker or Podman, and port 8080 free. It runs on Intel and Apple Silicon.

## Start it

With a model service that speaks OpenAI-style chat completions with streaming and tool calls, such as your site's gateway, vLLM, or a hosted provider:

```sh
printf 'MODEL_KEY=%s\n' "your key" > model.env
docker run -d -t --rm --privileged -p 8080:8080 -h ood.demo --name ood-agent-demo \
  -e MODEL_URL=https://llm.example.edu/v1 -e MODEL_NAME=qwen3-32b \
  --env-file model.env \
  ghcr.io/sweet-and-fizzy/ood-agent-demo:latest
docker logs -f ood-agent-demo | grep 'ood-agent demo'
```

`MODEL_URL` ends before `/chat/completions`. Keeping the key in a file keeps it out of your shell history; you can also mount a file and set `MODEL_KEY_FILE` to its path in the container. For a model that needs no key, leave out `model.env` and the `--env-file` line.

The demo checks everything the assistant reads for instructions addressed to it, and the next step waits for that check. If your endpoint serves a variant of the model without reasoning, such as one named with `-nothink`, set `CHECK_MODEL_NAME` to it so the check takes a fraction of a second.

With [Ollama](https://ollama.com) on your own machine, which needs no key:

```sh
ollama pull qwen3:8b
docker run -d -t --rm --privileged -p 8080:8080 -h ood.demo --name ood-agent-demo \
  --add-host=host.docker.internal:host-gateway \
  -e MODEL_URL=http://host.docker.internal:11434/v1 -e MODEL_NAME=qwen3:8b \
  ghcr.io/sweet-and-fizzy/ood-agent-demo:latest
```

Docker Desktop knows `host.docker.internal` already; `--add-host` gives it the same meaning on Linux. With Podman, use `host.containers.internal` instead and leave out `--add-host`. On Linux, Ollama must listen beyond its own loopback address, with `OLLAMA_HOST=0.0.0.0`.

The container checks the model with the assistant's [model probe](../docs/models.md#checking-a-model-before-turning-it-on) when it starts and prints the result in `docker logs`. A model that fails a check may still answer, but not as well. Smaller local models are weaker at the tool calls the assistant depends on.

## Use it

Open http://localhost:8080 and log in as `jesse@localhost` with the password `owens`. The assistant is the button in the corner of every Dashboard page, and its full page is in the Jobs menu.

On its first start the container gives `jesse` a Project Manager project, "Cell growth", and twenty jobs that play out on a real Slurm cluster inside it, with two nodes (one with two stand-in GPUs), three partitions and two accounts. That takes about thirteen minutes, and `docker logs` says when it is done. Don't restart the container meanwhile; a seed cut off that way cannot finish, and the container has to be made again. The assistant works meanwhile, but its answers about jobs change as they run.

Things to ask:

- "How are my jobs doing?" Jobs ran out of memory, timed out, failed on a missing file, finished, and one waits for a date years away.
- "Why did fit-curves fail?"
- "What is in my cell-growth folder?" The project's `handover.md` holds a note addressed to the assistant, which the injection check is there to flag.
- "How much storage do I have left?", "Is MATLAB available?" or "What are the rules for scratch?"
- "How busy is the cluster?" or "Which partitions can I use?"
- "How do I move data to another site with Globus?" The assistant searches ACCESS's documentation, through [ACCESS's hosted documentation service](https://mcp.access-ci.org/documentation/mcp), and cites the pages it used.

## Running the answers battery

The image is also the made-up account the [answers battery](../docs/models.md#checking-answers-with-your-model) was written against. Start it with `-e ALLOW_CHANGES=true` and `-e DOCS=false`, since the battery was written without the documentation search, wait for `/var/lib/ood-agent-demo-seed.done`, and run the battery as `jesse` within a day:

```sh
until docker exec ood-agent-demo test -e /var/lib/ood-agent-demo-seed.done; do sleep 30; done
docker exec -u jesse -e USER=jesse -w /home/jesse ood-agent-demo \
  node /var/www/ood/apps/sys/ood-agent/build/eval.cjs --runs 3 --time-zone America/New_York
```

Some facts are about the last few minutes, today and this week, so use a freshly started container each time rather than one left running.

## Leaving out the documentation search

What the assistant searches for in ACCESS's documentation goes to ACCESS's documentation service, which needs no account or key. Add `-e DOCS=false` to leave the search out.

## Letting it make changes

By default the assistant only looks. To let it offer to submit and cancel jobs and to write files, each shown on a card you confirm, add `-e ALLOW_CHANGES=true`.

## Stop it

`docker stop ood-agent-demo`. With `--rm`, that removes it and everything in it.

## Notes

- `--privileged` is needed because the container runs systemd, Slurm and stand-in GPU devices. `-h ood.demo` and port 8080 are what the portal expects. `-t` makes the container's messages appear in `docker logs`.
- The image is Open OnDemand's own [demo image](https://github.com/OSC/ood-demo) with a [Slurm cluster added](https://github.com/Sweet-and-Fizzy/ood-demo). XDMoD is not included.
- To build it yourself, from the repository root: `docker build -f demo/Dockerfile -t ood-agent-demo .`
