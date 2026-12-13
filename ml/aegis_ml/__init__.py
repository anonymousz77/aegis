import os

# Tree models do no matrix algebra worth threading, and OpenBLAS reserves about 35 MB of
# memory per thread when numpy is imported: more than 1 GB on a 16-thread machine.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
