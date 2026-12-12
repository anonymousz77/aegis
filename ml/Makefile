# Stage-2 pipeline. Every target is reproducible from code + seeds (ADR-0012).
# Data lands in $(AEGIS_DATA_DIR) (default F:/asus/work/aegis/data), never in the repo.

UV ?= uv
RUN = $(UV) run --project . python -m

.PHONY: all features clone negatives positives data evaluate export test lint typecheck clean-data

all: data evaluate export

features:            ## build out/ml/featurize.cjs (the shipped TypeScript feature code)
	cd .. && npm run build

clone:               ## shallow-clone the pinned OSS sources and verify licenses
	$(RUN) aegis_ml.mine.clone

negatives: features  ## mine hard negatives from the clones
	$(RUN) aegis_ml.mine.extract

positives: features  ## generate and place synthetic credentials
	$(RUN) aegis_ml.build_positives

data: clone negatives positives

evaluate:            ## train, calibrate, ID + LOFO evaluation, write docs/results/stage2/
	$(RUN) aegis_ml.evaluate

export:              ## ONNX model + metadata + TypeScript parity fixture
	$(RUN) aegis_ml.export

test:
	$(UV) run --project . pytest -q

lint:
	$(UV) run --project . ruff check aegis_ml tests
	$(UV) run --project . ruff format --check aegis_ml tests

typecheck:
	$(UV) run --project . mypy aegis_ml
