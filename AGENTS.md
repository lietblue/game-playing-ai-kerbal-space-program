# Kerbal Space Program Agent - Development Guidelines

## Project Overview
This repository builds an AI-driven Kerbal Space Program agent for Project AIRI.
The current codebase centers on a tool-using agent loop, kRPC integration, and
structured flight-control tools that allow an LLM agent to inspect vessel state
and act in-game.

### Why This Stack?
- **Pixi**: Reproducible environment and task runner across macOS, Linux, and Windows.
- **Python package layout under `src/`**: Keeps runtime code isolated and import-safe.
- **OpenAI tool-calling**: Lets the agent reason in natural language while acting through
  explicit, testable tool interfaces.
- **kRPC**: Stable programmatic interface for reading KSP state and controlling vessels.
- **Rich**: Clear terminal interaction and readable local debugging output.

## Project Structure & Module Organization
- `src/airi_ksp/` - main package
- `src/airi_ksp/agent/` - agent loop, prompts, conversation handling
- `src/airi_ksp/tools/` - tool definitions and gameplay actions
- `src/airi_ksp/config.py` - environment and runtime configuration
- `src/airi_ksp/connection.py` - kRPC connection setup
- `hack/` - local helper scripts for mod and DMP server setup
- `docs/` - project notes and reference material
- `.github/workflows/` - CI automation

Keep modules small and focused. Prefer adding new behavior behind a dedicated
module or class instead of growing one large file.

## Build, Test, and Development Commands
Install and use the environment with Pixi:
```bash
pixi install
pixi shell
```
Common tasks:
- Run the app: `pixi run dev`
- Run tests: `pixi run test`
- Format code: `pixi run fmt`
- Lint code: `pixi run lint`
- Auto-fix Ruff issues: `pixi run ruff-check`
- Run style checks: `pixi run style`
- Run the full quality gate: `pixi run quality`
For one-off execution, prefer `pixi run ...` instead of assuming an activated shell.

## Package Management (Pixi)
This project uses **Pixi** for Python versioning, dependency management, and task execution.
### Python Execution
```bash
pixi run python -m airi_ksp
```
### Adding Dependencies
- Python packages from PyPI: `pixi add --pypi <package>`
- Prefer declaring dependencies in Pixi rather than using ad hoc `pip install`
- Keep runtime dependencies minimal and add tooling dependencies only when justified

## Development Standards
### Agent and Tooling Design
- Model all gameplay actions as explicit tools with validated schemas
- Use `pydantic` models for tool parameters and runtime validation
- Prefer well-defined classes and abstract boundaries when introducing larger subsystems
- Keep prompts, tool definitions, and execution logic separated
- Build minimal end-to-end behavior first, then expand capability incrementally
### KSP Integration
- Treat kRPC interactions as fallible I/O
- Validate assumptions about vessel state, scene, and connection availability
- Avoid hidden side effects; tool functions should describe and bound the action they take
- Keep navigation, staging, targeting, and warp behavior isolated in separate modules
### Runtime Robustness
- Fail with actionable errors
- Surface enough state for debugging agent decisions
- Preserve deterministic behavior where practical, especially around tool outputs and parsing

## Coding Style & Naming Conventions
- Python 3.14
- Follow PEP 8 and the repo's formatter/linter settings
- Max line length: 88
- Indentation: 4 spaces
- Strings: single quotes by default
- Naming:
  - `snake_case` for modules, functions, and variables
  - `PascalCase` for classes
  - `CONSTANT_CASE` for constants
- Add type hints to public functions, methods, and classes
- Prefer pure functions and small, testable units where possible

## Testing Guidelines
- Framework: `pytest`
- The configured test task is `pixi run test`, which targets `tests/`
- If you add tests, place unit tests under `tests/` and mirror package structure where useful
- Add at least one test for each new feature or bug fix
- Mock kRPC and network-dependent behavior in unit tests
- Keep integration tests clearly separated from fast local unit tests

When changing tool behavior, test:
- parameter validation
- error handling
- returned output shape and wording where downstream logic depends on it
- any stateful logic in the agent loop

## Environment & Runtime Notes
- Copy `.env.example` to `.env` before local development when environment variables are needed
- Install KSP mods with `./hack/mod-installer`
- Bootstrap the DarkMultiPlayer server with `./hack/mod-dmp-server`
- If using Docker for DMP, run commands from the repository root so mounted paths resolve correctly

External systems this project depends on may include:
- Kerbal Space Program
- kRPC
- DarkMultiPlayer server
- OpenAI-compatible model access
Design new features so local development can proceed even when one of those systems is unavailable.

## Documentation Standards
### Design Documents & Plans
- Store substantial design documents under `docs/`
- Prefer dated filenames for implementation plans, for example:
  `docs/2026-03-17-agent-tooling-refactor.md`
- Include context, constraints, tradeoffs, and decision rationale
- Update documents when implementation materially changes the plan
### Documentation Rules
- Document non-obvious operational assumptions
- Record expected tool contracts and failure modes
- Include setup notes when work depends on KSP mods, servers, or external services
- Add screenshots, logs, or transcripts when they materially help explain agent behavior

## Commit & Pull Request Guidelines
- Use Conventional Commits such as `feat:`, `fix:`, `chore:`, `docs:`, and `refactor:`
- Keep changes scoped and coherent
- Run `pixi run quality` before requesting review when possible
- PRs should include:
  - a clear description of the change
  - test results
  - setup notes if reviewer behavior depends on KSP, kRPC, or DMP configuration

## Engineering Principles
1. Quality over speed
2. Modular, explicit tool interfaces
3. Testable components and predictable outputs
4. Clear separation between prompts, tools, and integration code
5. Maintainable project structure and docs
6. Pragmatic handling of external runtime dependencies
7. Incremental delivery over speculative architecture
