# Contributing to DeepTrace

DeepTrace is a Proof of Concept. Future teams and agencies are welcome to extend it. This guide covers how to set up, make a change and get it merged.

## Before you start

- **Never commit real evidence or secrets.** Use public or synthetic media only. Real values go in `.env`, never in committed files; only `*.example` files with placeholders are tracked.
- Read the [architecture](docs/architecture.md), [frontend design system](docs/design-system.md), [API contracts](docs/api.md) and [model registry](docs/models/registry.md) for the area you are changing.

## Set up

Follow [docs/setup.md](docs/setup.md) to run the full app with Docker. For day-to-day work you can run each side on its own:

```bash
# Backend (Python 3.11+)
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt

# Frontend (Node 22)
cd frontend
npm ci
npm run dev
```

## Make a change

1. Create a branch from `main`, for example `feat/image-calibration` or `fix/report-pdf-paging`.
2. Keep the change focused, and add or update tests with it.
3. Update the docs in `docs/` when behavior, configuration or results change.
4. Run the same checks as CI:

   ```bash
   (cd backend && python -m pytest)
   (cd frontend && npm test && npm run typecheck && npm run build)
   ```

5. Open a pull request that says what changed, why, and how you tested it. CI must pass before merge.

## Commit messages

Use a short type prefix, as in the existing history:

| Prefix | Use for |
|---|---|
| `feat:` | New behavior |
| `fix:` | Bug fixes |
| `docs:` | Documentation only |
| `test:` | Tests only |
| `chore:` | Cleanup, dependencies, tooling |

Example: `fix(report): keep page numbers on every PDF page`

## Rules that keep results honest

- **Never merge detector scores into one verdict.** Each detector reports its own score, threshold and coverage.
- **Say "model score" or "screening score",** not "probability", unless a calibration is applied.
- **Don't tune thresholds on test data.** Choose them on development data, then report test results as they are.
- **Adding a model?** Record its version, checkpoint hash, license and limitations in [docs/models/registry.md](docs/models/registry.md).

## Questions

Open a GitHub issue, or contact the Mississippi AI Innovation Hub.
