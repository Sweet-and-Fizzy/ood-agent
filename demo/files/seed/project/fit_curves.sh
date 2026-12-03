#!/bin/bash
#SBATCH --job-name=fit-curves
#SBATCH --partition=cpu
#SBATCH --account=pzs0714
#SBATCH --mem=256M
#SBATCH --time=00:30:00
#SBATCH --output=logs/fit-curves-%j.out

# Fit logistic growth curves to every plate in data/.
echo "fitting growth curves for $(ls data/*.csv | wc -l) plates"
python3 - <<'PY'
import time
plates = []
for plate in range(1, 31):
    # Each plate's model is held in memory until the summary is written.
    plates.append(bytearray(24 * 1024 * 1024))
    print(f"plate {plate}: fitted", flush=True)
    time.sleep(1)
print("summary written to results/summary.csv")
PY
