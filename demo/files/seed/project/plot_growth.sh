#!/bin/bash
#SBATCH --job-name=plot-growth
#SBATCH --partition=cpu
#SBATCH --account=pzs0714
#SBATCH --mem=512M
#SBATCH --time=00:10:00
#SBATCH --output=logs/plot-growth-%j.out

echo "plotting growth curves"
sleep 20
echo "figures written to results/figures/"
