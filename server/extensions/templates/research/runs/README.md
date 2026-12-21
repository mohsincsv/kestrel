# Runs

Each run gets its own folder: `runs/<run-id>/`.

Inside it:
- `config` - exactly what was run (versions, parameters, inputs).
- `raw/` - raw outputs, saved before any parsing.
- `results` - what was computed from the raw outputs.

A run folder is never edited after the run finishes. If something was wrong, start a new run and note why in `../decisions.md`.
