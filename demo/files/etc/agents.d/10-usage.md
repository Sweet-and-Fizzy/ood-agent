# Using the clusters

- Login nodes are for editing files and submitting jobs. Anything that runs longer than a few minutes, or uses more than one core, goes to a compute node: submit it to the `cpu` partition on `hpc`, or start an interactive session from the Dashboard.
- The `gpu` partition on `hpc` is only for jobs that use a GPU. CPU-only jobs submitted there are cancelled.
- Use the `debug` partition (one hour at most) to test a job script before a long run.
- Charge work to the project's account (for example `pzs0714`), not to a personal one.
