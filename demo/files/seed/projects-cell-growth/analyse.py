"""Growth rate per well from optical density readings."""
import csv
import math
import sys

rows = list(csv.DictReader(open(sys.argv[1])))
wells = {}
for row in rows:
    wells.setdefault(row["well"], []).append((float(row["hour"]), float(row["od600"])))

with open("results/growth_rates.csv", "w") as out:
    out.write("well,doubling_time_h\n")
    for well, points in sorted(wells.items()):
        (t0, od0), (t1, od1) = points[0], points[-1]
        if od0 == 0 or od1 == 0 or od0 == od1:
            print(f"skipping {well}: od0={od0}, od1={od1}")
            continue
        rate = math.log(od1 / od0) / (t1 - t0)
        out.write(f"{well},{math.log(2) / rate:.2f}\n")
print("wrote results/growth_rates.csv")
